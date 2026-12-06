import { StaleTransitionError, renderKey, type AlertInput } from '@reelset/core'
import { describe, expect, it } from 'vitest'
import { processRenderJob, type ConsumerDeps, type JobResult } from './consumer'
import {
  BUSY_MAX_DEFERRALS,
  QUEUE_MAX_DELAY_SECONDS,
  STUDIO_ATTEMPT_RETRY_DELAY_SECONDS,
  STUDIO_CHECK_IN_DELAY_SECONDS,
  STUDIO_CONFIG_RETRY_DELAY_SECONDS,
  STUDIO_MAX_ATTEMPTS,
  STUDIO_TIME_LIMIT_MS,
  STUDIO_UNREACHABLE_ALERT_MS,
  TEMPLATE_VERSION,
} from './constants'
import {
  FakeStudio,
  MB,
  PROMPT_SENTINEL,
  craftDeps,
  doneState,
  makeReport,
  makeResolved,
  missingModel,
} from './craft-testing'
import type { StudioJob, StudioState } from './craft'
import { RenderJobError } from './errors'
import { posterKeyFor, traceKeyFor, videoKeyFor } from './keys'
import {
  FakeContainer,
  FakeMedia,
  FakeStore,
  ITEM_ID,
  makeItem,
  recordingLog,
  recorders,
  silentLog,
} from './testing'

const VOICE = 'en-US-AriaNeural'

function craftKey() {
  return renderKey({
    itemId: ITEM_ID,
    contentHash: 'hash',
    promptVersion: 'p1',
    templateVersion: TEMPLATE_VERSION,
    voice: VOICE,
    pipeline: 'studio-craft',
  })
}

function classicKey() {
  return renderKey({
    itemId: ITEM_ID,
    contentHash: 'hash',
    promptVersion: 'p1',
    templateVersion: TEMPLATE_VERSION,
    voice: VOICE,
  })
}

type SetupOptions = {
  studio?: FakeStudio | null
  store?: FakeStore
  container?: FakeContainer
  media?: FakeMedia
  traces?: FakeMedia
  craft?: Partial<NonNullable<ConsumerDeps['craft']>>
  resolved?: Parameters<typeof craftDeps>[2]
  log?: ConsumerDeps['log']
  now?: number
}

const T0 = Date.parse('2026-12-05T10:00:00Z')

function setup(opts: SetupOptions = {}) {
  const studio = opts.studio === undefined ? new FakeStudio() : opts.studio
  const store = opts.store ?? new FakeStore()
  const container = opts.container ?? new FakeContainer()
  const media = opts.media ?? new FakeMedia()
  const rec = recorders()
  const clock = { t: opts.now ?? T0 }
  store.nowForStart = () => new Date(clock.t)
  const alerts: AlertInput[] = []
  const deps: ConsumerDeps = {
    store,
    box: container,
    media: media as unknown as ConsumerDeps['media'],
    ...(opts.traces ? { traces: opts.traces as unknown as ConsumerDeps['traces'] } : {}),
    transition: rec.transition,
    spend: rec.spend,
    voice: VOICE,
    craft: craftDeps(studio, opts.craft, opts.resolved),
    broll: async () => [
      {
        url: 'https://videos.pexels.com/video-files/1/a.mp4',
        id: 1,
        beat: 0,
        seconds: 8,
        creator: 'Ana Lee',
        creatorUrl: 'https://www.pexels.com/@ana',
        pageUrl: 'https://www.pexels.com/video/server-rack-1/',
      },
    ],
    alert: async (input) => {
      alerts.push(input)
    },
    log: opts.log ?? silentLog,
    now: () => clock.t,
  }
  return { deps, studio, store, container, media, rec, alerts, clock }
}

const first = { itemId: ITEM_ID }
/** A later delivery of a job the box accepted: the only kind that asks the box how it is doing. */
const checkIn = (deferrals = 1, extra: object = {}) => ({
  itemId: ITEM_ID,
  pipeline: 'studio-craft',
  deferrals,
  accepted: true,
  ...extra,
})

/** A later delivery of a job the box never took (busy or unreachable answers): it submits again. */
const deferred = (deferrals = 1, extra: object = {}) => ({
  itemId: ITEM_ID,
  pipeline: 'studio-craft',
  deferrals,
  ...extra,
})

async function seedRunning(store: FakeStore, startedAt: Date) {
  const key = await craftKey()
  store.renders.set(key, {
    id: 'r1',
    status: 'rendering',
    videoKey: null,
    posterKey: null,
    startedAt,
    error: null,
  })
  return key
}

/** The next craft attempt of the same item: never a classic message. */
const nextAttempt = (n: number, extra: object = {}): JobResult => ({
  action: 'defer',
  delaySeconds: STUDIO_ATTEMPT_RETRY_DELAY_SECONDS,
  message: { itemId: ITEM_ID, pipeline: 'studio-craft', craftAttempt: n, ...extra },
})

const asMessage = (result: JobResult) => (result as { message: object }).message

type Ctx = ReturnType<typeof setup>

/** Follows deferred messages like the queue does, advancing the clock by each delay. */
async function drive(ctx: Ctx, first: object, max = 80) {
  const results: JobResult[] = []
  const messages: object[] = [first]
  let current: object | null = first
  for (let i = 0; i < max && current; i++) {
    const result = await processRenderJob(ctx.deps, current, 1)
    results.push(result)
    if (result.action === 'defer') {
      ctx.clock.t += result.delaySeconds * 1000
      current = result.message
      messages.push(current)
    } else current = null
  }
  return { results, messages }
}

const isClassic = (message: object) => (message as { pipeline?: string }).pipeline === 'classic'

class SimBox extends FakeStudio {
  jobs = new Map<string, StudioState>()
  /** What becomes of each newly accepted job, in order; the default is a finished reel. */
  plan: StudioState[] = []
  otherJobRunning = false
  unreachable = false
  async submit(job: StudioJob) {
    this.calls.push('submit')
    if (this.unreachable) throw new RenderJobError('container_unreachable', 'down')
    if (this.jobs.has(job.jobId)) return { state: 'running' as const }
    if (this.otherJobRunning) throw new RenderJobError('busy', 'busy')
    this.jobs.set(job.jobId, this.plan.shift() ?? doneState())
    this.submitted.push(job)
    return { state: 'running' as const }
  }
  async state(jobId = '') {
    this.calls.push('state')
    if (this.unreachable) throw new RenderJobError('container_unreachable', 'down')
    return this.jobs.get(jobId) ?? { state: 'absent' as const }
  }
  async remove(jobId = '') {
    this.calls.push('remove')
    this.jobs.delete(jobId)
  }
}

const gatedState = (): StudioState => ({
  state: 'gated',
  reasons: ['s1:honesty:POC'],
  report: makeReport({ gateReasons: ['honesty'] }),
})
const failedState = (): StudioState => ({ state: 'failed', reasons: ['budget'] })
const absentState = (): StudioState => ({ state: 'absent' })

const firstRetry = (store: FakeStore) =>
  (store.retries[0]!.meta.attempts as { reason: string }[])[0]!.reason

