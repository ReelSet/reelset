import { readFileSync } from 'node:fs'
import { StaleTransitionError, renderKey } from '@reelset/core'
import { describe, expect, it } from 'vitest'
import { processRenderJob, type ConsumerDeps } from './consumer'
import {
  BUSY_MAX_DEFERRALS,
  BUSY_RETRY_DELAY_SECONDS,
  PRIORITY_BUSY_RETRY_DELAY_SECONDS,
  PRIORITY_YIELD_DELAY_SECONDS,
  PRIORITY_YIELD_MAX_AGE_MS,
  TEMPLATE_VERSION,
} from './constants'
import {
  FakeContainer,
  FakeMedia,
  FakeStore,
  ITEM_ID,
  makeItem,
  recorders,
  silentLog,
} from './testing'
import { posterKeyFor, thumbKeyFor, videoKeyFor } from './keys'
import type { AiLike } from './tts'

async function keyFor(voice = 'en-US-AriaNeural') {
  return renderKey({
    itemId: ITEM_ID,
    contentHash: 'hash',
    promptVersion: 'p1',
    templateVersion: TEMPLATE_VERSION,
    voice,
  })
}

function setup(opts: { store?: FakeStore; container?: FakeContainer; media?: FakeMedia } = {}) {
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
    voice: 'en-US-AriaNeural',
    log: silentLog,
  }
  return { deps, store, container, media, rec }
}

const body = { itemId: ITEM_ID, attempt: 0 }
const path = (c: FakeContainer) =>
  c.requests.map((r) => `${r.method} ${r.path.replace(/r[0-9a-f]{40}/, 'JOB')}`)

