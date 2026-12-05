import { StaleTransitionError, renderKey } from '@reelset/core'
import { describe, expect, it } from 'vitest'
import { processRenderJob, type ConsumerDeps, type JobResult } from './consumer'
import {
  BUSY_MAX_DEFERRALS,
  PRIORITY_BUSY_RETRY_DELAY_SECONDS,
  STUDIO_CHECK_IN_DELAY_SECONDS,
  STUDIO_TIME_LIMIT_MS,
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
import type { StudioJob } from './craft'
import { RenderJobError } from './errors'
import { posterKeyFor, videoKeyFor } from './keys'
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
  craft?: Partial<NonNullable<ConsumerDeps['craft']>>
  resolved?: Parameters<typeof craftDeps>[2]
  log?: ConsumerDeps['log']
  now?: number
}

function setup(opts: SetupOptions = {}) {
  const studio = opts.studio === undefined ? new FakeStudio() : opts.studio
  const store = opts.store ?? new FakeStore()
  const container = opts.container ?? new FakeContainer()
  const media = opts.media ?? new FakeMedia()
  const rec = recorders()
  const deps: ConsumerDeps = {
    store,
    box: container,
    media: media as unknown as ConsumerDeps['media'],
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
    log: opts.log ?? silentLog,
    ...(opts.now ? { now: () => opts.now! } : {}),
  }
  return { deps, studio, store, container, media, rec }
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

const toClassic = (extra: object = {}): JobResult => ({
  action: 'defer',
  delaySeconds: 0,
  message: { itemId: ITEM_ID, pipeline: 'classic', ...extra },
})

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

  it('keeps the priority flag through check-ins', async () => {
    const store = new FakeStore()
    const started = new Date('2026-12-05T10:00:00Z')
    await seedRunning(store, started)
    const { deps } = setup({ store, now: started.getTime() + 1000 })
    const result = await processRenderJob(deps, checkIn(1, { priority: true }), 1)
    expect(result).toMatchObject({
      action: 'defer',
      message: {
        itemId: ITEM_ID,
        deferrals: 2,
        pipeline: 'studio-craft',
        accepted: true,
        priority: true,
      },
    })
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

  it('falls back when the report is over 64 MB (too_large) and never downloads it', async () => {
    const { deps, studio, store, key } = await doneSetup({
      video: { bytes: 65 * MB, durationSec: 97.3, width: 1080, height: 1920, crf: 24 },
    })
    expect(await processRenderJob(deps, checkIn(10), 1)).toEqual(toClassic())
    expect(studio!.calls).toEqual(['state', 'remove'])
    expect(store.fallbacks[0]).toMatchObject({ key, error: 'studio_too_large' })
  })

  it('falls back when the stream outgrows the cap although the report said less', async () => {
    const studio = new FakeStudio()
    studio.videoBytes = 70 * MB
    studio.videoLengthHeader = null
    const { deps, media, store } = await doneSetup(
      { video: { bytes: 64 * MB, durationSec: 97.3, width: 1080, height: 1920, crf: 24 } },
      studio,
    )
    expect(await processRenderJob(deps, checkIn(10), 1)).toEqual(toClassic())
    expect(media.puts).toEqual([])
    expect(store.fallbacks[0]!.error).toBe('studio_too_large')
  })

  it('falls back when the download length disagrees with the report', async () => {
    const studio = new FakeStudio()
    studio.videoBytes = 999
    studio.videoLengthHeader = 999
    const { deps, media, store } = await doneSetup({}, studio)
    expect(await processRenderJob(deps, checkIn(10), 1)).toEqual(toClassic())
    expect(media.puts).toEqual([])
    expect(store.fallbacks[0]!.error).toBe('studio_bad_report')
  })

  it('falls back when a done job has no video in its report', async () => {
    const { deps, store } = await doneSetup({ video: undefined })
    expect(await processRenderJob(deps, checkIn(10), 1)).toEqual(toClassic())
    expect(store.fallbacks[0]!.error).toBe('studio_bad_report')
  })

  it('retries, keeping the render in rendering, when the download fails in transit', async () => {
    const studio = new FakeStudio()
    studio.failVideoDownload = new RenderJobError('container_unreachable', 'reset')
    const { deps, store, key } = await doneSetup({}, studio)
    expect(await processRenderJob(deps, checkIn(10), 1)).toEqual({
      action: 'retry',
      delaySeconds: 30,
    })
    expect(store.renders.get(key)!.status).toBe('rendering')
    expect(store.calls).not.toContain('retry_pending')
    expect(studio.calls).not.toContain('remove')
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

describe('studio-craft falls back to classic once', () => {
  async function stateCase(state: Parameters<typeof Object.assign>[1], now = 60_000) {
    const studio = new FakeStudio()
    studio.state_ = state as never
    const store = new FakeStore()
    const started = new Date('2026-12-05T10:00:00Z')
    const key = await seedRunning(store, started)
    const ctx = setup({ studio, store, now: started.getTime() + now })
    return { ...ctx, key }
  }

  it('on gated, with the gate reasons and the spend of the attempt', async () => {
    const { deps, studio, store, key, rec } = await stateCase({
      state: 'gated',
      reasons: ['claims-match-facts: line 3', 'citation check failed'],
      report: makeReport({ gateReasons: ['claims-match-facts'] }),
    })
    expect(await processRenderJob(deps, checkIn(4), 1)).toEqual(toClassic())
    expect(studio!.calls).toEqual(['state', 'remove'])
    expect(store.fallbacks).toHaveLength(1)
    expect(store.fallbacks[0]).toMatchObject({ key, error: 'studio_gated' })
    expect(store.fallbacks[0]!.meta).toMatchObject({
      pipeline: 'studio-craft',
      fallback: {
        reason: 'gated',
        reasons: ['claims-match-facts: line 3', 'citation check failed'],
      },
      gateReasons: ['claims-match-facts'],
      profile: 'craft-ds@1',
    })
    expect(rec.spends).toHaveLength(3)
    expect(rec.transitions).toEqual([])
  })

  it('on failed', async () => {
    const { deps, store } = await stateCase({ state: 'failed', reasons: ['budget'] })
    expect(await processRenderJob(deps, checkIn(4), 1)).toEqual(toClassic())
    expect(store.fallbacks[0]).toMatchObject({ error: 'studio_failed' })
    expect(store.fallbacks[0]!.meta).toMatchObject({
      fallback: { reason: 'failed', reasons: ['budget'] },
    })
  })

  it('on absent after submit (the box lost the job)', async () => {
    const { deps, store } = await stateCase({ state: 'absent' })
    expect(await processRenderJob(deps, checkIn(4), 1)).toEqual(toClassic())
    expect(store.fallbacks[0]).toMatchObject({ error: 'studio_absent' })
  })

  it('past the 40 minute studio limit, without asking the box', async () => {
    const { deps, studio, store } = await stateCase(
      { state: 'running' },
      STUDIO_TIME_LIMIT_MS + 1000,
    )
    expect(await processRenderJob(deps, checkIn(60), 1)).toEqual(toClassic())
    expect(studio!.calls).toEqual(['remove'])
    expect(store.fallbacks[0]).toMatchObject({ error: 'studio_timeout' })
  })

  it('and keeps the queue-jump flag on the classic job', async () => {
    const { deps } = await stateCase({ state: 'failed' })
    expect(await processRenderJob(deps, checkIn(4, { priority: true }), 1)).toEqual(
      toClassic({ priority: true }),
    )
  })

  it('and a redelivery after the fallback only re-queues the classic job', async () => {
    const studio = new FakeStudio()
    const store = new FakeStore()
    const key = await craftKey()
    store.renders.set(key, {
      id: 'r1',
      status: 'failed',
      videoKey: null,
      posterKey: null,
      startedAt: null,
      error: 'studio_gated',
    })
    const { deps, rec } = setup({ studio, store })
    expect(await processRenderJob(deps, checkIn(4), 2)).toEqual(toClassic())
    expect(studio.calls).toEqual([])
    expect(store.fallbacks).toEqual([])
    expect(rec.spends).toEqual([])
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

    it('a check-in goes classic once: no submit, no new attempt, the box job removed', async () => {
      const { deps, studio, store, key, rec } = await reaped()
      expect(await processRenderJob(deps, checkIn(60), 1)).toEqual(toClassic())
      expect(studio!.calls).toEqual(['remove'])
      expect(store.calls).not.toContain('rendering')
      expect(store.fallbacks).toHaveLength(1)
      expect(store.fallbacks[0]).toMatchObject({ key, error: 'studio_timeout' })
      expect(rec.transitions).toEqual([])
    })

    it('a plain re-enqueue does not take craft again either', async () => {
      const { deps, studio, store } = await reaped()
      expect(
        await processRenderJob(deps, { itemId: ITEM_ID, pipeline: 'studio-craft' }, 1),
      ).toEqual(toClassic())
      expect(studio!.calls).toEqual(['remove'])
      expect(store.calls).not.toContain('rendering')
    })

    it('a redelivery after that only re-queues the classic job', async () => {
      const { deps, studio, store } = await reaped()
      await processRenderJob(deps, checkIn(60), 1)
      studio!.calls.length = 0
      expect(await processRenderJob(deps, checkIn(61), 2)).toEqual(toClassic())
      expect(studio!.calls).toEqual([])
      expect(store.fallbacks).toHaveLength(1)
    })

    it('keeps the queue-jump flag on the classic job', async () => {
      const { deps } = await reaped()
      expect(await processRenderJob(deps, checkIn(60, { priority: true }), 1)).toEqual(
        toClassic({ priority: true }),
      )
    })
  })

  it('and the classic job then renders with the unchanged classic request', async () => {
    const container = new FakeContainer()
    const { deps, studio, store } = setup({ container })
    const result = await processRenderJob(deps, { itemId: ITEM_ID, pipeline: 'classic' }, 1)
    expect(result).toEqual({ action: 'ack' })
    expect(studio!.calls).toEqual([])
    expect(container.requests[0]).toMatchObject({ method: 'POST', path: '/render' })
    expect([...store.renders.keys()]).toEqual([await classicKey()])
    expect(store.ensured[0]!.pipeline).toBeUndefined()
  })
})

describe('studio-craft waiting for the box', () => {
  it('defers a busy box without losing the version, and releases the render for the next try', async () => {
    const studio = new FakeStudio()
    studio.submitError = new RenderJobError('busy', 'busy')
    const { deps, store, key } = await (async () => {
      const ctx = setup({ studio })
      return { ...ctx, key: await craftKey() }
    })()
    const result = await processRenderJob(deps, first, 1)
    expect(result).toEqual({
      action: 'defer',
      delaySeconds: STUDIO_CHECK_IN_DELAY_SECONDS,
      message: { itemId: ITEM_ID, deferrals: 1, pipeline: 'studio-craft' },
    })
    expect(store.renders.get(key)!.status).toBe('queued')
    expect(store.fallbacks).toEqual([])
  })

  it('defers an unreachable box the same way, with the priority delay for a priority job', async () => {
    const studio = new FakeStudio()
    studio.submitError = new RenderJobError('container_unreachable', 'down')
    const { deps } = setup({ studio })
    expect(await processRenderJob(deps, { ...first, priority: true }, 1)).toEqual({
      action: 'defer',
      delaySeconds: PRIORITY_BUSY_RETRY_DELAY_SECONDS,
      message: { itemId: ITEM_ID, deferrals: 1, pipeline: 'studio-craft', priority: true },
    })
  })

  it('defers an unreachable box during a check-in and keeps the render running', async () => {
    const studio = new FakeStudio()
    studio.stateError = new RenderJobError('container_unreachable', 'down')
    const store = new FakeStore()
    const started = new Date('2026-12-05T10:00:00Z')
    const key = await seedRunning(store, started)
    const { deps } = setup({ studio, store, now: started.getTime() + 120_000 })
    const result = await processRenderJob(deps, checkIn(2), 1)
    expect(result).toMatchObject({ action: 'defer', message: { deferrals: 3 } })
    expect(store.renders.get(key)!.status).toBe('rendering')
  })

  it.each([
    ['busy', 'busy_timeout'],
    ['container_unreachable', 'unreachable_timeout'],
  ] as const)(
    'gives up on a %s box after the deferral cap and goes classic',
    async (code, reason) => {
      const studio = new FakeStudio()
      studio.submitError = new RenderJobError(code, 'x')
      const { deps, store } = setup({ studio })
      const result = await processRenderJob(deps, deferred(BUSY_MAX_DEFERRALS), 1)
      expect(result).toEqual(toClassic())
      expect(store.fallbacks[0]).toMatchObject({ error: `studio_${reason}` })
    },
  )

  it('submits on the delivery after a busy answer when the cap still has room, resolving the profile then', async () => {
    const store = new FakeStore()
    store.studioSpent = 1.2
    const { deps, studio } = setup({ store })
    const result = await processRenderJob(deps, deferred(2), 1)
    expect(studio!.calls).toEqual(['submit'])
    expect(result).toMatchObject({
      action: 'defer',
      message: { deferrals: 3, pipeline: 'studio-craft', accepted: true },
    })
  })

  it('judges the cap again at submit for a job a busy box deferred, and goes classic over it', async () => {
    const store = new FakeStore()
    store.studioSpent = 1.9
    const { deps, studio } = setup({ store })
    expect(await processRenderJob(deps, deferred(2), 1)).toEqual(toClassic())
    expect(studio!.calls).toEqual([])
    expect(store.fallbacks[0]).toMatchObject({ error: 'studio_spend_cap' })
  })

  it('does not judge the cap for a check-in on a job the box already took', async () => {
    const store = new FakeStore()
    store.studioSpent = 1.99
    const started = new Date('2026-12-05T10:00:00Z')
    await seedRunning(store, started)
    const { deps, studio } = setup({ store, now: started.getTime() + 120_000 })
    const result = await processRenderJob(deps, checkIn(2), 1)
    expect(result).toMatchObject({ action: 'defer', message: { deferrals: 3 } })
    expect(studio!.calls).toEqual(['state'])
    expect(store.fallbacks).toEqual([])
  })

  it('goes classic when the profile stopped resolving between a busy answer and the submit', async () => {
    const { deps, studio, store } = setup({ resolved: missingModel() })
    expect(await processRenderJob(deps, deferred(2), 1)).toEqual(toClassic())
    expect(studio!.calls).toEqual([])
    expect(store.fallbacks[0]).toMatchObject({ error: 'studio_profile_unresolved' })
  })

  it('falls back at once when the box refuses the payload', async () => {
    const studio = new FakeStudio()
    studio.submitError = new RenderJobError('bad_container_response', 'rejected')
    const { deps, store } = setup({ studio })
    expect(await processRenderJob(deps, first, 1)).toEqual(toClassic())
    expect(store.fallbacks[0]).toMatchObject({ error: 'studio_failed' })
  })
})

class SimBox extends FakeStudio {
  jobs = new Map<string, 'running' | 'done'>()
  constructor(public otherJobRunning: boolean) {
    super()
  }
  async submit(job: StudioJob) {
    this.calls.push('submit')
    if (this.jobs.has(job.jobId)) return { state: 'running' as const }
    if (this.otherJobRunning) throw new RenderJobError('busy', 'busy')
    this.jobs.set(job.jobId, 'running')
    this.submitted.push(job)
    return { state: 'running' as const }
  }
  async state(jobId = '') {
    this.calls.push('state')
    const known = this.jobs.get(jobId)
    if (!known) return { state: 'absent' as const }
    if (known === 'running') return { state: 'running' as const }
    return doneState()
  }
}

describe('studio-craft canary: a busy box is not an accepted job', () => {
  it('429 twice, then accepted, then done: never asks the box about a job it did not take', async () => {
    const box = new SimBox(true)
    const { deps, store, container } = setup({ studio: box })
    const key = await craftKey()

    const one = await processRenderJob(deps, first, 1)
    expect(one).toEqual({
      action: 'defer',
      delaySeconds: STUDIO_CHECK_IN_DELAY_SECONDS,
      message: { itemId: ITEM_ID, deferrals: 1, pipeline: 'studio-craft' },
    })
    expect(store.renders.get(key)!.status).toBe('queued')

    const two = await processRenderJob(deps, (one as { message: object }).message, 1)
    expect(two).toMatchObject({ action: 'defer', message: { deferrals: 2 } })
    expect((two as { message: object }).message).not.toHaveProperty('accepted')
    expect(box.calls).toEqual(['submit', 'submit'])

    box.otherJobRunning = false
    const three = await processRenderJob(deps, (two as { message: object }).message, 1)
    expect(three).toEqual({
      action: 'defer',
      delaySeconds: STUDIO_CHECK_IN_DELAY_SECONDS,
      message: { itemId: ITEM_ID, deferrals: 3, pipeline: 'studio-craft', accepted: true },
    })
    expect(box.calls).toEqual(['submit', 'submit', 'submit'])
    expect(store.renders.get(key)!.status).toBe('rendering')

    const four = await processRenderJob(deps, (three as { message: object }).message, 1)
    expect(four).toMatchObject({ action: 'defer', message: { deferrals: 4, accepted: true } })
    expect(box.calls.slice(3)).toEqual(['state'])

    box.jobs.set(box.submitted[0]!.jobId, 'done')
    expect(await processRenderJob(deps, (four as { message: object }).message, 1)).toEqual({
      action: 'ack',
    })
    expect(store.renders.get(key)!.status).toBe('done')
    expect(store.fallbacks).toEqual([])
    expect(container.requests).toEqual([])
  })

  it('429 then a delivery: submits again with the gates, and absent never becomes a fallback', async () => {
    const box = new SimBox(true)
    const { deps, store } = setup({ studio: box })
    const one = await processRenderJob(deps, first, 1)
    const again = await processRenderJob(deps, (one as { message: object }).message, 1)
    expect(again).toMatchObject({ action: 'defer', message: { deferrals: 2 } })
    expect(box.calls).not.toContain('state')
    expect(store.fallbacks).toEqual([])
    expect(store.calls.filter((c) => c === 'studio_spent').length).toBeGreaterThanOrEqual(2)
  })

  it('a row left rendering by a crash before the box answered is submitted again, not checked', async () => {
    const box = new SimBox(false)
    const store = new FakeStore()
    await seedRunning(store, new Date('2026-12-05T10:00:00Z'))
    const { deps } = setup({ studio: box, store, now: Date.parse('2026-12-05T10:01:00Z') })
    const result = await processRenderJob(deps, deferred(3), 1)
    expect(box.calls).toEqual(['submit'])
    expect(result).toMatchObject({ action: 'defer', message: { deferrals: 4, accepted: true } })
    expect(store.fallbacks).toEqual([])
  })

  it('an unreachable box before acceptance defers without the accepted mark and submits again', async () => {
    const studio = new FakeStudio()
    studio.submitError = new RenderJobError('container_unreachable', 'down')
    const { deps, store } = setup({ studio })
    const one = await processRenderJob(deps, first, 1)
    expect((one as { message: object }).message).not.toHaveProperty('accepted')
    studio.submitError = null
    const two = await processRenderJob(deps, (one as { message: object }).message, 1)
    expect(studio.calls).toEqual(['submit', 'submit'])
    expect(two).toMatchObject({ message: { deferrals: 2, accepted: true } })
    expect(store.fallbacks).toEqual([])
  })

  it('still goes classic with reason busy_timeout after the deferral cap, never absent', async () => {
    const box = new SimBox(true)
    const { deps, store } = setup({ studio: box })
    expect(await processRenderJob(deps, deferred(BUSY_MAX_DEFERRALS), 1)).toEqual(toClassic())
    expect(store.fallbacks).toHaveLength(1)
    expect(store.fallbacks[0]).toMatchObject({ error: 'studio_busy_timeout' })
    expect(box.calls).toEqual(['submit'])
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

  it('a job the box accepted that it later forgets still falls back as absent', async () => {
    const box = new SimBox(false)
    const { deps, store } = setup({ studio: box })
    const accepted = await processRenderJob(deps, first, 1)
    box.jobs.clear()
    expect(await processRenderJob(deps, (accepted as { message: object }).message, 1)).toEqual(
      toClassic(),
    )
    expect(store.fallbacks[0]).toMatchObject({ error: 'studio_absent' })
  })
})

describe('which version renders', () => {
  it('goes classic when the daily cap would be exceeded: $1.80 spent plus a $0.80 budget', async () => {
    const store = new FakeStore()
    store.studioSpent = 1.8
    const { deps, studio, container } = setup({ store })
    expect(await processRenderJob(deps, first, 1)).toEqual({ action: 'ack' })
    expect(studio!.calls).toEqual([])
    expect(container.requests[0]).toMatchObject({ path: '/render' })
    expect([...store.renders.keys()]).toEqual([await classicKey()])
    const meta = store.renders.get(await classicKey())?.done
    expect(meta?.pipelineMeta).toEqual({ fellBackFrom: 'studio-craft', reason: 'spend_cap' })
  })

  it('still takes craft when the cap has room', async () => {
    const store = new FakeStore()
    store.studioSpent = 1.2
    const { deps, studio } = setup({ store })
    await processRenderJob(deps, first, 1)
    expect(studio!.calls).toEqual(['submit'])
  })

  it('goes classic when STUDIO_BOX_URL is unset', async () => {
    const { deps, container, store } = setup({ studio: null })
    expect(await processRenderJob(deps, first, 1)).toEqual({ action: 'ack' })
    expect(container.requests[0]).toMatchObject({ path: '/render' })
    expect(store.renders.get(await classicKey())?.done?.pipelineMeta).toEqual({
      fellBackFrom: 'studio-craft',
      reason: 'studio_unconfigured',
    })
  })

  it('goes classic when the profile does not resolve, before any render row exists', async () => {
    const { deps, studio, store, container } = setup({ resolved: missingModel() })
    expect(await processRenderJob(deps, first, 1)).toEqual({ action: 'ack' })
    expect(studio!.calls).toEqual([])
    expect(container.requests).toHaveLength(5)
    expect(store.renders.get(await classicKey())?.done?.pipelineMeta).toEqual({
      fellBackFrom: 'studio-craft',
      reason: 'profile_unresolved:model_missing',
    })
  })

  it('stays classic by default and never asks the studio box', async () => {
    const { deps, studio, container } = setup({
      craft: {
        settings: async () => ({
          reelPipeline: 'classic',
          craftProfileName: 'craft-ds',
          studioDailySpendCapUsd: 2,
        }),
      },
    })
    await processRenderJob(deps, first, 1)
    expect(studio!.calls).toEqual([])
    expect(container.requests[0]).toMatchObject({ path: '/render' })
  })

  it('lets the message beat the setting, and the latest done render beat the setting', async () => {
    const classicByMessage = setup()
    await processRenderJob(classicByMessage.deps, { itemId: ITEM_ID, pipeline: 'classic' }, 1)
    expect(classicByMessage.studio!.calls).toEqual([])

    const store = new FakeStore()
    store.latest = { pipeline: null }
    const classicByHistory = setup({ store })
    await processRenderJob(classicByHistory.deps, first, 1)
    expect(classicByHistory.studio!.calls).toEqual([])
    expect(store.calls).toContain('latest_render')

    const craftStore = new FakeStore()
    craftStore.latest = { pipeline: 'studio-craft' }
    const craftByHistory = setup({
      store: craftStore,
      craft: {
        settings: async () => ({
          reelPipeline: 'classic',
          craftProfileName: 'craft-ds',
          studioDailySpendCapUsd: 2,
        }),
      },
    })
    await processRenderJob(craftByHistory.deps, first, 1)
    expect(craftByHistory.studio!.calls).toEqual(['submit'])
  })

  it('treats craft messages as classic when no studio deps are wired', async () => {
    const { deps, container } = setup()
    deps.craft = undefined
    await processRenderJob(deps, { itemId: ITEM_ID, pipeline: 'studio-craft' }, 1)
    expect(container.requests[0]).toMatchObject({ path: '/render' })
  })

  it('drops a message that names a version that does not exist', async () => {
    const { deps, studio } = setup()
    expect(await processRenderJob(deps, { itemId: ITEM_ID, pipeline: 'mystery' }, 1)).toEqual({
      action: 'ack',
    })
    expect(studio!.calls).toEqual([])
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
})

describe('studio-craft with a prompt the box would refuse', () => {
  const lacking = () => {
    const resolved = makeResolved()
    delete resolved.scriptPrompts['studio.plan.task']
    return resolved
  }

  it('goes classic with the missing name before any craft render row or submit', async () => {
    const { deps, studio, store, container } = setup({ resolved: lacking() })
    expect(await processRenderJob(deps, first, 1)).toEqual({ action: 'ack' })
    expect(studio!.calls).toEqual([])
    expect(container.requests).toHaveLength(5)
    expect(store.renders.get(await classicKey())?.done?.pipelineMeta).toEqual({
      fellBackFrom: 'studio-craft',
      reason: 'prompt_missing:studio.plan.task',
    })
    expect(store.ensured.every((e) => e.pipeline === undefined)).toBe(true)
  })

  it('goes classic at submit time too, for a job a busy box deferred', async () => {
    const { deps, studio, store, rec } = setup({ resolved: lacking() })
    store.studioSpent = 0
    const result = await processRenderJob(deps, deferred(2), 1)
    expect(result).toEqual(toClassic())
    expect(studio!.calls).toEqual([])
    expect(store.fallbacks[0]).toMatchObject({ error: 'studio_prompt_missing' })
    expect(store.fallbacks[0]!.meta).toMatchObject({
      fallback: { reason: 'prompt_missing', reasons: ['prompt_missing:studio.plan.task'] },
    })
    expect(rec.spends).toEqual([])
  })

  it('names an author slot the profile does not pin', async () => {
    const resolved = makeResolved()
    delete resolved.prompts.planFeedbackNotJson
    const { deps, store } = setup({ resolved })
    await processRenderJob(deps, first, 1)
    expect(store.renders.get(await classicKey())?.done?.pipelineMeta).toMatchObject({
      reason: 'prompt_missing:planFeedbackNotJson',
    })
  })

  it('turns the box refusing the payload into a fallback that names the rule', async () => {
    const studio = new FakeStudio()
    studio.submitError = new RenderJobError(
      'bad_container_response',
      'submit: invalid_job (scriptPrompts: studio.plan.task is missing)',
    )
    const { deps, store } = setup({ studio })
    expect(await processRenderJob(deps, first, 1)).toEqual(toClassic())
    expect(store.fallbacks[0]).toMatchObject({ error: 'studio_failed' })
    expect(store.fallbacks[0]!.meta).toMatchObject({
      fallback: {
        reason: 'failed',
        reasons: ['submit: invalid_job (scriptPrompts: studio.plan.task is missing)'],
      },
    })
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

  it('books it when the box stays unreachable after the job was submitted', async () => {
    const studio = new FakeStudio()
    studio.stateError = new RenderJobError('container_unreachable', 'down')
    const { deps, rec, store, key } = await running({ studio })
    expect(await processRenderJob(deps, checkIn(BUSY_MAX_DEFERRALS), 1)).toEqual(toClassic())
    expect(store.fallbacks[0]).toMatchObject({ error: 'studio_unreachable_timeout' })
    expect(rec.spends).toHaveLength(1)
    expect(rec.spends[0]).toMatchObject(estimate(key))
  })

  it('books it when the box lost the job or failed it without a report', async () => {
    for (const state of [{ state: 'absent' }, { state: 'failed', reasons: ['budget'] }]) {
      const studio = new FakeStudio()
      studio.state_ = state as never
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
    studio.state_ = { state: 'gated', reasons: ['claims-match-facts'], report: makeReport() }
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

  it('still falls back when the profile can no longer be read to price the attempt', async () => {
    const { deps, rec, store } = await running({
      now: STUDIO_TIME_LIMIT_MS + 1000,
      resolved: missingModel(),
    })
    expect(await processRenderJob(deps, checkIn(60), 1)).toEqual(toClassic())
    expect(store.fallbacks[0]).toMatchObject({ error: 'studio_timeout' })
    expect(rec.spends).toEqual([])
  })
})