describe('studio-craft routing', () => {
  it('hands the job to the studio box and defers 45 s as a check-in, using no retry', async () => {
    const { deps, studio, store, container, rec } = setup()
    const key = await craftKey()

    const result = await processRenderJob(deps, first, 1)

    expect(result).toEqual({
      action: 'defer',
      delaySeconds: STUDIO_CHECK_IN_DELAY_SECONDS,
      message: { itemId: ITEM_ID, deferrals: 1, pipeline: 'studio-craft', accepted: true },
    })
    expect(studio!.calls).toEqual(['submit'])
    expect(container.requests).toEqual([])
    expect(store.ensured).toEqual([{ key, pipeline: 'studio-craft' }])
    expect(key).not.toBe(await classicKey())
    expect(store.calls).toContain('rendering')
    expect(store.attemptsCounted).toBe(1)
    expect(rec.transitions).toEqual([])
    expect(rec.spends).toEqual([])
  })

  it('builds the payload from the resolved profile, item images, Pexels picks and evidence', async () => {
    const store = new FakeStore(
      makeItem({
        images: [
          { url: 'https://img.example/og.png', kind: 'og', alt: 'Cover', width: 1200, height: 630 },
          { url: 'https://img.example/logo.png', kind: 'avatar', role: 'junk' },
        ],
        facts: { repo: { owner: 'acme', name: 'widget', description: 'A cache', stars: 1200 } },
      }),
    )
    const { deps, studio } = setup({ store })
    await processRenderJob(deps, first, 1)
    const job = studio!.submitted[0]!
    const resolved = makeResolved()
    expect(job).toMatchObject({
      itemId: ITEM_ID,
      canonicalUrl: 'https://github.com/acme/widget',
      title: 'Some repo',
      source: 'github',
      images: [{ url: 'https://img.example/og.png', alt: 'Cover', width: 1200, height: 630 }],
      broll: [
        {
          id: '1',
          url: 'https://videos.pexels.com/video-files/1/a.mp4',
          creator: 'Ana Lee',
          creatorUrl: 'https://www.pexels.com/@ana',
          pageUrl: 'https://www.pexels.com/video/server-rack-1/',
          duration: 8,
        },
      ],
      profile: resolved.profile,
      promptSet: resolved.promptSetHash,
    })
    expect(Object.keys(job.models).sort()).toEqual(['claude-haiku-5-5', 'deepseek-flash'])
    expect(job.prompts.system).toEqual(resolved.prompts.system)
    expect(job.profileRef).toBe('craft-ds@1')
    expect(job.scriptPrompts).toEqual(resolved.scriptPrompts)
    expect(Object.keys(job.scriptPrompts).length).toBeGreaterThan(30)
    expect(job.evidence).toContain('acme/widget')
    expect(job.evidence).toContain('1200 stars')
    expect(job.jobId).toMatch(/^r[0-9a-f]{40}$/)
  })

  it('sends the item mentions as research links, without the canonical URL or duplicates', async () => {
    const store = new FakeStore(
      makeItem({
        mentions: [
          { source: 'github', url: 'https://github.com/acme/widget', title: 'Repo' },
          { source: 'hn', url: 'https://news.ycombinator.com/item?id=1', title: 'Show HN: widget' },
          { source: 'hn', url: 'https://news.ycombinator.com/item?id=1', title: 'again' },
          { source: 'reddit', url: null, title: 'no link' },
        ],
      }),
    )
    const { deps, studio } = setup({ store })
    await processRenderJob(deps, first, 1)
    expect(studio!.submitted[0]!.mentions).toEqual([
      { source: 'hn', url: 'https://news.ycombinator.com/item?id=1', title: 'Show HN: widget' },
    ])
  })

  it('skips narration: no TTS provider runs and the classic box is never called', async () => {
    let aura = 0
    const { deps, container } = setup()
    deps.aura = {
      ai: {
        run: async () => {
          aura++
          return {}
        },
      } as never,
      speaker: 'luna',
    }
    await processRenderJob(deps, first, 1)
    expect(aura).toBe(0)
    expect(container.requests).toEqual([])
  })

  it('checks on a running job without a new submit, a new attempt or a reset start time', async () => {
    const store = new FakeStore()
    const started = new Date('2026-12-05T10:00:00Z')
    await seedRunning(store, started)
    const { deps, studio } = setup({ store, now: started.getTime() + 60_000 })
    const result = await processRenderJob(deps, checkIn(3), 1)
    expect(result).toEqual({
      action: 'defer',
      delaySeconds: 45,
      message: { itemId: ITEM_ID, deferrals: 4, pipeline: 'studio-craft', accepted: true },
    })
    expect(studio!.calls).toEqual(['state'])
    expect(store.calls).not.toContain('rendering')
    expect(store.attemptsCounted).toBe(0)
  })

  it('keeps the priority flag and the attempt number through check-ins', async () => {
    const store = new FakeStore()
    const started = new Date('2026-12-05T10:00:00Z')
    await seedRunning(store, started)
    const { deps } = setup({ store, now: started.getTime() + 1000 })
    const result = await processRenderJob(deps, checkIn(1, { priority: true, craftAttempt: 2 }), 1)
    expect(result).toMatchObject({
      action: 'defer',
      message: {
        itemId: ITEM_ID,
        deferrals: 2,
        pipeline: 'studio-craft',
        accepted: true,
        priority: true,
        craftAttempt: 2,
      },
    })
  })

  it('gives a later attempt its own box job id, so a leftover job cannot answer for it', async () => {
    const { deps, studio } = setup()
    await processRenderJob(deps, first, 1)
    await processRenderJob(deps, { itemId: ITEM_ID, pipeline: 'studio-craft', craftAttempt: 2 }, 1)
    const [one, two] = studio!.submitted.map((j) => j.jobId)
    expect(one).toMatch(/^r[0-9a-f]{40}$/)
    expect(two).toBe(`${one}-a2`)
  })
})