describe('processRenderJob', () => {
  it('renders a fresh embedded item end to end', async () => {
    const { deps, store, container, media, rec } = setup()
    const key = await keyFor()

    const result = await processRenderJob(deps, body, 1)

    expect(result).toEqual({ action: 'ack' })
    expect(path(container)).toEqual([
      'POST /render',
      'GET /render/JOB/video',
      'GET /render/JOB/poster',
      'GET /render/JOB/thumb',
      'DELETE /render/JOB',
    ])
    const renderCall = container.requests[0]!.body as Record<string, unknown>
    expect(renderCall).toMatchObject({
      title: 'Some repo',
      sourceLabel: 'GitHub',
      voice: 'en-US-AriaNeural',
      imageUrls: ['https://i.ytimg.com/vi/x/hq.jpg'],
      source: 'github',
      canonicalUrl: 'https://github.com/acme/widget',
      sourceImageUrls: ['https://opengraph.githubassets.com/1/acme/widget'],
    })
    expect(media.puts.map((p) => [p.key, p.contentType])).toEqual([
      [videoKeyFor(ITEM_ID, key), 'video/mp4'],
      [posterKeyFor(ITEM_ID, key), 'image/jpeg'],
      [thumbKeyFor(ITEM_ID, key), 'image/webp'],
    ])
    expect(store.calls).toEqual(['rendering', 'done'])
    expect(store.renders.get(key)?.done).toMatchObject({
      bytes: 1000,
      videoDurationMs: 30_000,
      renderMs: 20_000,
    })
    expect(rec.transitions.map((t) => `${t.from}->${t.to}`)).toEqual([
      'embedded->voiced',
      'voiced->rendered',
    ])
    expect(rec.transitions[0]?.meta).toEqual({ ttsChars: 400, ttsDurationMs: 29_000 })
    expect(rec.spends.map((s) => s.category)).toEqual(['tts', 'render'])
    expect(rec.spends[0]).toMatchObject({ units: 400, costUsd: 0 })
    expect(rec.spends[1]).toMatchObject({ costUsd: 0 })
    expect(rec.spends[1]?.units).toBeGreaterThan(0)
  })

  it('caches uploads for a week and saves the thumb key', async () => {
    const { deps, store, media } = setup()
    const key = await keyFor()

    await processRenderJob(deps, body, 1)

    const cache = 'public, max-age=604800'
    expect(media.puts.map((p) => p.cacheControl)).toEqual([cache, cache, cache])
    expect(store.renders.get(key)?.done).toMatchObject({ thumbKey: thumbKeyFor(ITEM_ID, key) })
  })

  it('finishes the render without a thumb when the box image is too old to make one', async () => {
    const { deps, store, media } = setup({ container: new FakeContainer({ thumb: 'missing' }) })
    const key = await keyFor()

    expect(await processRenderJob(deps, body, 1)).toEqual({ action: 'ack' })

    expect(media.puts.map((p) => p.key)).toEqual([
      videoKeyFor(ITEM_ID, key),
      posterKeyFor(ITEM_ID, key),
    ])
    expect(store.calls).toEqual(['rendering', 'done'])
    expect(store.renders.get(key)).toMatchObject({ status: 'done', thumbKey: null })
  })

  it('forwards facts, headline and shots to the container', async () => {
    const script = {
      ...(makeItem().script as object),
      headline: 'Stars are exploding',
      beats: [
        {
          text: 'Beat one.',
          visual: { type: 'title', title: 'One' },
          shots: [{ at: 'beat', show: 'StatSlam', props: { value: '1,200', label: 'stars' } }],
        },
        { text: 'Beat two.', visual: { type: 'title', title: 'Two' } },
      ],
    }
    const facts = { repo: { owner: 'acme', name: 'widget', stars: 1200, forks: 40 } }
    const store = new FakeStore(makeItem({ script, facts }))
    const { deps, container } = setup({ store })

    await processRenderJob(deps, body, 1)

    const sent = container.requests[0]!.body as {
      script: { headline: string; beats: { shots?: { show: string }[] }[] }
      facts: unknown
    }
    expect(sent.facts).toEqual(facts)
    expect(sent.script.headline).toBe('Stars are exploding')
    expect(sent.script.beats[0]!.shots?.[0]?.show).toBe('StatSlam')
  })

  it('does not call the container for a duplicate delivery of an already done render', async () => {
    const store = new FakeStore()
    const key = await keyFor()
    store.renders.set(key, {
      id: 'r1',
      status: 'done',
      videoKey: videoKeyFor(ITEM_ID, key),
      posterKey: posterKeyFor(ITEM_ID, key),
    })
    const { deps, container, media, rec } = setup({ store })

    const result = await processRenderJob(deps, body, 1)

    expect(result).toEqual({ action: 'ack' })
    expect(container.requests).toEqual([])
    expect(media.puts).toEqual([])
    expect(store.calls).toEqual([])
    expect(rec.transitions.map((t) => `${t.from}->${t.to}`)).toEqual([
      'embedded->voiced',
      'voiced->rendered',
    ])
    expect(rec.spends).toEqual([])
  })

  it('re-renders an already rendered item for a new template without touching its status', async () => {
    const { deps, store, media, rec } = setup({
      store: new FakeStore(makeItem({ status: 'rendered' })),
    })
    expect(await processRenderJob(deps, body, 1)).toEqual({ action: 'ack' })
    expect(media.puts).toHaveLength(3)
    expect(store.calls).toEqual(['rendering', 'done'])
    expect(rec.transitions).toEqual([])
  })

  it('keeps the item rendered when a re-render fails terminally', async () => {
    const { deps, store, rec } = setup({
      store: new FakeStore(makeItem({ status: 'rendered' })),
      container: new FakeContainer({ renderStatus: 400, renderBody: { error: 'invalid_input' } }),
    })
    expect(await processRenderJob(deps, body, 1)).toEqual({ action: 'ack' })
    expect(store.calls).toContain('failed:invalid_input')
    expect(rec.transitions).toEqual([])
  })

  it('acks without doing anything when the item is failed or not yet embedded', async () => {
    for (const status of ['failed', 'found'] as const) {
      const { deps, container, rec } = setup({ store: new FakeStore(makeItem({ status })) })
      expect(await processRenderJob(deps, body, 1)).toEqual({ action: 'ack' })
      expect(container.requests).toEqual([])
      expect(rec.transitions).toEqual([])
    }
  })

  it('resumes a voiced item with a done render by only finishing the rendered transition', async () => {
    const store = new FakeStore(makeItem({ status: 'voiced' }))
    const key = await keyFor()
    store.renders.set(key, { id: 'r1', status: 'done', videoKey: 'v', posterKey: 'p' })
    const { deps, container, rec } = setup({ store })

    expect(await processRenderJob(deps, body, 2)).toEqual({ action: 'ack' })
    expect(container.requests).toEqual([])
    expect(rec.transitions.map((t) => `${t.from}->${t.to}`)).toEqual(['voiced->rendered'])
  })

  it('renders a voiced item without a done render and skips the embedded->voiced transition', async () => {
    const { deps, rec } = setup({ store: new FakeStore(makeItem({ status: 'voiced' })) })
    await processRenderJob(deps, body, 1)
    expect(rec.transitions.map((t) => `${t.from}->${t.to}`)).toEqual(['voiced->rendered'])
  })

  it('re-renders when the previous attempt for the same key failed', async () => {
    const store = new FakeStore()
    const key = await keyFor()
    store.renders.set(key, { id: 'r1', status: 'failed', videoKey: null, posterKey: null })
    const { deps, container } = setup({ store })
    await processRenderJob(deps, body, 1)
    expect(container.requests[0]?.path).toBe('/render')
  })

  it('retries with backoff on a transient container failure before the last attempt', async () => {
    const container = new FakeContainer({
      renderStatus: 502,
      renderBody: { error: 'tts_unavailable' },
    })
    const { deps, store, rec } = setup({ container })

    const result = await processRenderJob(deps, body, 2)

    expect(result).toEqual({ action: 'retry', delaySeconds: 60 })
    expect(store.calls).toEqual(['rendering', 'retry_pending'])
    expect(rec.transitions).toEqual([])
  })

  it('marks the render and item failed and dead-letters on the last attempt', async () => {
    const container = new FakeContainer({
      renderStatus: 502,
      renderBody: { error: 'tts_unavailable' },
    })
    const { deps, store, rec } = setup({ container })

    const result = await processRenderJob(deps, body, 4)

    expect(result).toEqual({ action: 'dead_letter' })
    expect(store.calls).toEqual(['rendering', 'failed:tts_unavailable'])
    expect(rec.transitions).toEqual([
      { itemId: ITEM_ID, from: 'embedded', to: 'failed', attempt: 4, error: 'tts_unavailable' },
    ])
  })

  it('fails immediately without retrying on a permanent error code', async () => {
    const container = new FakeContainer({
      renderStatus: 400,
      renderBody: { error: 'invalid_input' },
    })
    const { deps, store, rec } = setup({ container })

    expect(await processRenderJob(deps, body, 1)).toEqual({ action: 'ack' })
    expect(store.calls).toEqual(['rendering', 'failed:invalid_input'])
    expect(rec.transitions[0]).toMatchObject({
      from: 'embedded',
      to: 'failed',
      error: 'invalid_input',
    })
  })

  it('fails the item without a render row when the script is invalid', async () => {
    const { deps, store, rec, container } = setup({
      store: new FakeStore(makeItem({ script: { nope: true } })),
    })
    expect(await processRenderJob(deps, body, 1)).toEqual({ action: 'ack' })
    expect(store.renders.size).toBe(0)
    expect(container.requests).toEqual([])
    expect(rec.transitions[0]).toMatchObject({ to: 'failed', error: 'script_invalid' })
  })

  it('acks on a stale transition', async () => {
    const { deps, rec } = setup()
    deps.transition = async (input) => {
      rec.transitions.push(input)
      throw new StaleTransitionError(ITEM_ID, 'embedded')
    }
    expect(await processRenderJob(deps, body, 1)).toEqual({ action: 'ack' })
    expect(rec.transitions).toHaveLength(1)
  })

  it('defers a busy box with a fresh message so the retry budget is untouched', async () => {
    const busy = new FakeContainer({ renderStatus: 429, renderBody: { error: 'busy' } })
    const { deps, store } = setup({ container: busy })

    const result = await processRenderJob(deps, body, 5)

    expect(result).toEqual({
      action: 'defer',
      delaySeconds: BUSY_RETRY_DELAY_SECONDS,
      message: { itemId: ITEM_ID, deferrals: 1 },
    })
    expect(path(busy)).toEqual(['POST /render'])
    expect(store.calls).toEqual(['rendering', 'retry_pending'])
    expect([...store.renders.values()].map((r) => r.status)).toEqual(['queued'])
  })

  describe('priority', () => {
    it('yields a normal job to a waiting priority item without touching the box or retries', async () => {
      const box = new FakeContainer()
      const { deps, store } = setup({ container: box })
      store.priorityWaiting = true

      const result = await processRenderJob(deps, body, 2)

      expect(result).toEqual({
        action: 'defer',
        delaySeconds: PRIORITY_YIELD_DELAY_SECONDS,
        message: { itemId: ITEM_ID },
      })
      expect(PRIORITY_YIELD_DELAY_SECONDS).toBe(20)
      expect(PRIORITY_YIELD_MAX_AGE_MS).toBe(90 * 60_000)
      const since = store.prioritySince[0]!
      expect(Date.now() - since.getTime()).toBeGreaterThan(89 * 60_000)
      expect(Date.now() - since.getTime()).toBeLessThan(91 * 60_000)
      expect(box.requests).toHaveLength(0)
      expect(store.priorityChecks).toEqual([ITEM_ID])
      expect(store.calls).not.toContain('rendering')
      expect(store.attemptsCounted).toBe(0)
    })

    it('does not count a yield toward the busy deferral cap', async () => {
      const { deps, store } = setup()
      store.priorityWaiting = true
      const result = await processRenderJob(deps, { ...body, deferrals: BUSY_MAX_DEFERRALS }, 1)
      expect(result).toEqual({
        action: 'defer',
        delaySeconds: PRIORITY_YIELD_DELAY_SECONDS,
        message: { itemId: ITEM_ID, deferrals: BUSY_MAX_DEFERRALS },
      })
    })

    it('renders a normal job when no priority item is waiting', async () => {
      const { deps, store } = setup()
      expect(await processRenderJob(deps, body, 1)).toEqual({ action: 'ack' })
      expect(store.calls).toContain('done')
    })

    it('never yields a priority job, and does not even look', async () => {
      const { deps, store } = setup()
      store.priorityWaiting = true
      expect(await processRenderJob(deps, { ...body, priority: true }, 1)).toEqual({
        action: 'ack',
      })
      expect(store.priorityChecks).toHaveLength(0)
      expect(store.calls).toContain('done')
    })

    it('never yields a render the box is already running', async () => {
      const { deps, store } = setup()
      store.priorityWaiting = true
      store.renders.set(await keyFor(), {
        id: 'r-1',
        status: 'rendering',
        videoKey: null,
        posterKey: null,
      })
      expect(await processRenderJob(deps, { ...body, deferrals: 2 }, 1)).toEqual({ action: 'ack' })
      expect(store.priorityChecks).toHaveLength(0)
    })

    it('defers a busy priority job after 10 s and keeps its flag', async () => {
      const busy = new FakeContainer({ renderStatus: 429, renderBody: { error: 'busy' } })
      const { deps } = setup({ container: busy })
      const result = await processRenderJob(deps, { ...body, priority: true }, 1)
      expect(result).toEqual({
        action: 'defer',
        delaySeconds: PRIORITY_BUSY_RETRY_DELAY_SECONDS,
        message: { itemId: ITEM_ID, deferrals: 1, priority: true },
      })
      expect(PRIORITY_BUSY_RETRY_DELAY_SECONDS).toBe(10)
    })
  })

  it('keeps a render the box is still doing as rendering, not queued', async () => {
    const box = new FakeContainer({ renderStatus: 409, renderBody: { error: 'in_progress' } })
    const { deps, store } = setup({ container: box })
    expect(await processRenderJob(deps, body, 1)).toMatchObject({ action: 'defer' })
    expect(store.calls).toEqual(['rendering'])
    expect([...store.renders.values()].map((r) => r.status)).toEqual(['rendering'])
  })

  it('does not count a deferred check-in as a new render attempt', async () => {
    const box = new FakeContainer({ renderStatus: 409, renderBody: { error: 'in_progress' } })
    const { deps, store } = setup({ container: box })
    await processRenderJob(deps, { ...body, deferrals: 3 }, 1)
    expect(store.attemptsCounted).toBe(0)
    await processRenderJob(deps, body, 1)
    expect(store.attemptsCounted).toBe(1)
  })

  it.each([
    ['409 with a busy body', 409, { error: 'busy' }],
    ['409 in_progress (same job already rendering)', 409, { error: 'in_progress' }],
    ['429 without a body', 429, null],
    ['a Cloudflare 524 origin timeout', 524, null],
  ])('treats %s as busy', async (_name, status, renderBody) => {
    const { deps } = setup({ container: new FakeContainer({ renderStatus: status, renderBody }) })
    expect(await processRenderJob(deps, body, 1)).toMatchObject({ action: 'defer' })
  })

  it('records the box that rendered the reel', async () => {
    const container = new FakeContainer({
      renderBody: {
        jobId: 'x',
        bytes: 1000,
        posterBytes: 50,
        durationMs: 30_000,
        ttsDurationMs: 1,
        ttsChars: 1,
        renderMs: 1,
        box: 'oracle-2',
        templateVersion: TEMPLATE_VERSION,
      },
    })
    const { deps, store } = setup({ container })
    await processRenderJob(deps, body, 1)
    const row = [...store.renders.values()][0] as { done?: { box?: string } }
    expect(row.done?.box).toBe('oracle-2')
  })

  it('counts consecutive deferrals carried on the message', async () => {
    const busy = new FakeContainer({ renderStatus: 429, renderBody: { error: 'busy' } })
    const { deps } = setup({ container: busy })
    const result = await processRenderJob(deps, { ...body, deferrals: 7 }, 1)
    expect(result).toMatchObject({ action: 'defer', message: { deferrals: 8 } })
  })

  it('falls back to normal retries once the box stayed busy past the deferral cap', async () => {
    const busy = new FakeContainer({ renderStatus: 429, renderBody: { error: 'busy' } })
    const { deps, store } = setup({ container: busy })
    const result = await processRenderJob(deps, { ...body, deferrals: BUSY_MAX_DEFERRALS }, 1)
    expect(result).toEqual({ action: 'retry', delaySeconds: 30 })
    expect(store.calls).toEqual(['rendering', 'retry_pending'])
  })

  it('retries on an R2 upload failure and still cleans up the container job', async () => {
    const media = new FakeMedia()
    media.failPuts = true
    const { deps, container } = setup({ media })
    expect(await processRenderJob(deps, body, 1)).toEqual({ action: 'retry', delaySeconds: 30 })
    expect(path(container).at(-1)).toBe('DELETE /render/JOB')
  })

  it('treats a video larger than 64 MB as a permanent failure', async () => {
    const container = new FakeContainer({
      renderBody: {
        jobId: 'x',
        bytes: 65 * 1024 * 1024,
        posterBytes: 50,
        durationMs: 30_000,
        ttsDurationMs: 1,
        ttsChars: 1,
        renderMs: 1,
        templateVersion: TEMPLATE_VERSION,
      },
    })
    const { deps, rec } = setup({ container })
    expect(await processRenderJob(deps, body, 1)).toEqual({ action: 'ack' })
    expect(rec.transitions[0]).toMatchObject({ to: 'failed', error: 'too_large' })
  })

  it('accepts a 60 MB video and streams it to R2 in chunks', async () => {
    const container = new FakeContainer({
      videoBytes: 60 * 1024 * 1024,
      renderBody: {
        jobId: 'x',
        bytes: 60 * 1024 * 1024,
        posterBytes: 50,
        durationMs: 30_000,
        ttsDurationMs: 1,
        ttsChars: 1,
        renderMs: 1,
        templateVersion: TEMPLATE_VERSION,
      },
    })
    const { deps, media, rec } = setup({ container })
    expect(await processRenderJob(deps, body, 1)).toEqual({ action: 'ack' })
    expect(media.puts[0]).toMatchObject({ bytes: 60 * 1024 * 1024, streamed: true })
    expect(rec.transitions.at(-1)).toMatchObject({ to: 'rendered' })
  })

  it('stops a download that outgrows the cap even when the box reported less', async () => {
    const container = new FakeContainer({
      videoBytes: 65 * 1024 * 1024,
      renderBody: {
        jobId: 'x',
        bytes: 1000,
        posterBytes: 50,
        durationMs: 30_000,
        ttsDurationMs: 1,
        ttsChars: 1,
        renderMs: 1,
        templateVersion: TEMPLATE_VERSION,
      },
    })
    const { deps, media, rec } = setup({ container })
    expect(await processRenderJob(deps, body, 1)).toEqual({ action: 'ack' })
    expect(media.puts).toEqual([])
    expect(rec.transitions[0]).toMatchObject({ to: 'failed', error: 'too_large' })
  })

  it('sends the box byte-identical requests and the same render key as before versions existed', async () => {
    const GOLDEN_BODY =
      '{"jobId":"r882f2b6a0b62a3976ca7337d9e071244a498a1b2","script":{"version":1,"hook":"Hook line.","beats":[{"text":"Beat one.","visual":{"type":"title","title":"One"}},{"text":"Beat two.","visual":{"type":"image","url":"https://i.ytimg.com/vi/x/hq.jpg"}}],"outro":"Outro line.","claims":[]},"title":"Some repo","sourceLabel":"GitHub","imageUrls":["https://i.ytimg.com/vi/x/hq.jpg"],"voice":"en-US-AriaNeural","ttsEngine":"edge","source":"github","canonicalUrl":"https://github.com/acme/widget","sourceImageUrls":["https://opengraph.githubassets.com/1/acme/widget"],"images":[],"facts":{"repo":{"owner":"acme","name":"widget","stars":1200}},"sources":["github.com/acme/widget"]}'
    const GOLDEN_KEY = '882f2b6a0b62a3976ca7337d9e071244a498a1b249ad088c2138f672eb0f7a9f'
    const store = new FakeStore(
      makeItem({ images: [], facts: { repo: { owner: 'acme', name: 'widget', stars: 1200 } } }),
    )
    const { deps, container } = setup({ store })
    await processRenderJob(deps, body, 1)
    expect(container.rawBodies).toEqual([GOLDEN_BODY])
    expect(await keyFor()).toBe(GOLDEN_KEY)
    expect([...store.renders.keys()]).toEqual([GOLDEN_KEY])
    expect(store.ensured).toEqual([{ key: GOLDEN_KEY, pipeline: undefined }])
  })

  it('keeps the queue-jump flag and a stated version when a busy box defers the job', async () => {
    const busy = new FakeContainer({ renderStatus: 429, renderBody: { error: 'busy' } })
    const { deps } = setup({ container: busy })
    const result = await processRenderJob(
      deps,
      { ...body, priority: true, pipeline: 'classic', deferrals: 2 },
      1,
    )
    expect(result).toEqual({
      action: 'defer',
      delaySeconds: PRIORITY_BUSY_RETRY_DELAY_SECONDS,
      message: { itemId: ITEM_ID, deferrals: 3, priority: true, pipeline: 'classic' },
    })
  })

  it('rejects a download whose size disagrees with the metadata', async () => {
    const { deps, media } = setup({ container: new FakeContainer({ videoBytes: 999 }) })
    expect(await processRenderJob(deps, body, 1)).toEqual({ action: 'retry', delaySeconds: 30 })
    expect(media.puts).toEqual([])
  })

  it('drops malformed messages and unknown items', async () => {
    const { deps } = setup()
    expect(await processRenderJob(deps, { itemId: 'nope' }, 1)).toEqual({ action: 'ack' })
    const missing = setup({ store: new FakeStore(null) })
    expect(await processRenderJob(missing.deps, body, 1)).toEqual({ action: 'ack' })
  })

  it('does not fail the job when spend recording throws', async () => {
    const { deps, rec } = setup()
    deps.spend = async () => {
      throw new Error('db hiccup')
    }
    expect(await processRenderJob(deps, body, 1)).toEqual({ action: 'ack' })
    expect(rec.transitions.at(-1)).toMatchObject({ to: 'rendered' })
  })

  it.each([[undefined], ['1']])(
    'discards a render from a container reporting template %s and retries',
    async (reported) => {
      const container = new FakeContainer({
        renderBody: {
          jobId: 'j',
          bytes: 1000,
          posterBytes: 50,
          durationMs: 30_000,
          ttsDurationMs: 29_000,
          ttsChars: 400,
          renderMs: 20_000,
          templateVersion: reported,
        },
      })
      const { deps, store, media, rec } = setup({ container })

      const result = await processRenderJob(deps, body, 1)

      expect(result).toEqual({ action: 'retry', delaySeconds: 30 })
      expect(media.puts).toEqual([])
      expect(store.calls).toEqual(['rendering', 'retry_pending'])
      expect(rec.transitions).toEqual([])
      expect(path(container)).toEqual(['POST /render', 'DELETE /render/JOB'])
    },
  )

  it('records stale_container_template on the render when retries run out', async () => {
    const container = new FakeContainer({
      renderBody: {
        jobId: 'j',
        bytes: 1000,
        posterBytes: 50,
        durationMs: 30_000,
        ttsDurationMs: 0,
        ttsChars: 0,
        renderMs: 1,
      },
    })
    const { deps, store } = setup({ container })

    const result = await processRenderJob(deps, body, 4)

    expect(result).toEqual({ action: 'dead_letter' })
    expect(store.calls).toContain('failed:stale_container_template')
  })

  it('keeps the container template version in sync with the worker constant', () => {
    const py = readFileSync(new URL('../container/reel/version.py', import.meta.url), 'utf8')
    expect(py).toContain(`TEMPLATE_VERSION = "${TEMPLATE_VERSION}"`)
  })

  it('produces a different render key per voice and template version', async () => {
    expect(await keyFor('en-US-AriaNeural')).not.toBe(await keyFor('en-GB-RyanNeural'))
    const a = await keyFor()
    const b = await renderKey({
      itemId: ITEM_ID,
      contentHash: 'hash',
      promptVersion: 'p1',
      templateVersion: `${TEMPLATE_VERSION}-next`,
      voice: 'en-US-AriaNeural',
    })
    expect(a).not.toBe(b)
  })
})