describe('studio-craft done', () => {
  async function doneSetup(
    over: Partial<ReturnType<typeof makeReport>> = {},
    studio = new FakeStudio(),
  ) {
    studio.state_ = doneState(over)
    const store = new FakeStore()
    const started = new Date('2026-12-05T10:00:00Z')
    const key = await seedRunning(store, started)
    const ctx = setup({ studio, store, now: started.getTime() + 8 * 60_000 })
    return { ...ctx, key }
  }

  it('streams video and poster to R2, then deletes the box job and moves the item to rendered', async () => {
    const { deps, studio, store, media, rec, key } = await doneSetup()
    const result = await processRenderJob(deps, checkIn(10), 1)

    expect(result).toEqual({ action: 'ack' })
    expect(studio!.calls).toEqual(['state', 'download:video', 'download:poster', 'remove'])
    expect(media.puts.map((p) => [p.key, p.contentType, p.streamed])).toEqual([
      [videoKeyFor(ITEM_ID, key), 'video/mp4', true],
      [posterKeyFor(ITEM_ID, key), 'image/jpeg', true],
    ])
    expect(rec.transitions.map((t) => `${t.from}->${t.to}`)).toEqual([
      'embedded->voiced',
      'voiced->rendered',
    ])
    const done = store.renders.get(key)!.done!
    expect(done).toMatchObject({
      bytes: 1000,
      videoDurationMs: 97_300,
      pipeline: 'studio-craft',
      box: 'studio',
    })
    expect(done.pipelineMeta).toMatchObject({
      pipeline: 'studio-craft',
      profile: 'craft-ds@1',
      promptSet: 'b'.repeat(64),
      kitVersion: 1,
      costUsd: 0.0392,
      tokens: { input: 95_000, output: 34_200, cacheRead: 20_000, cacheWrite: 1_000 },
      fallbacks: [],
      gateReasons: [],
      pexelsCredits: [
        {
          creator: 'Ana Lee',
          creatorUrl: 'https://www.pexels.com/@ana',
          pageUrl: expect.any(String),
        },
        expect.objectContaining({ creator: 'Bo Chen' }),
      ],
    })
    expect(done.pipelineMeta!.stages).toEqual([
      { name: 'script', ms: 40_000, ok: true },
      { name: 'author', ms: 90_000, ok: true },
      { name: 'render', ms: 430_000, ok: true },
    ])
    expect(done.credits).toEqual([
      expect.objectContaining({
        kind: 'stock',
        provider: 'pexels',
        creator: 'Ana Lee',
        url: 'https://www.pexels.com/video/server-rack-1/',
        craft: true,
      }),
      expect.objectContaining({ kind: 'stock', creator: 'Bo Chen', craft: true }),
    ])
  })

  it('records one llm spend row per report entry with role, model, profile, prompt set, pipeline', async () => {
    const { deps, rec, key } = await doneSetup()
    await processRenderJob(deps, checkIn(10), 1)
    expect(rec.spends.map((s) => s.category)).toEqual(['llm', 'llm', 'llm'])
    expect(rec.spends.map((s) => [s.meta!.role, s.meta!.model, s.costUsd])).toEqual([
      ['planner', 'deepseek-flash', 0.0042],
      ['writer', 'deepseek-flash', 0.031],
      ['imageCaption', 'claude-haiku-5-5', 0.004],
    ])
    expect(rec.spends[1]).toMatchObject({
      units: 110_000,
      meta: {
        profile: 'craft-ds@1',
        promptSet: 'b'.repeat(64),
        pipeline: 'studio-craft',
        renderKey: key,
        peak: true,
        calls: 4,
      },
    })
  })

  it('stores the cited sources next to the stock credits, once per URL', async () => {
    const reference = {
      title: 'Widget 2.0 ships',
      url: 'https://news.example/widget',
      host: 'news.example',
      kind: 'news' as const,
    }
    const { deps, store, key } = await doneSetup({ references: [reference, { ...reference }] })
    await processRenderJob(deps, checkIn(10), 1)
    const credits = store.renders.get(key)!.done!.credits!
    expect(credits).toHaveLength(3)
    expect(credits[2]).toEqual({
      kind: 'source',
      title: 'Widget 2.0 ships',
      url: 'https://news.example/widget',
      host: 'news.example',
      sourceKind: 'news',
    })
  })

  it('books the narration GPU bill as a tts row, outside the llm daily cap', async () => {
    const voice = { engine: 'qwen' as const, fallbackUsed: false, gpuUsd: 0.012, seconds: 41.5 }
    const { deps, rec, key } = await doneSetup({ voice })
    await processRenderJob(deps, checkIn(10), 1)
    const tts = rec.spends.filter((s) => s.category === 'tts')
    expect(tts).toEqual([
      {
        category: 'tts',
        units: 41.5,
        costUsd: 0.012,
        meta: expect.objectContaining({ renderKey: key, provider: 'qwen-genz' }),
      },
    ])
    expect(rec.spends.filter((s) => s.category === 'llm')).toHaveLength(3)
  })

  it('books no tts row when the box reports no voice cost', async () => {
    const voice = { engine: 'edge' as const, fallbackUsed: true, gpuUsd: 0, seconds: 40 }
    const { deps, rec } = await doneSetup({ voice })
    await processRenderJob(deps, checkIn(10), 1)
    expect(rec.spends.some((s) => s.category === 'tts')).toBe(false)
  })

  it('streams a 60 MB reel without holding it whole', async () => {
    const studio = new FakeStudio()
    studio.videoBytes = 60 * MB
    studio.videoLengthHeader = 60 * MB
    const { deps, media, rec } = await doneSetup(
      { video: { bytes: 60 * MB, durationSec: 97.3, width: 1080, height: 1920, crf: 24 } },
      studio,
    )
    expect(await processRenderJob(deps, checkIn(10), 1)).toEqual({ action: 'ack' })
    expect(media.puts[0]).toMatchObject({ bytes: 60 * MB, streamed: true })
    expect(media.puts[0]!.maxChunk).toBeLessThanOrEqual(MB)
    expect(rec.transitions.at(-1)).toMatchObject({ to: 'rendered' })
  })

  it('starts the next attempt when the report is over 64 MB (too_large) and never downloads it', async () => {
    const { deps, studio, store, key } = await doneSetup({
      video: { bytes: 65 * MB, durationSec: 97.3, width: 1080, height: 1920, crf: 24 },
    })
    expect(await processRenderJob(deps, checkIn(10), 1)).toEqual(nextAttempt(2))
    expect(studio!.calls).toEqual(['state', 'remove'])
    expect(firstRetry(store)).toBe('too_large')
    expect(store.retries[0]!.key).toBe(key)
  })

  it('starts the next attempt when the stream outgrows the cap although the report said less', async () => {
    const studio = new FakeStudio()
    studio.videoBytes = 70 * MB
    studio.videoLengthHeader = null
    const { deps, media, store } = await doneSetup(
      { video: { bytes: 64 * MB, durationSec: 97.3, width: 1080, height: 1920, crf: 24 } },
      studio,
    )
    expect(await processRenderJob(deps, checkIn(10), 1)).toEqual(nextAttempt(2))
    expect(media.puts).toEqual([])
    expect(firstRetry(store)).toBe('too_large')
  })

  it('starts the next attempt when the download length disagrees with the report', async () => {
    const studio = new FakeStudio()
    studio.videoBytes = 999
    studio.videoLengthHeader = 999
    const { deps, media, store } = await doneSetup({}, studio)
    expect(await processRenderJob(deps, checkIn(10), 1)).toEqual(nextAttempt(2))
    expect(media.puts).toEqual([])
    expect(firstRetry(store)).toBe('bad_report')
  })

  it('starts the next attempt when a done job has no video in its report', async () => {
    const { deps, store } = await doneSetup({ video: undefined })
    expect(await processRenderJob(deps, checkIn(10), 1)).toEqual(nextAttempt(2))
    expect(firstRetry(store)).toBe('bad_report')
  })

  it('keeps waiting, with the accepted mark, when the download fails in transit', async () => {
    const studio = new FakeStudio()
    studio.failVideoDownload = new RenderJobError('container_unreachable', 'reset')
    const { deps, store, key } = await doneSetup({}, studio)
    expect(await processRenderJob(deps, checkIn(10), 1)).toMatchObject({
      action: 'defer',
      delaySeconds: 45,
      message: { itemId: ITEM_ID, pipeline: 'studio-craft', deferrals: 11, accepted: true },
    })
    expect(store.renders.get(key)!.status).toBe('rendering')
    expect(store.calls).not.toContain('retry_pending')
    expect(studio.calls).not.toContain('remove')
    expect(store.retries).toEqual([])
  })

  it('keeps the attempt history on a reel that shipped after an earlier attempt failed', async () => {
    const studio = new FakeStudio()
    studio.state_ = doneState()
    const store = new FakeStore()
    const started = new Date('2026-12-05T10:00:00Z')
    const key = await seedRunning(store, started)
    store.renders.get(key)!.pipelineMeta = {
      pipeline: 'studio-craft',
      attempts: [{ n: 1, reason: 'gated', reasons: ['x'], at: '2026-12-05T09:00:00.000Z' }],
    }
    const { deps } = setup({ studio, store, now: started.getTime() + 60_000 })
    await processRenderJob(deps, checkIn(3, { craftAttempt: 2 }), 1)
    expect(store.renders.get(key)!.done!.pipelineMeta).toMatchObject({
      attempts: [{ n: 1, reason: 'gated', reasons: ['x'] }],
    })
  })

  it('acks a stale transition from another delivery', async () => {
    const { deps, rec } = await doneSetup()
    deps.transition = async (input) => {
      rec.transitions.push(input)
      throw new StaleTransitionError(ITEM_ID, 'embedded')
    }
    expect(await processRenderJob(deps, checkIn(10), 1)).toEqual({ action: 'ack' })
  })

  it('treats a render already marked done as finished, with no studio call', async () => {
    const store = new FakeStore()
    const key = await craftKey()
    store.renders.set(key, {
      id: 'r1',
      status: 'done',
      videoKey: 'v',
      posterKey: 'p',
      startedAt: null,
      error: null,
    })
    const { deps, studio, rec } = setup({ store })
    expect(await processRenderJob(deps, checkIn(2), 1)).toEqual({ action: 'ack' })
    expect(studio!.calls).toEqual([])
    expect(rec.transitions.map((t) => t.to)).toEqual(['voiced', 'rendered'])
  })
})

describe('studio-craft: a failed attempt starts the next one, never classic', () => {
  async function stateCase(state: StudioState, now = 60_000) {
    const studio = new FakeStudio()
    studio.state_ = state
    const store = new FakeStore()
    const started = new Date('2026-12-05T10:00:00Z')
    const key = await seedRunning(store, started)
    const ctx = setup({ studio, store, now: started.getTime() + now })
    return { ...ctx, key }
  }

  it('on gated: records the reasons and the spend, removes the box job, queues attempt 2', async () => {
    const { deps, studio, store, key, rec, container } = await stateCase({
      state: 'gated',
      reasons: ['claims-match-facts: line 3', 'citation check failed'],
      report: makeReport({ gateReasons: ['claims-match-facts'] }),
    })
    expect(await processRenderJob(deps, checkIn(4), 1)).toEqual(nextAttempt(2))
    expect(studio!.calls).toEqual(['state', 'remove'])
    expect(store.retries).toHaveLength(1)
    expect(store.retries[0]!.key).toBe(key)
    expect(store.retries[0]!.meta).toMatchObject({
      pipeline: 'studio-craft',
      attempts: [
        {
          n: 1,
          reason: 'gated',
          reasons: ['claims-match-facts: line 3', 'citation check failed'],
          at: '2026-12-05T10:01:00.000Z',
        },
      ],
      gateReasons: ['claims-match-facts'],
      profile: 'craft-ds@1',
    })
    expect(store.renders.get(key)!.status).toBe('queued')
    expect(store.exhausted).toEqual([])
    expect(rec.spends).toHaveLength(3)
    expect(rec.transitions).toEqual([])
    expect(container.requests).toEqual([])
  })

  it.each([
    ['failed', failedState(), 'failed', ['budget']],
    ['absent after submit (the box lost the job)', absentState(), 'absent', []],
  ])('on %s', async (_name, state, reason, reasons) => {
    const { deps, store } = await stateCase(state)
    expect(await processRenderJob(deps, checkIn(4), 1)).toEqual(nextAttempt(2))
    expect(store.retries[0]!.meta.attempts).toMatchObject([{ n: 1, reason, reasons }])
  })

  it('past the 40 minute limit while the box still runs it', async () => {
    const { deps, studio, store } = await stateCase(
      { state: 'running' },
      STUDIO_TIME_LIMIT_MS + 1000,
    )
    expect(await processRenderJob(deps, checkIn(60), 1)).toEqual(nextAttempt(2))
    expect(studio!.calls).toEqual(['state', 'remove'])
    expect(firstRetry(store)).toBe('timeout')
  })

  it('past the limit it still ships a job the box finished meanwhile', async () => {
    const { deps, rec } = await stateCase(doneState(), STUDIO_TIME_LIMIT_MS + 1000)
    expect(await processRenderJob(deps, checkIn(60), 1)).toEqual({ action: 'ack' })
    expect(rec.transitions.at(-1)).toMatchObject({ to: 'rendered' })
  })

  it('keeps the queue-jump flag on the next attempt', async () => {
    const { deps } = await stateCase(failedState())
    expect(await processRenderJob(deps, checkIn(4, { priority: true }), 1)).toEqual(
      nextAttempt(2, { priority: true }),
    )
  })

  it('numbers the attempts and keeps the earlier ones in the meta', async () => {
    const store = new FakeStore()
    const started = new Date('2026-12-05T10:00:00Z')
    const key = await seedRunning(store, started)
    store.renders.get(key)!.pipelineMeta = {
      pipeline: 'studio-craft',
      attempts: [{ n: 1, reason: 'gated', reasons: ['a'], at: '2026-12-05T09:00:00.000Z' }],
    }
    const studio = new FakeStudio()
    studio.state_ = failedState()
    const { deps } = setup({ studio, store, now: started.getTime() + 60_000 })
    expect(await processRenderJob(deps, checkIn(4, { craftAttempt: 2 }), 1)).toEqual(nextAttempt(3))
    expect(store.retries[0]!.meta.attempts).toMatchObject([
      { n: 1, reason: 'gated', reasons: ['a'] },
      { n: 2, reason: 'failed', reasons: ['budget'] },
    ])
  })

  it('gated, then attempt 2 on a fresh box job, then done', async () => {
    const box = new SimBox()
    box.plan = [gatedState(), doneState()]
    const ctx = setup({ studio: box })
    const key = await craftKey()
    const { results, messages } = await drive(ctx, first)

    expect(results.at(-1)).toEqual({ action: 'ack' })
    expect(box.submitted.map((j) => j.jobId)).toHaveLength(2)
    expect(box.submitted[1]!.jobId).toBe(`${box.submitted[0]!.jobId}-a2`)
    expect(messages.some(isClassic)).toBe(false)
    expect(messages).toContainEqual({ itemId: ITEM_ID, pipeline: 'studio-craft', craftAttempt: 2 })
    expect(ctx.container.requests).toEqual([])
    const row = ctx.store.renders.get(key)!
    expect(row.status).toBe('done')
    expect(row.done!.pipelineMeta).toMatchObject({
      attempts: [{ n: 1, reason: 'gated', reasons: ['s1:honesty:POC'] }],
    })
    expect(ctx.rec.transitions.map((t) => `${t.from}->${t.to}`)).toEqual([
      'embedded->voiced',
      'voiced->rendered',
    ])
    expect(ctx.alerts).toEqual([])
  })

  it('three failed attempts fail the item as studio_exhausted, with no classic message ever', async () => {
    const box = new SimBox()
    box.plan = [gatedState(), failedState(), absentState()]
    const ctx = setup({ studio: box })
    const key = await craftKey()
    const { results, messages } = await drive(ctx, first)

    expect(results.at(-1)).toEqual({ action: 'ack' })
    expect(messages.some(isClassic)).toBe(false)
    expect(ctx.container.requests).toEqual([])
    expect(box.submitted).toHaveLength(STUDIO_MAX_ATTEMPTS)
    expect(ctx.store.retries).toHaveLength(STUDIO_MAX_ATTEMPTS - 1)
    expect(ctx.store.exhausted).toHaveLength(1)
    expect(ctx.store.exhausted[0]).toMatchObject({ key, error: 'studio_exhausted' })
    expect(ctx.store.exhausted[0]!.meta.attempts).toMatchObject([
      { n: 1, reason: 'gated' },
      { n: 2, reason: 'failed' },
      { n: 3, reason: 'absent' },
    ])
    expect(ctx.store.renders.get(key)).toMatchObject({
      status: 'failed',
      error: 'studio_exhausted',
    })
    expect(ctx.rec.transitions).toEqual([
      expect.objectContaining({
        itemId: ITEM_ID,
        from: 'embedded',
        to: 'failed',
        error: 'studio_exhausted',
      }),
    ])
    expect(ctx.alerts.map((a) => a.key)).toEqual(['studio_exhausted'])
  })

  it('waits two minutes between attempts', async () => {
    const box = new SimBox()
    box.plan = [failedState(), failedState(), failedState()]
    const ctx = setup({ studio: box })
    const { results } = await drive(ctx, first)
    const retries = results.filter((r) => {
      const m = (r as { message?: { craftAttempt?: number; deferrals?: number } }).message
      return r.action === 'defer' && m?.craftAttempt && !m.deferrals
    })
    expect(retries.map((r) => (r as { delaySeconds: number }).delaySeconds)).toEqual([120, 120])
  })

  it('an exhausted item that is already re-rendering keeps its reel: only the row fails', async () => {
    const store = new FakeStore(makeItem({ status: 'rendered' }))
    const started = new Date('2026-12-05T10:00:00Z')
    await seedRunning(store, started)
    const studio = new FakeStudio()
    studio.state_ = failedState()
    const { deps, rec } = setup({ studio, store, now: started.getTime() + 60_000 })
    expect(await processRenderJob(deps, checkIn(4, { craftAttempt: 3 }), 1)).toEqual({
      action: 'ack',
    })
    expect(store.exhausted).toHaveLength(1)
    expect(rec.transitions).toEqual([])
  })

  it('finishes the item on a redelivery after the row was already marked exhausted', async () => {
    const store = new FakeStore()
    const key = await craftKey()
    store.renders.set(key, {
      id: 'r1',
      status: 'failed',
      videoKey: null,
      posterKey: null,
      startedAt: null,
      error: 'studio_exhausted',
    })
    const { deps, studio, rec } = setup({ store })
    expect(await processRenderJob(deps, checkIn(4, { craftAttempt: 3 }), 2)).toEqual({
      action: 'ack',
    })
    expect(studio!.calls).toEqual([])
    expect(rec.transitions).toEqual([
      expect.objectContaining({ from: 'embedded', to: 'failed', error: 'studio_exhausted' }),
    ])
  })

  it('an item without a source the box can take is exhausted at once, still not classic', async () => {
    const store = new FakeStore(makeItem({ source: null }))
    const { deps, studio, rec, container } = setup({ store })
    expect(await processRenderJob(deps, first, 1)).toEqual({ action: 'ack' })
    expect(studio!.calls).toEqual([])
    expect(container.requests).toEqual([])
    expect(store.exhausted[0]!.meta.attempts).toMatchObject([{ n: 1, reason: 'no_source' }])
    expect(rec.transitions).toEqual([
      expect.objectContaining({ to: 'failed', error: 'studio_exhausted' }),
    ])
  })

  describe('after the stuck reaper failed the craft row', () => {
    async function reaped(now = Date.parse('2026-12-05T11:00:00Z')) {
      const studio = new FakeStudio()
      const store = new FakeStore()
      const key = await craftKey()
      store.renders.set(key, {
        id: 'r1',
        status: 'failed',
        videoKey: null,
        posterKey: null,
        startedAt: new Date('2026-12-05T10:00:00Z'),
        error: 'stuck_timeout',
      })
      const ctx = setup({ studio, store, now })
      return { ...ctx, key }
    }

    it('a check-in counts it as a timed out attempt: no submit, the box job removed', async () => {
      const { deps, studio, store, rec } = await reaped()
      expect(await processRenderJob(deps, checkIn(60), 1)).toEqual(nextAttempt(2))
      expect(studio!.calls).toEqual(['remove'])
      expect(store.calls).not.toContain('rendering')
      expect(firstRetry(store)).toBe('timeout')
      expect(rec.transitions).toEqual([])
    })

    it('a new request on the same row starts a fresh sequence instead', async () => {
      const { deps, studio, store } = await reaped()
      const result = await processRenderJob(deps, { itemId: ITEM_ID, pipeline: 'studio-craft' }, 1)
      expect(studio!.calls).toEqual(['submit'])
      expect(result).toMatchObject({ action: 'defer', message: { accepted: true } })
      expect(store.restarts[0]!.meta.earlier).toMatchObject([{ n: 1, reason: 'timeout' }])
    })
  })

  it('a stale transition while failing the item is an ack', async () => {
    const store = new FakeStore()
    const started = new Date('2026-12-05T10:00:00Z')
    await seedRunning(store, started)
    const studio = new FakeStudio()
    studio.state_ = failedState()
    const { deps } = setup({ studio, store, now: started.getTime() + 60_000 })
    deps.transition = async () => {
      throw new StaleTransitionError(ITEM_ID, 'embedded')
    }
    expect(await processRenderJob(deps, checkIn(4, { craftAttempt: 3 }), 1)).toEqual({
      action: 'ack',
    })
  })

  it('the box refusing the payload is a failed attempt, with the rule named and no spend', async () => {
    const studio = new FakeStudio()
    studio.submitError = new RenderJobError(
      'bad_container_response',
      'submit: invalid_job (scriptPrompts: studio.plan.task is missing)',
    )
    const { deps, store, rec } = setup({ studio })
    expect(await processRenderJob(deps, first, 1)).toEqual(nextAttempt(2))
    expect(store.retries[0]!.meta.attempts).toMatchObject([
      {
        n: 1,
        reason: 'failed',
        reasons: ['submit: invalid_job (scriptPrompts: studio.plan.task is missing)'],
      },
    ])
    expect(rec.spends).toEqual([])
  })
})