function speakingAi(ends: number[] = [1]) {
  let spoken = ''
  let novaCalls = 0
  return {
    async run(model: string, input: Record<string, unknown>): Promise<unknown> {
      if (model.includes('aura')) {
        spoken = String(input.text)
        return new Uint8Array([1, 2, 3])
      }
      const end = ends[Math.min(novaCalls++, ends.length - 1)]!
      const tokens = spoken.split(/\s+/).filter(Boolean)
      const step = end / tokens.length
      const words = tokens.map((word, i) => ({ word, start: i * step, end: (i + 1) * step }))
      return { results: { channels: [{ alternatives: [{ words }] }] } }
    },
    get novaCalls() {
      return novaCalls
    },
  }
}

describe('aura-2 narration', () => {
  const okAi = speakingAi()
  const brokenAi = {
    async run(): Promise<unknown> {
      throw new Error('down')
    },
  }

  it('sends audio and word timings to the container and records priced tts spend', async () => {
    const { deps, container, rec } = setup()
    deps.voice = 'aura2-hera'
    deps.edgeVoice = 'en-US-AriaNeural'
    deps.aura = { ai: okAi, speaker: 'hera' }
    expect(await processRenderJob(deps, body, 1)).toEqual({ action: 'ack' })
    const sent = container.requests[0]!.body as Record<string, any>
    expect(sent.voice).toBe('aura2-hera')
    expect(sent.narration.audioBase64).toBe('AQID')
    expect(sent.narration.words[0].text).toBe('Hook')
    const tts = rec.spends.find((s) => s.category === 'tts')!
    expect(tts.costUsd).toBeGreaterThan(0)
    expect(tts.meta).toMatchObject({ provider: 'aura2' })
  })

  const longScript = {
    version: 1,
    hook: 'Hook line.',
    beats: [
      {
        text: 'First point here. Second point follows. Third point ends.',
        visual: { type: 'title', title: 'One' },
        shots: [{ at: 'third', show: 'KeyPoint' }],
      },
      { text: 'Beat two is short.', visual: { type: 'title', title: 'Two' } },
    ],
    outro: 'Outro line.',
    claims: [],
  }
  it('re-synthesizes once from a shortened script when aura runs past the cap', async () => {
    const { deps, container, rec } = setup({
      store: new FakeStore(makeItem({ script: longScript })),
    })
    deps.voice = 'aura2-hera'
    const ai = speakingAi([106, 92])
    deps.aura = { ai, speaker: 'hera' }
    expect(await processRenderJob(deps, body, 1)).toEqual({ action: 'ack' })
    const sent = container.requests[0]!.body as Record<string, any>
    expect(ai.novaCalls).toBe(2)
    expect(sent.narration).toBeDefined()
    expect(sent.voice).toBe('aura2-hera')
    expect(sent.script.beats[0].text).not.toContain('Third point')
    expect(sent.script.beats[0].shots).toEqual([])
    const tts = rec.spends.find((s) => s.category === 'tts')!
    expect(tts.meta).toMatchObject({ provider: 'aura2' })
    expect(tts.costUsd).toBeGreaterThan(0)
  })

  it('falls back to edge-tts when the shortened narration is still over the cap', async () => {
    const { deps, container } = setup({
      store: new FakeStore(makeItem({ script: longScript })),
    })
    deps.voice = 'aura2-hera'
    deps.edgeVoice = 'en-US-AriaNeural'
    const ai = speakingAi([123, 112])
    deps.aura = { ai, speaker: 'hera' }
    expect(await processRenderJob(deps, body, 1)).toEqual({ action: 'ack' })
    const sent = container.requests[0]!.body as Record<string, any>
    expect(ai.novaCalls).toBe(2)
    expect(sent.narration).toBeUndefined()
    expect(sent.voice).toBe('en-US-AriaNeural')
    expect(sent.script.beats[0].text).toContain('Third point')
  })

  it('shortens twice when the first retry is still over the cap, then keeps aura', async () => {
    const script = {
      ...longScript,
      beats: [
        { ...longScript.beats[0]!, text: 'A one. A two. A three. A four. A five. A six.' },
        { text: 'B one. B two. B three. B four.', visual: { type: 'title', title: 'Two' } },
        { text: 'C one. C two.', visual: { type: 'title', title: 'Three' } },
      ],
    }
    const { deps, container } = setup({ store: new FakeStore(makeItem({ script })) })
    deps.voice = 'aura2-hera'
    const ai = speakingAi([115, 102, 94])
    deps.aura = { ai, speaker: 'hera' }
    expect(await processRenderJob(deps, body, 1)).toEqual({ action: 'ack' })
    const sent = container.requests[0]!.body as Record<string, any>
    expect(ai.novaCalls).toBe(3)
    expect(sent.narration).toBeDefined()
    expect(sent.voice).toBe('aura2-hera')
  })

  it('sends long decimals to aura and the container as short numbers', async () => {
    const script = { ...longScript, hook: 'Billing gets 0.9982666969299316 here.' }
    const { deps, container } = setup({ store: new FakeStore(makeItem({ script })) })
    deps.aura = { ai: speakingAi(), speaker: 'hera' }
    await processRenderJob(deps, body, 1)
    const sent = container.requests[0]!.body as Record<string, any>
    expect(sent.script.hook).toBe('Billing gets 0.998 here.')
  })

  it('goes straight to edge-tts when nothing can be shortened', async () => {
    const { deps, container } = setup()
    deps.edgeVoice = 'en-US-AriaNeural'
    const ai = speakingAi([110])
    deps.aura = { ai, speaker: 'hera' }
    expect(await processRenderJob(deps, body, 1)).toEqual({ action: 'ack' })
    expect(ai.novaCalls).toBe(1)
    expect((container.requests[0]!.body as Record<string, any>).narration).toBeUndefined()
  })

  describe('kokoro fallback', () => {
    const renderBody = (ttsProvider: string) => ({
      jobId: 'x',
      bytes: 1000,
      posterBytes: 50,
      durationMs: 30_000,
      ttsDurationMs: 29_000,
      ttsChars: 400,
      ttsProvider,
      renderMs: 20_000,
      cover: true,
      templateVersion: TEMPLATE_VERSION,
    })
    const withKokoro = (provider: string, ai: unknown) => {
      const container = new FakeContainer({ renderBody: renderBody(provider) })
      const ctx = setup({ container })
      ctx.deps.voice = 'aura2-hera'
      ctx.deps.edgeVoice = 'en-US-AriaNeural'
      ctx.deps.fallbackEngine = 'kokoro'
      ctx.deps.aura = { ai: ai as AiLike, speaker: 'hera' }
      return ctx
    }
    const sentBody = (c: FakeContainer) => c.requests[0]!.body as Record<string, any>

    it('keeps aura as primary and asks for no container engine', async () => {
      const { deps, container } = withKokoro('supplied', okAi)
      expect(await processRenderJob(deps, body, 1)).toEqual({ action: 'ack' })
      expect(sentBody(container).narration).toBeDefined()
      expect(sentBody(container).ttsEngine).toBeUndefined()
    })

    it('goes to kokoro on the first delivery when aura fails', async () => {
      const { deps, container, rec } = withKokoro('kokoro', brokenAi)
      expect(await processRenderJob(deps, body, 1)).toEqual({ action: 'ack' })
      const sent = sentBody(container)
      expect(sent.narration).toBeUndefined()
      expect(sent.ttsEngine).toBe('kokoro')
      expect(sent.voice).toBe('en-US-AriaNeural')
      expect(rec.spends.find((s) => s.category === 'tts')).toMatchObject({
        costUsd: 0,
        meta: { provider: 'kokoro' },
      })
    })

    it('goes to kokoro when nova fails after aura succeeded', async () => {
      const novaDown = {
        async run(model: string): Promise<unknown> {
          if (model.includes('aura')) return new Uint8Array([1, 2, 3])
          throw new Error('nova down')
        },
      }
      const { deps, container, rec } = withKokoro('kokoro', novaDown)
      expect(await processRenderJob(deps, body, 1)).toEqual({ action: 'ack' })
      expect(sentBody(container).narration).toBeUndefined()
      expect(sentBody(container).ttsEngine).toBe('kokoro')
      expect(rec.spends.find((s) => s.category === 'tts')!.meta).toMatchObject({
        provider: 'kokoro',
      })
    })

    it('goes to kokoro when the alignment is unusable', async () => {
      const noWords = {
        async run(model: string): Promise<unknown> {
          return model.includes('aura')
            ? new Uint8Array([1, 2, 3])
            : { results: { channels: [{ alternatives: [{ words: [] }] }] } }
        },
      }
      const { deps, container } = withKokoro('kokoro', noWords)
      expect(await processRenderJob(deps, body, 1)).toEqual({ action: 'ack' })
      expect(sentBody(container).narration).toBeUndefined()
      expect(sentBody(container).ttsEngine).toBe('kokoro')
    })

    it('records edge when kokoro itself failed inside the container', async () => {
      const { deps, rec } = withKokoro('edge', brokenAi)
      expect(await processRenderJob(deps, body, 1)).toEqual({ action: 'ack' })
      expect(rec.spends.find((s) => s.category === 'tts')!.meta).toMatchObject({ provider: 'edge' })
    })

    it('asks for kokoro straight away when aura is not configured', async () => {
      const container = new FakeContainer({ renderBody: renderBody('kokoro') })
      const { deps } = setup({ container })
      deps.fallbackEngine = 'kokoro'
      expect(await processRenderJob(deps, body, 1)).toEqual({ action: 'ack' })
      expect(sentBody(container).ttsEngine).toBe('kokoro')
    })

    it('defaults to edge when nothing selects an engine', async () => {
      const { deps, container } = setup()
      expect(await processRenderJob(deps, body, 1)).toEqual({ action: 'ack' })
      expect(sentBody(container).ttsEngine).toBe('edge')
    })
  })

  describe('stock b-roll and demo', () => {
    const pick = {
      url: 'https://videos.pexels.com/a.mp4',
      id: 1,
      beat: 1,
      seconds: 5,
      creator: 'Ann',
      creatorUrl: 'https://www.pexels.com/@ann',
      pageUrl: 'https://www.pexels.com/video/1/',
    }

    it('sends clips and the demo to the container and stores the returned credits', async () => {
      const container = new FakeContainer({
        renderBody: {
          jobId: 'x',
          bytes: 1000,
          posterBytes: 50,
          durationMs: 30_000,
          ttsDurationMs: 29_000,
          ttsChars: 400,
          renderMs: 20_000,
          cover: true,
          templateVersion: TEMPLATE_VERSION,
          credits: [{ kind: 'stock', provider: 'pexels', creator: 'Ann', url: pick.pageUrl }],
        },
      })
      const store = new FakeStore()
      store.item = makeItem({
        demo: {
          url: 'https://github.com/user-attachments/assets/x',
          kind: 'mp4',
          repo: 'acme/widget',
        },
      })
      const { deps } = setup({ store, container })
      deps.broll = async () => [pick]
      await processRenderJob(deps, body, 1)
      const call = container.requests[0]!.body as Record<string, unknown>
      expect(call.broll).toEqual([pick])
      expect(call.demo).toMatchObject({ kind: 'mp4', repo: 'acme/widget' })
      const key = await keyFor()
      expect(store.renders.get(key)?.done?.credits).toEqual([
        { kind: 'stock', provider: 'pexels', creator: 'Ann', url: pick.pageUrl },
      ])
    })

    it('still renders when the b-roll lookup throws', async () => {
      const { deps, container } = setup()
      deps.broll = async () => {
        throw new Error('pexels down')
      }
      expect(await processRenderJob(deps, body, 1)).toEqual({ action: 'ack' })
      expect((container.requests[0]!.body as Record<string, unknown>).broll).toBeUndefined()
    })
  })
})