describe('an admin render or retry on an item whose craft attempts already failed', () => {
  async function exhaustedRow(error = 'studio_exhausted') {
    const store = new FakeStore()
    const key = await craftKey()
    store.renders.set(key, {
      id: 'r1',
      status: 'failed',
      videoKey: null,
      posterKey: null,
      startedAt: new Date('2026-12-05T09:00:00Z'),
      error,
      pipelineMeta: {
        pipeline: 'studio-craft',
        attempts: [1, 2, 3].map((n) => ({
          n,
          reason: 'gated',
          reasons: [],
          at: `2026-12-05T0${n}:00:00.000Z`,
        })),
      },
    })
    return { store, key }
  }

  it('Render with version starts a fresh craft attempt, not a classic job', async () => {
    const { store, key } = await exhaustedRow()
    const { deps, studio, container } = setup({ store })
    const result = await processRenderJob(
      deps,
      { itemId: ITEM_ID, pipeline: 'studio-craft', priority: true },
      1,
    )
    expect(store.restarts).toHaveLength(1)
    expect(store.restarts[0]!.key).toBe(key)
    expect(store.restarts[0]!.meta.earlier).toHaveLength(3)
    expect(store.restarts[0]!.meta).not.toHaveProperty('attempts')
    expect(studio!.calls).toEqual(['submit'])
    expect(studio!.submitted[0]!.jobId).toMatch(/^r[0-9a-f]{40}$/)
    expect(result).toEqual({
      action: 'defer',
      delaySeconds: STUDIO_CHECK_IN_DELAY_SECONDS,
      message: {
        itemId: ITEM_ID,
        pipeline: 'studio-craft',
        deferrals: 1,
        accepted: true,
        priority: true,
      },
    })
    expect(container.requests).toEqual([])
    expect(store.renders.get(key)!.status).toBe('rendering')
  })

  it('a plain admin retry (the reconciler sends no version) takes craft again from the setting', async () => {
    const { store } = await exhaustedRow()
    const { deps, studio, container } = setup({ store })
    const result = await processRenderJob(deps, { itemId: ITEM_ID, attempt: 0 }, 1)
    expect(studio!.calls).toEqual(['submit'])
    expect(container.requests).toEqual([])
    expect(result).toMatchObject({ action: 'defer', message: { accepted: true } })
  })

  it('then gets three more attempts of its own', async () => {
    const { store } = await exhaustedRow()
    const box = new SimBox()
    box.plan = [failedState(), failedState(), failedState()]
    const ctx = setup({ studio: box, store })
    const { results, messages } = await drive(ctx, {
      itemId: ITEM_ID,
      pipeline: 'studio-craft',
      priority: true,
    })
    expect(box.submitted).toHaveLength(3)
    expect(results.at(-1)).toEqual({ action: 'ack' })
    expect(messages.some(isClassic)).toBe(false)
    expect(store.exhausted).toHaveLength(1)
    expect(store.exhausted[0]!.meta.earlier).toHaveLength(3)
  })

  it('still waits for the cap before restarting a sequence', async () => {
    const { store } = await exhaustedRow()
    store.studioSpent = 1.9
    const { deps, studio } = setup({ store })
    const result = await processRenderJob(
      deps,
      { itemId: ITEM_ID, pipeline: 'studio-craft', priority: true },
      1,
    )
    expect(result).toMatchObject({ action: 'defer', message: { priority: true } })
    expect(studio!.calls).toEqual([])
    expect(store.renders.values().next().value!.status).toBe('queued')
  })
})

describe('studio-craft over the daily cap waits for the next UTC day', () => {
  const overCap = () => {
    const store = new FakeStore()
    store.studioSpent = 1.8
    return store
  }

  it('re-enqueues the same message with the longest delay a queue allows, and nothing else', async () => {
    const store = overCap()
    const { deps, studio, container, rec, alerts } = setup({ store })
    const result = await processRenderJob(deps, first, 1)
    expect(result).toEqual({
      action: 'defer',
      delaySeconds: QUEUE_MAX_DELAY_SECONDS,
      message: { itemId: ITEM_ID },
    })
    expect(studio!.calls).toEqual([])
    expect(container.requests).toEqual([])
    expect(rec.spends).toEqual([])
    expect(alerts).toEqual([])
    expect(store.exhausted).toEqual([])
    expect(store.retries).toEqual([])
    expect(store.calls.some((c) => c.startsWith('failed:'))).toBe(false)
  })

  it('keeps the render row queued and records waiting_for_cap on it', async () => {
    const store = overCap()
    const { deps } = setup({ store })
    await processRenderJob(deps, first, 1)
    const row = store.renders.get(await craftKey())!
    expect(row.status).toBe('queued')
    expect(row.pipelineMeta).toMatchObject({ waiting: { reason: 'waiting_for_cap' } })
    expect(store.waits[0]!.until.getTime()).toBe(T0 + QUEUE_MAX_DELAY_SECONDS * 1000)
  })

  it('wakes a requested reel at 00:05 UTC and a normal one ten minutes later', async () => {
    const evening = Date.parse('2026-12-05T20:00:00Z')
    const priority = setup({ store: overCap(), now: evening })
    const normal = setup({ store: overCap(), now: evening })
    expect(await processRenderJob(priority.deps, { ...first, priority: true }, 1)).toEqual({
      action: 'defer',
      delaySeconds: 4 * 3600 + 5 * 60,
      message: { itemId: ITEM_ID, priority: true },
    })
    expect(await processRenderJob(normal.deps, first, 1)).toMatchObject({
      delaySeconds: 4 * 3600 + 15 * 60,
    })
  })

  it('chains 12 h hops and submits once the new day has room, without a failure on the way', async () => {
    const store = overCap()
    const ctx = setup({ store })
    const first_ = await processRenderJob(ctx.deps, { ...first, priority: true }, 1)
    ctx.clock.t += (first_ as { delaySeconds: number }).delaySeconds * 1000
    const hop = await processRenderJob(ctx.deps, asMessage(first_), 1)
    expect(hop).toMatchObject({ action: 'defer', delaySeconds: 2 * 3600 + 5 * 60 })
    ctx.clock.t += (hop as { delaySeconds: number }).delaySeconds * 1000
    expect(new Date(ctx.clock.t).toISOString()).toBe('2026-12-06T00:05:00.000Z')
    store.studioSpent = 0
    const done = await processRenderJob(ctx.deps, asMessage(hop), 1)
    expect(ctx.studio!.calls).toEqual(['submit'])
    expect(done).toMatchObject({ action: 'defer', message: { accepted: true, priority: true } })
    expect(store.calls.some((c) => c.startsWith('failed:'))).toBe(false)
  })

  it('does not count as a busy deferral or a retry: a hundred hops keep the message as it was', async () => {
    const store = overCap()
    const ctx = setup({ store })
    let message: object = first
    for (let i = 0; i < 100; i++) {
      const result = await processRenderJob(ctx.deps, message, 1)
      expect(result.action).toBe('defer')
      message = asMessage(result)
      ctx.clock.t += 1000
    }
    expect(message).toEqual({ itemId: ITEM_ID })
    expect(ctx.studio!.calls).toEqual([])
  })

  it('judges every later attempt by the cap too, keeping its attempt number', async () => {
    const store = overCap()
    const { deps, studio } = setup({ store })
    const result = await processRenderJob(
      deps,
      { itemId: ITEM_ID, pipeline: 'studio-craft', craftAttempt: 2 },
      1,
    )
    expect(result).toMatchObject({
      action: 'defer',
      message: { itemId: ITEM_ID, pipeline: 'studio-craft', craftAttempt: 2 },
    })
    expect(studio!.calls).toEqual([])
  })

  it('does not judge the cap for a check-in on a job the box already took', async () => {
    const store = overCap()
    store.studioSpent = 1.99
    const started = new Date('2026-12-05T10:00:00Z')
    await seedRunning(store, started)
    const { deps, studio } = setup({ store, now: started.getTime() + 120_000 })
    const result = await processRenderJob(deps, checkIn(2), 1)
    expect(result).toMatchObject({ action: 'defer', message: { deferrals: 3 } })
    expect(studio!.calls).toEqual(['state'])
  })

  it('still takes the job when the cap has room', async () => {
    const store = new FakeStore()
    store.studioSpent = 1.2
    const { deps, studio } = setup({ store })
    await processRenderJob(deps, first, 1)
    expect(studio!.calls).toEqual(['submit'])
  })

  it('a cap below one reel budget is a configuration wait with an alert, not a wait for tomorrow', async () => {
    const { deps, studio, alerts } = setup({
      craft: {
        settings: async () => ({
          reelPipeline: 'studio-craft',
          craftProfileName: 'craft-ds',
          studioDailySpendCapUsd: 0.5,
        }),
      },
    })
    const result = await processRenderJob(deps, first, 1)
    expect(result).toMatchObject({
      action: 'defer',
      delaySeconds: STUDIO_CONFIG_RETRY_DELAY_SECONDS,
    })
    expect(studio!.calls).toEqual([])
    expect(alerts[0]).toMatchObject({
      key: 'studio_config_unusable',
      fields: { reason: 'cap_below_budget' },
    })
  })
})