describe('director', () => {
  const config = {
    model: 'claude-haiku-5-5' as const,
    effort: 'medium' as const,
    maxTokens: 128_000,
    review: true,
    rules: 'rules',
    reviewPrompt: 'review',
    skills: [{ name: 'motion', content: 'ease out' }],
    example: 'export default []',
  }
  const report = {
    used: true,
    model: 'claude-haiku-5-5',
    scenes: 6,
    sceneErrors: 1,
    fallbackReason: null,
    inputTokens: 120_000,
    outputTokens: 10_000,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    ms: 40_000,
  }
  const withReport = (director: unknown) =>
    new FakeContainer({
      renderBody: {
        jobId: 'x',
        bytes: 1000,
        posterBytes: 50,
        durationMs: 30_000,
        ttsDurationMs: 29_000,
        ttsChars: 400,
        renderMs: 20_000,
        cover: true,
        templateVersion: TEMPLATE_VERSION,
        director,
      },
    })

  it('sends the director config in the render request', async () => {
    const { deps, container } = setup()
    deps.director = async () => config
    await processRenderJob(deps, body, 1)
    expect((container.requests[0]!.body as Record<string, unknown>).director).toEqual(config)
  })

  it('omits director when disabled, not wired, or failing to load', async () => {
    const disabled = setup()
    disabled.deps.director = async () => null
    const unwired = setup()
    const broken = setup()
    broken.deps.director = async () => {
      throw new Error('db down')
    }
    for (const s of [disabled, unwired, broken]) {
      expect(await processRenderJob(s.deps, body, 1)).toEqual({ action: 'ack' })
      expect(s.container.requests[0]!.body).not.toHaveProperty('director')
    }
  })

  it('stores what the box reports and records its cost at the long-prompt rate', async () => {
    const store = new FakeStore()
    const { deps, rec } = setup({ store, container: withReport(report) })
    deps.director = async () => config
    await processRenderJob(deps, body, 1)
    expect(store.renders.get(await keyFor())?.done?.director).toEqual(report)
    const spend = rec.spends.find((s) => s.category === 'llm')
    expect(spend).toMatchObject({ units: 130_000, meta: { stage: 'director' } })
    expect(spend?.costUsd).toBeCloseTo(120_000 * 0.5e-6 + 10_000 * 2.5e-6, 6)
  })

  it('records no spend when the box used no tokens', async () => {
    const store = new FakeStore()
    const empty = {
      ...report,
      used: false,
      fallbackReason: 'no_api_key',
      inputTokens: 0,
      outputTokens: 0,
    }
    const { deps, rec } = setup({ store, container: withReport(empty) })
    await processRenderJob(deps, body, 1)
    expect(store.renders.get(await keyFor())?.done?.director).toMatchObject({
      used: false,
      fallbackReason: 'no_api_key',
    })
    expect(rec.spends.map((s) => s.category)).toEqual(['tts', 'render'])
  })

  it('never fails a render over a malformed director report', async () => {
    const store = new FakeStore()
    const { deps } = setup({ store, container: withReport('garbage') })
    expect(await processRenderJob(deps, body, 1)).toEqual({ action: 'ack' })
    expect(store.renders.get(await keyFor())?.done?.director).toBeUndefined()
  })
})