describe('studio-craft waiting for the box has no end', () => {
  it('busy 30 times in a row: still deferring, never failed, never classic', async () => {
    const box = new SimBox()
    box.otherJobRunning = true
    const ctx = setup({ studio: box })
    const { results, messages } = await drive(ctx, first, 30)
    expect(results).toHaveLength(30)
    expect(results.every((r) => r.action === 'defer')).toBe(true)
    expect(messages.some(isClassic)).toBe(false)
    expect(messages.at(-1)).toEqual({ itemId: ITEM_ID, deferrals: 30 })
    expect(box.calls.every((c) => c === 'submit')).toBe(true)
    expect(ctx.store.exhausted).toEqual([])
    expect(ctx.store.calls.some((c) => c.startsWith('failed:'))).toBe(false)
    expect(ctx.rec.spends).toEqual([])
    expect(ctx.alerts).toEqual([])
    expect(ctx.store.renders.get(await craftKey())!.status).toBe('queued')
  })

  it('starts at 45 s (10 s for a requested reel) and backs off to 10 minutes', async () => {
    const box = new SimBox()
    box.otherJobRunning = true
    const ctx = setup({ studio: box })
    const { results } = await drive(ctx, first, 45)
    const delays = results.map((r) => (r as { delaySeconds: number }).delaySeconds)
    expect(delays[0]).toBe(45)
    expect(delays[19]).toBe(45)
    expect(delays[20]).toBe(90)
    expect(delays.every((d) => d <= 600)).toBe(true)
    const priority = await processRenderJob(ctx.deps, { ...first, priority: true }, 1)
    expect(priority).toMatchObject({ delaySeconds: 10 })
  })

  it('goes on past the old deferral cap, in the classic number or any other', async () => {
    const box = new SimBox()
    box.otherJobRunning = true
    const { deps, store } = setup({ studio: box })
    for (const deferrals of [BUSY_MAX_DEFERRALS, BUSY_MAX_DEFERRALS + 1, 10_000]) {
      const result = await processRenderJob(deps, { itemId: ITEM_ID, deferrals }, 1)
      expect(result).toEqual({
        action: 'defer',
        delaySeconds: 600,
        message: { itemId: ITEM_ID, deferrals: deferrals + 1 },
      })
    }
    expect(store.exhausted).toEqual([])
  })

  it('keeps the render queued with a waiting note, so the reaper and the reconciler leave it', async () => {
    const box = new SimBox()
    box.otherJobRunning = true
    const { deps, store } = setup({ studio: box })
    await processRenderJob(deps, first, 1)
    const row = store.renders.get(await craftKey())!
    expect(row.status).toBe('queued')
    expect(row.pipelineMeta).toMatchObject({ waiting: { reason: 'box_busy' } })
  })

  it('submits on the delivery after a busy answer, then the box has the job', async () => {
    const box = new SimBox()
    box.otherJobRunning = true
    const ctx = setup({ studio: box })
    const one = await processRenderJob(ctx.deps, first, 1)
    expect(ctx.store.renders.get(await craftKey())!.status).toBe('queued')
    box.otherJobRunning = false
    const two = await processRenderJob(ctx.deps, asMessage(one), 1)
    expect(two).toEqual({
      action: 'defer',
      delaySeconds: STUDIO_CHECK_IN_DELAY_SECONDS,
      message: { itemId: ITEM_ID, pipeline: 'studio-craft', deferrals: 2, accepted: true },
    })
    expect(ctx.store.renders.get(await craftKey())!.status).toBe('rendering')
    expect(box.calls).toEqual(['submit', 'submit'])
  })

  it('a busy box then a finished job: asks the box only about a job it took', async () => {
    const box = new SimBox()
    box.otherJobRunning = true
    const ctx = setup({ studio: box })
    const key = await craftKey()
    const one = await processRenderJob(ctx.deps, first, 1)
    box.otherJobRunning = false
    const two = await processRenderJob(ctx.deps, asMessage(one), 1)
    const three = await processRenderJob(ctx.deps, asMessage(two), 1)
    expect(three).toMatchObject({ action: 'ack' })
    expect(box.calls).toEqual([
      'submit',
      'submit',
      'state',
      'download:video',
      'download:poster',
      'remove',
    ])
    expect(ctx.store.renders.get(key)!.status).toBe('done')
    expect(ctx.container.requests).toEqual([])
  })

  it('an unreachable box before acceptance defers without the accepted mark and submits again', async () => {
    const box = new SimBox()
    box.unreachable = true
    const ctx = setup({ studio: box })
    const one = await processRenderJob(ctx.deps, first, 1)
    expect(asMessage(one)).not.toHaveProperty('accepted')
    expect(asMessage(one)).toMatchObject({ unreachableSince: T0 })
    expect(ctx.store.renders.get(await craftKey())!.pipelineMeta).toMatchObject({
      waiting: { reason: 'box_unreachable' },
    })
    box.unreachable = false
    const two = await processRenderJob(ctx.deps, asMessage(one), 1)
    expect(box.calls).toEqual(['submit', 'submit'])
    expect(two).toMatchObject({ message: { deferrals: 2, accepted: true } })
    expect(asMessage(two)).not.toHaveProperty('unreachableSince')
  })

  it('unreachable for under two hours defers quietly, past two hours it alerts and still defers', async () => {
    const box = new SimBox()
    box.unreachable = true
    const ctx = setup({ studio: box })
    const quiet = await processRenderJob(
      ctx.deps,
      {
        itemId: ITEM_ID,
        deferrals: 5,
        unreachableSince: T0 - STUDIO_UNREACHABLE_ALERT_MS + 60_000,
      },
      1,
    )
    expect(quiet.action).toBe('defer')
    expect(ctx.alerts).toEqual([])

    const loud = await processRenderJob(
      ctx.deps,
      { itemId: ITEM_ID, deferrals: 5, unreachableSince: T0 - STUDIO_UNREACHABLE_ALERT_MS - 1 },
      1,
    )
    expect(loud).toMatchObject({
      action: 'defer',
      message: { deferrals: 6, unreachableSince: T0 - STUDIO_UNREACHABLE_ALERT_MS - 1 },
    })
    expect(ctx.alerts).toHaveLength(1)
    expect(ctx.alerts[0]).toMatchObject({ key: 'studio_unreachable' })
    expect(JSON.stringify(ctx.alerts)).not.toContain(PROMPT_SENTINEL)
    expect(ctx.container.requests).toEqual([])
    expect(ctx.store.exhausted).toEqual([])
  })

  it('a busy answer means the box is reachable again and clears the unreachable clock', async () => {
    const box = new SimBox()
    box.otherJobRunning = true
    const { deps } = setup({ studio: box })
    const result = await processRenderJob(
      deps,
      { itemId: ITEM_ID, deferrals: 5, unreachableSince: T0 - 3 * STUDIO_UNREACHABLE_ALERT_MS },
      1,
    )
    expect(asMessage(result)).not.toHaveProperty('unreachableSince')
  })

  it('defers an unreachable box during a check-in and keeps the render running', async () => {
    const studio = new FakeStudio()
    studio.stateError = new RenderJobError('container_unreachable', 'down')
    const store = new FakeStore()
    const started = new Date('2026-12-05T10:00:00Z')
    const key = await seedRunning(store, started)
    const { deps } = setup({ studio, store, now: started.getTime() + 120_000 })
    const result = await processRenderJob(deps, checkIn(2), 1)
    expect(result).toMatchObject({ action: 'defer', message: { deferrals: 3, accepted: true } })
    expect(store.renders.get(key)!.status).toBe('rendering')
  })

  it('a job the box accepted that it later forgets is a failed attempt (absent), not a wait', async () => {
    const box = new SimBox()
    const ctx = setup({ studio: box })
    const accepted = await processRenderJob(ctx.deps, first, 1)
    box.jobs.clear()
    expect(await processRenderJob(ctx.deps, asMessage(accepted), 1)).toEqual(nextAttempt(2))
    expect(firstRetry(ctx.store)).toBe('absent')
  })

  it('a row left rendering by a crash before the box answered is submitted again, not checked', async () => {
    const box = new SimBox()
    const store = new FakeStore()
    await seedRunning(store, new Date('2026-12-05T10:00:00Z'))
    const { deps } = setup({ studio: box, store, now: Date.parse('2026-12-05T10:01:00Z') })
    const result = await processRenderJob(deps, deferred(3), 1)
    expect(box.calls).toEqual(['submit'])
    expect(result).toMatchObject({ action: 'defer', message: { deferrals: 4, accepted: true } })
    expect(store.exhausted).toEqual([])
  })

  it('keeps the accepted mark when a download hiccup defers a finished job', async () => {
    const studio = new FakeStudio()
    studio.state_ = doneState()
    studio.failVideoDownload = new RenderJobError('busy', 'busy')
    const store = new FakeStore()
    const started = new Date('2026-12-05T10:00:00Z')
    await seedRunning(store, started)
    const { deps } = setup({ studio, store, now: started.getTime() + 60_000 })
    expect(await processRenderJob(deps, checkIn(5), 1)).toMatchObject({
      action: 'defer',
      message: { deferrals: 6, accepted: true },
    })
  })
})

describe('studio-craft that cannot start waits and alerts, never classic', () => {
  it('STUDIO_BOX_URL unset: waits ten minutes with an alert, and the classic box stays unused', async () => {
    const { deps, container, store, alerts } = setup({ studio: null })
    expect(await processRenderJob(deps, first, 1)).toEqual({
      action: 'defer',
      delaySeconds: STUDIO_CONFIG_RETRY_DELAY_SECONDS,
      message: { itemId: ITEM_ID },
    })
    expect(container.requests).toEqual([])
    expect(alerts).toEqual([
      expect.objectContaining({
        key: 'studio_config_unusable',
        fields: { reason: 'studio_unconfigured' },
      }),
    ])
    expect(store.renders.get(await craftKey())!.pipelineMeta).toMatchObject({
      waiting: { reason: 'studio_unconfigured' },
    })
  })

  it('profile not resolving: waits with the core reason, before anything is submitted', async () => {
    const { deps, studio, container, alerts } = setup({ resolved: missingModel() })
    expect(await processRenderJob(deps, first, 1)).toMatchObject({
      action: 'defer',
      delaySeconds: STUDIO_CONFIG_RETRY_DELAY_SECONDS,
    })
    expect(studio!.calls).toEqual([])
    expect(container.requests).toEqual([])
    expect(alerts[0]).toMatchObject({
      key: 'studio_config_unusable',
      fields: { reason: 'profile_unresolved:model_missing' },
    })
  })

  it('a prompt the box would refuse: waits with the missing name, nothing submitted', async () => {
    const resolved = makeResolved()
    delete resolved.scriptPrompts['studio.plan.task']
    const { deps, studio, container, alerts } = setup({ resolved })
    expect(await processRenderJob(deps, first, 1)).toMatchObject({
      action: 'defer',
      delaySeconds: STUDIO_CONFIG_RETRY_DELAY_SECONDS,
    })
    expect(studio!.calls).toEqual([])
    expect(container.requests).toEqual([])
    expect(alerts[0]!.fields).toEqual({ reason: 'prompt_missing:studio.plan.task' })
  })

  it('names an author slot the profile does not pin', async () => {
    const resolved = makeResolved()
    delete resolved.prompts.planFeedbackNotJson
    const { deps, alerts } = setup({ resolved })
    await processRenderJob(deps, first, 1)
    expect(alerts[0]!.fields).toEqual({ reason: 'prompt_missing:planFeedbackNotJson' })
  })

  it('the profile stopping to resolve between a busy answer and the submit is a wait too', async () => {
    const { deps, studio, store } = setup({ resolved: missingModel() })
    expect(await processRenderJob(deps, deferred(2), 1)).toMatchObject({
      action: 'defer',
      message: { itemId: ITEM_ID, pipeline: 'studio-craft', deferrals: 2 },
    })
    expect(studio!.calls).toEqual([])
    expect(store.exhausted).toEqual([])
  })

  it('a craft message with no studio wiring at all waits as well', async () => {
    const { deps, container } = setup()
    deps.craft = undefined
    const result = await processRenderJob(deps, { itemId: ITEM_ID, pipeline: 'studio-craft' }, 1)
    expect(result).toMatchObject({
      action: 'defer',
      delaySeconds: STUDIO_CONFIG_RETRY_DELAY_SECONDS,
    })
    expect(container.requests).toEqual([])
  })

  it('goes on once the configuration is back', async () => {
    const ctx = setup({ resolved: missingModel() })
    const one = await processRenderJob(ctx.deps, first, 1)
    ctx.deps.craft = craftDeps(ctx.studio)
    await processRenderJob(ctx.deps, asMessage(one), 1)
    expect(ctx.studio!.calls).toEqual(['submit'])
  })
})

describe('which version renders', () => {
  const classicSetting = {
    settings: async () => ({
      reelPipeline: 'classic' as const,
      craftProfileName: 'craft-ds',
      studioDailySpendCapUsd: 2,
    }),
  }

  it('new items take craft when reel_pipeline is studio-craft, whatever the spend', async () => {
    const store = new FakeStore()
    store.studioSpent = 1.8
    const { deps, container } = setup({ store })
    await processRenderJob(deps, first, 1)
    expect(container.requests).toEqual([])
    expect([...store.renders.keys()]).toEqual([await craftKey()])
  })

  it('stays classic when the setting is classic, and never asks the studio box (rollback)', async () => {
    const { deps, studio, container, store } = setup({ craft: classicSetting })
    expect(await processRenderJob(deps, first, 1)).toEqual({ action: 'ack' })
    expect(studio!.calls).toEqual([])
    expect(container.requests[0]).toMatchObject({ method: 'POST', path: '/render' })
    expect([...store.renders.keys()]).toEqual([await classicKey()])
    expect(store.ensured[0]!.pipeline).toBeUndefined()
  })

  it('classic by rollback needs no studio configuration at all', async () => {
    const { deps, container } = setup({ studio: null, craft: classicSetting })
    expect(await processRenderJob(deps, first, 1)).toEqual({ action: 'ack' })
    expect(container.requests[0]).toMatchObject({ path: '/render' })
  })

  it('an admin picking classic gets classic, even with the setting on craft', async () => {
    const { deps, studio, container, store } = setup()
    await processRenderJob(deps, { itemId: ITEM_ID, pipeline: 'classic', priority: true }, 1)
    expect(studio!.calls).toEqual([])
    expect(container.requests[0]).toMatchObject({ path: '/render' })
    expect([...store.renders.keys()]).toEqual([await classicKey()])
  })

  it('an old classic reel stays classic: its re-render never goes to craft', async () => {
    const store = new FakeStore()
    store.latest = { pipeline: null }
    const { deps, studio, container } = setup({ store })
    await processRenderJob(deps, first, 1)
    expect(studio!.calls).toEqual([])
    expect(container.requests[0]).toMatchObject({ path: '/render' })
    expect(store.calls).toContain('latest_render')
  })

  it('a craft reel stays craft even when the setting went back to classic', async () => {
    const store = new FakeStore()
    store.latest = { pipeline: 'studio-craft' }
    const { deps, studio } = setup({ store, craft: classicSetting })
    await processRenderJob(deps, first, 1)
    expect(studio!.calls).toEqual(['submit'])
  })

  it('treats unpinned messages as classic when no studio deps are wired', async () => {
    const { deps, container } = setup()
    deps.craft = undefined
    await processRenderJob(deps, first, 1)
    expect(container.requests[0]).toMatchObject({ path: '/render' })
  })

  it('drops a message that names a version that does not exist', async () => {
    const { deps, studio } = setup()
    expect(await processRenderJob(deps, { itemId: ITEM_ID, pipeline: 'mystery' }, 1)).toEqual({
      action: 'ack',
    })
    expect(studio!.calls).toEqual([])
  })

  it('a waiting unpinned job follows the rollback switch when it is flipped to classic', async () => {
    const store = new FakeStore()
    store.studioSpent = 1.8
    const ctx = setup({ store })
    const waiting = await processRenderJob(ctx.deps, first, 1)
    ctx.deps.craft = craftDeps(ctx.studio, classicSetting)
    expect(await processRenderJob(ctx.deps, asMessage(waiting), 1)).toEqual({ action: 'ack' })
    expect(ctx.container.requests[0]).toMatchObject({ path: '/render' })
  })
})

describe('studio-craft logging', () => {
  it('logs ids, profile and version, never prompt text', async () => {
    const { log, lines } = recordingLog()
    const store = new FakeStore()
    const started = new Date('2026-12-05T10:00:00Z')
    const studio = new FakeStudio()
    studio.state_ = doneState()
    await seedRunning(store, started)
    const { deps } = setup({ studio, store, log, now: started.getTime() + 1000 })
    await processRenderJob(deps, checkIn(2), 1)
    const text = lines.join('\n')
    expect(text).toContain('studio-craft')
    expect(text).toContain('renderKey')
    expect(text).not.toContain(PROMPT_SENTINEL)

    const submit = recordingLog()
    const fresh = setup({ log: submit.log })
    await processRenderJob(fresh.deps, first, 1)
    expect(submit.lines.join('\n')).toContain('craft-ds@1')
    expect(submit.lines.join('\n')).not.toContain(PROMPT_SENTINEL)
  })

  it('logs the wait for the cap and the exhaustion with ids and reasons only', async () => {
    const { log, lines } = recordingLog()
    const store = new FakeStore()
    store.studioSpent = 1.8
    const { deps } = setup({ store, log })
    await processRenderJob(deps, first, 1)
    expect(lines.join('\n')).toContain('waiting_for_cap')
    expect(lines.join('\n')).not.toContain(PROMPT_SENTINEL)
  })
})