describe('modal narrators', () => {
  const narration = (costUsd: number) => ({
    audio: new Uint8Array([1, 2, 3]),
    words: [{ text: 'Hook', start: 0, end: 0.4 }],
    chars: 40,
    audioSeconds: 30,
    costUsd,
    alignment: 'aligned' as const,
    spoken: [],
  })
  const failing = (calls: string[], name: string) => ({
    async generate(): Promise<never> {
      calls.push(name)
      throw new Error(`${name} down`)
    },
  })
  const working = (calls: string[], name: string, costUsd: number) => ({
    async generate() {
      calls.push(name)
      return narration(costUsd)
    },
  })

  it('narrates with qwen first and records its gpu cost under provider qwen', async () => {
    const { deps, container, rec } = setup()
    const calls: string[] = []
    deps.voice = 'qwen-genz'
    deps.fallbackEngine = 'kokoro'
    deps.qwen = working(calls, 'qwen', 0.0079)
    deps.chatterbox = working(calls, 'chatterbox', 0)
    expect(await processRenderJob(deps, body, 1)).toEqual({ action: 'ack' })
    expect(calls).toEqual(['qwen'])
    const sent = container.requests[0]!.body as Record<string, any>
    expect(sent.narration.audioBase64).toBe('AQID')
    expect(sent.ttsEngine).toBeUndefined()
    const tts = rec.spends.find((s) => s.category === 'tts')!
    expect(tts.costUsd).toBe(0.0079)
    expect(tts.meta).toMatchObject({ provider: 'qwen' })
  })

  it('falls back from a failed qwen to chatterbox and records chatterbox', async () => {
    const { deps, container, rec } = setup()
    const calls: string[] = []
    deps.voice = 'qwen-genz'
    deps.fallbackEngine = 'kokoro'
    deps.qwen = failing(calls, 'qwen')
    deps.chatterbox = working(calls, 'chatterbox', 0)
    expect(await processRenderJob(deps, body, 1)).toEqual({ action: 'ack' })
    expect(calls).toEqual(['qwen', 'chatterbox'])
    expect((container.requests[0]!.body as Record<string, any>).narration).toBeDefined()
    const tts = rec.spends.find((s) => s.category === 'tts')!
    expect(tts.meta).toMatchObject({ provider: 'chatterbox' })
    expect(tts.costUsd).toBe(0)
  })

  describe('voicing once per render', () => {
    const busyBox = () => new FakeContainer({ renderStatus: 429, renderBody: { error: 'busy' } })

    it('reuses the qwen voice when a busy box defers the job, and records its cost once', async () => {
      const media = new FakeMedia()
      const { deps, rec } = setup({ container: busyBox(), media })
      const calls: string[] = []
      deps.voice = 'qwen-genz'
      deps.qwen = working(calls, 'qwen', 0.0079)

      expect((await processRenderJob(deps, body, 1)).action).toBe('defer')
      expect((await processRenderJob(deps, body, 1)).action).toBe('defer')
      const box = new FakeContainer()
      deps.box = box
      expect(await processRenderJob(deps, body, 1)).toEqual({ action: 'ack' })

      expect(calls).toEqual(['qwen'])
      const tts = rec.spends.filter((s) => s.category === 'tts')
      expect(tts).toHaveLength(1)
      expect(tts[0]).toMatchObject({ costUsd: 0.0079, units: 40, meta: { provider: 'qwen' } })
      const sent = box.requests[0]!.body as Record<string, any>
      expect(sent.narration.audioBase64).toBe('AQID')
      expect(sent.narration.words[0].text).toBe('Hook')
      const key = `narration-cache/${await keyFor('qwen-genz')}.json`
      expect(media.puts.filter((p) => p.key === key)).toHaveLength(1)
      expect(media.deletes).toEqual([key])
      expect(media.objects.has(key)).toBe(false)
    })

    it('records the voice cost when it is made, even if the render never finishes', async () => {
      const { deps, rec } = setup({ container: busyBox() })
      deps.voice = 'qwen-genz'
      deps.qwen = working([], 'qwen', 0.0079)
      expect((await processRenderJob(deps, body, 1)).action).toBe('defer')
      expect(rec.spends).toEqual([
        expect.objectContaining({ category: 'tts', costUsd: 0.0079, meta: expect.anything() }),
      ])
    })

    it('voices again when the script changed since the voice was saved', async () => {
      const media = new FakeMedia()
      const store = new FakeStore()
      const { deps } = setup({ container: busyBox(), media, store })
      const calls: string[] = []
      deps.voice = 'qwen-genz'
      deps.qwen = working(calls, 'qwen', 0.0079)
      await processRenderJob(deps, body, 1)
      const item = makeItem()
      const script = { ...(item.script as Record<string, unknown>), hook: 'A brand new hook.' }
      store.item = { ...item, script }
      deps.box = new FakeContainer()
      expect(await processRenderJob(deps, body, 1)).toEqual({ action: 'ack' })
      expect(calls).toEqual(['qwen', 'qwen'])
    })

    it('voices again when the saved voice is unreadable', async () => {
      const media = new FakeMedia()
      const { deps } = setup({ media })
      const calls: string[] = []
      deps.voice = 'qwen-genz'
      deps.qwen = working(calls, 'qwen', 0.0079)
      media.objects.set(`narration-cache/${await keyFor('qwen-genz')}.json`, '{"not":"a voice"}')
      expect(await processRenderJob(deps, body, 1)).toEqual({ action: 'ack' })
      expect(calls).toEqual(['qwen'])
    })

    it('saves nothing when the box voices the reel itself', async () => {
      const media = new FakeMedia()
      const { deps } = setup({ container: busyBox(), media })
      await processRenderJob(deps, body, 1)
      expect(media.puts).toEqual([])
    })
  })

  it('hands off to the container engine when every modal narrator fails', async () => {
    const container = new FakeContainer({
      renderBody: {
        jobId: 'x',
        bytes: 1000,
        posterBytes: 50,
        durationMs: 30_000,
        ttsDurationMs: 29_000,
        ttsChars: 400,
        ttsProvider: 'kokoro',
        renderMs: 20_000,
        cover: true,
        templateVersion: TEMPLATE_VERSION,
      },
    })
    const { deps, rec } = setup({ container })
    const calls: string[] = []
    deps.voice = 'qwen-genz'
    deps.edgeVoice = 'en-US-AriaNeural'
    deps.fallbackEngine = 'kokoro'
    deps.qwen = failing(calls, 'qwen')
    deps.chatterbox = failing(calls, 'chatterbox')
    expect(await processRenderJob(deps, body, 1)).toEqual({ action: 'ack' })
    expect(calls).toEqual(['qwen', 'chatterbox'])
    const sent = container.requests[0]!.body as Record<string, any>
    expect(sent.narration).toBeUndefined()
    expect(sent.ttsEngine).toBe('kokoro')
    expect(rec.spends.find((s) => s.category === 'tts')!.meta).toMatchObject({ provider: 'kokoro' })
  })
})