describe('studio-craft spend of an attempt the box never reported', () => {
  const started = new Date('2026-12-05T10:00:00Z')

  async function running(
    over: { studio?: FakeStudio; now?: number; resolved?: SetupOptions['resolved'] } = {},
  ) {
    const studio = over.studio ?? new FakeStudio()
    const store = new FakeStore()
    const key = await seedRunning(store, started)
    const ctx = setup({
      studio,
      store,
      now: started.getTime() + (over.now ?? 120_000),
      ...(over.resolved ? { resolved: over.resolved } : {}),
    })
    return { ...ctx, key }
  }

  const estimate = (key: string) => ({
    category: 'llm',
    units: 0,
    costUsd: 0.8,
    meta: {
      pipeline: 'studio-craft',
      renderKey: key,
      profile: 'craft-ds@1',
      estimated: true,
    },
  })

  it('books the profile budget when the studio time limit passes', async () => {
    const { deps, rec, key } = await running({ now: STUDIO_TIME_LIMIT_MS + 1000 })
    await processRenderJob(deps, checkIn(60), 1)
    expect(rec.spends).toHaveLength(1)
    expect(rec.spends[0]).toMatchObject(estimate(key))
    expect(rec.spends[0]!.meta!.reason).toBe('timeout')
  })

  it('books it when the box stays unreachable past the limit after the job was submitted', async () => {
    const studio = new FakeStudio()
    studio.stateError = new RenderJobError('container_unreachable', 'down')
    const { deps, rec, store, key } = await running({ studio, now: STUDIO_TIME_LIMIT_MS + 1000 })
    expect(await processRenderJob(deps, checkIn(60), 1)).toEqual(nextAttempt(2))
    expect(firstRetry(store)).toBe('timeout')
    expect(rec.spends).toHaveLength(1)
    expect(rec.spends[0]).toMatchObject(estimate(key))
  })

  it('books it when the box lost the job or failed it without a report', async () => {
    for (const state of [absentState(), failedState()]) {
      const studio = new FakeStudio()
      studio.state_ = state
      const { deps, rec } = await running({ studio })
      await processRenderJob(deps, checkIn(4), 1)
      expect(rec.spends).toHaveLength(1)
      expect(rec.spends[0]!.meta!.estimated).toBe(true)
    }
  })

  it('counts against the daily cap the next job is judged by', async () => {
    const { deps, rec } = await running({ now: STUDIO_TIME_LIMIT_MS + 1000 })
    await processRenderJob(deps, checkIn(60), 1)
    expect(rec.spends.reduce((total, row) => total + row.costUsd, 0)).toBeCloseTo(0.8)
  })

  it('books nothing when the box did report: its own rows stand', async () => {
    const studio = new FakeStudio()
    studio.state_ = gatedState()
    const { deps, rec } = await running({ studio })
    await processRenderJob(deps, checkIn(4), 1)
    expect(rec.spends).toHaveLength(3)
    expect(rec.spends.some((row) => row.meta!.estimated)).toBe(false)
  })

  it('books nothing when the job never reached the box', async () => {
    const busy = new FakeStudio()
    busy.submitError = new RenderJobError('busy', 'busy')
    const refused = new FakeStudio()
    refused.submitError = new RenderJobError('bad_container_response', 'rejected')
    for (const [studio, message] of [
      [busy, deferred(BUSY_MAX_DEFERRALS)],
      [refused, first],
    ] as const) {
      const { deps, rec } = setup({ studio })
      await processRenderJob(deps, message, 1)
      expect(rec.spends).toEqual([])
    }
  })

  it('still starts the next attempt when the profile can no longer be read to price this one', async () => {
    const { deps, rec, store } = await running({
      now: STUDIO_TIME_LIMIT_MS + 1000,
      resolved: missingModel(),
    })
    expect(await processRenderJob(deps, checkIn(60), 1)).toEqual(nextAttempt(2))
    expect(firstRetry(store)).toBe('timeout')
    expect(rec.spends).toEqual([])
  })
})

describe('studio-craft run trace', () => {
  const TRACE_TEXT = JSON.stringify({
    v: 1,
    calls: [{ user: PROMPT_SENTINEL, reply: 'script text' }],
  })

  async function traced(
    tweak: (studio: FakeStudio) => void = () => {},
    over: { traces?: FakeMedia | null; log?: ConsumerDeps['log'] } = {},
  ) {
    const studio = new FakeStudio()
    studio.state_ = doneState()
    studio.traceText = TRACE_TEXT
    tweak(studio)
    const store = new FakeStore()
    const started = new Date('2026-12-05T10:00:00Z')
    const key = await seedRunning(store, started)
    const traces = over.traces === null ? undefined : (over.traces ?? new FakeMedia())
    const ctx = setup({
      studio,
      store,
      ...(traces ? { traces } : {}),
      ...(over.log ? { log: over.log } : {}),
      now: started.getTime() + 8 * 60_000,
    })
    return { ...ctx, studio, traces, key }
  }

  it('copies the trace into the traces bucket and records only its key on the render', async () => {
    const { deps, studio, store, media, traces, key } = await traced()
    expect(await processRenderJob(deps, checkIn(10), 1)).toEqual({ action: 'ack' })
    const traceKey = traceKeyFor(ITEM_ID, key)
    expect(traces!.puts.map((p) => [p.key, p.contentType, p.bytes])).toEqual([
      [traceKey, 'application/json', new TextEncoder().encode(TRACE_TEXT).byteLength],
    ])
    expect(media.puts.map((p) => p.key)).not.toContain(traceKey)
    expect(media.puts.some((p) => p.key.startsWith('traces/'))).toBe(false)
    expect(studio.calls).toEqual(['state', 'download:video', 'download:poster', 'trace', 'remove'])
    const meta = store.renders.get(key)!.done!.pipelineMeta!
    expect(meta.traceKey).toBe(traceKey)
    const stored = JSON.stringify(meta)
    expect(stored).not.toContain(PROMPT_SENTINEL)
    expect(stored).not.toContain('script text')
  })

  it('still ships the reel when the traces bucket refuses the upload', async () => {
    const traces = new FakeMedia()
    traces.failPuts = true
    const { deps, store, key, rec } = await traced(() => {}, { traces })
    expect(await processRenderJob(deps, checkIn(10), 1)).toEqual({ action: 'ack' })
    const done = store.renders.get(key)!.done!
    expect(done.pipelineMeta).not.toHaveProperty('traceKey')
    expect(rec.transitions.map((t) => t.to)).toEqual(['voiced', 'rendered'])
  })

  it('still ships the reel when the box cannot serve the trace', async () => {
    const { deps, store, key, traces } = await traced((studio) => {
      studio.traceError = new RenderJobError('container_unreachable', 'down')
    })
    expect(await processRenderJob(deps, checkIn(10), 1)).toEqual({ action: 'ack' })
    expect(store.renders.get(key)!.done!.pipelineMeta).not.toHaveProperty('traceKey')
    expect(traces!.puts).toEqual([])
  })

  it('keeps no pointer when the box has no trace (an older box)', async () => {
    const { deps, store, key, traces } = await traced((studio) => {
      studio.traceText = null
    })
    expect(await processRenderJob(deps, checkIn(10), 1)).toEqual({ action: 'ack' })
    expect(store.renders.get(key)!.done!.pipelineMeta).not.toHaveProperty('traceKey')
    expect(traces!.puts).toEqual([])
  })

  it('does not even ask the box when no traces bucket is bound', async () => {
    const { deps, studio, store, key } = await traced(() => {}, { traces: null })
    expect(await processRenderJob(deps, checkIn(10), 1)).toEqual({ action: 'ack' })
    expect(studio.calls).not.toContain('trace')
    expect(store.renders.get(key)!.done!.pipelineMeta).not.toHaveProperty('traceKey')
  })

  it('refuses a file that is not a trace, and one over the size limit', async () => {
    const notTrace = await traced((studio) => {
      studio.traceText = '<html>not json</html>'
    })
    await processRenderJob(notTrace.deps, checkIn(10), 1)
    expect(notTrace.traces!.puts).toEqual([])

    const big = await traced((studio) => {
      studio.traceLengthHeader = 50 * MB
    })
    await processRenderJob(big.deps, checkIn(10), 1)
    expect(big.traces!.puts).toEqual([])
    expect(big.store.renders.get(big.key)!.done!.pipelineMeta).not.toHaveProperty('traceKey')
  })

  it('logs the key and size of the trace, never its text', async () => {
    const { log, lines } = recordingLog()
    const { deps } = await traced(() => {}, { log })
    await processRenderJob(deps, checkIn(10), 1)
    const text = lines.join('\n')
    expect(text).toContain('run trace saved')
    expect(text).not.toContain(PROMPT_SENTINEL)
    expect(text).not.toContain('script text')
  })
})
