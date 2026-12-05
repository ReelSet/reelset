import { createLogger, type Logger, type SpendInput, type TransitionInput } from '@reelset/core'
import { TEMPLATE_VERSION } from './constants'
import type { ContainerFetcher } from './container-client'
import type { ItemForRender, LatestRender, RenderDone, RenderRow, RenderStore } from './store'

export const silentLog = createLogger({ app: 'test', level: 'silent' })

/** A logger that keeps every call as one JSON line, for asserting that nothing secret is logged. */
export function recordingLog(): { log: Logger; lines: string[] } {
  const lines: string[] = []
  const make = (bound: object): Logger => {
    const write = (level: string) => (first: unknown, message?: unknown) =>
      void lines.push(JSON.stringify({ level, ...bound, first, message }))
    const fake = {
      level: 'debug',
      debug: write('debug'),
      info: write('info'),
      warn: write('warn'),
      error: write('error'),
      child: (extra: object) => make({ ...bound, ...extra }),
    }
    return fake as unknown as Logger
  }
  return { log: make({}), lines }
}

export const ITEM_ID = '3f0b6c0e-6f1d-4c5a-9a53-2f7d9d1b8a11'

export const validScript = {
  version: 1,
  hook: 'Hook line.',
  beats: [
    { text: 'Beat one.', visual: { type: 'title', title: 'One' } },
    { text: 'Beat two.', visual: { type: 'image', url: 'https://i.ytimg.com/vi/x/hq.jpg' } },
  ],
  outro: 'Outro line.',
  claims: [],
}

export function makeItem(overrides: Partial<ItemForRender> = {}): ItemForRender {
  return {
    id: ITEM_ID,
    title: 'Some repo',
    status: 'embedded',
    script: validScript,
    contentHash: 'hash',
    promptVersion: 'p1',
    sourceLabel: 'GitHub',
    source: 'github',
    canonicalUrl: 'https://github.com/acme/widget',
    mentionUrl: 'https://github.com/acme/widget',
    images: [],
    facts: {},
    sources: ['github.com/acme/widget'],
    mentions: [],
    ...overrides,
  }
}

export class FakeStore implements RenderStore {
  renders = new Map<string, RenderRow & { done?: RenderDone }>()
  calls: string[] = []
  constructor(public item: ItemForRender | null = makeItem()) {}

  async loadItem() {
    return this.item
  }
  ensured: { key: string; pipeline?: string }[] = []
  async ensureRender(_itemId: string, key: string, _templateVersion?: number, pipeline?: string) {
    this.ensured.push({ key, pipeline })
    const existing = this.renders.get(key)
    if (existing) return existing
    const row = {
      id: `r-${key.slice(0, 6)}`,
      status: 'queued' as const,
      videoKey: null,
      posterKey: null,
      startedAt: null,
      error: null,
    }
    this.renders.set(key, row)
    return row
  }
  /** Overrides what markRendering stamps, so a test can age a render. */
  nowForStart = () => new Date()
  latest: LatestRender | null = null
  studioSpent = 0
  exhausted: { key: string; error: string; meta: Record<string, unknown> }[] = []
  retries: { key: string; meta: Record<string, unknown> }[] = []
  restarts: { key: string; meta: Record<string, unknown> }[] = []
  waits: { key: string; reason: string; until: Date }[] = []
  async latestDoneRender() {
    this.calls.push('latest_render')
    return this.latest
  }
  async studioSpentTodayUsd() {
    this.calls.push('studio_spent')
    return this.studioSpent
  }
  async markExhausted(key: string, error: string, meta: Record<string, unknown>) {
    this.calls.push(`exhausted:${error}`)
    this.exhausted.push({ key, error, meta })
    const row = this.renders.get(key)
    if (row) Object.assign(row, { status: 'failed', error, pipelineMeta: meta })
  }
  async markAttemptRetry(key: string, meta: Record<string, unknown>) {
    this.calls.push('attempt_retry')
    this.retries.push({ key, meta })
    const row = this.renders.get(key)
    if (row) Object.assign(row, { status: 'queued', error: null, pipelineMeta: meta })
  }
  async restartRender(key: string, meta: Record<string, unknown>) {
    this.calls.push('restart')
    this.restarts.push({ key, meta })
    const row = this.renders.get(key)
    if (row)
      Object.assign(row, { status: 'queued', error: null, startedAt: null, pipelineMeta: meta })
  }
  async markWaiting(key: string, waiting: { reason: string; until: Date }) {
    this.calls.push(`waiting:${waiting.reason}`)
    this.waits.push({ key, ...waiting })
    const row = this.renders.get(key)
    if (row) {
      const meta = (row.pipelineMeta ?? {}) as Record<string, unknown>
      Object.assign(row, {
        status: 'queued',
        pipelineMeta: {
          ...meta,
          waiting: { reason: waiting.reason, until: waiting.until.toISOString() },
        },
      })
    }
  }
  attemptsCounted = 0
  async markRendering(key: string, countAttempt = true) {
    this.calls.push('rendering')
    if (countAttempt) this.attemptsCounted++
    const row = this.renders.get(key)
    if (row) Object.assign(row, { status: 'rendering', startedAt: this.nowForStart() })
  }
  async markDone(key: string, done: RenderDone) {
    this.calls.push('done')
    const row = this.renders.get(key)
    if (row)
      Object.assign(row, {
        status: 'done',
        videoKey: done.videoKey,
        posterKey: done.posterKey,
        thumbKey: done.thumbKey ?? null,
        done,
      })
  }
  priorityWaiting = false
  priorityChecks: string[] = []
  prioritySince: Date[] = []
  async hasWaitingPriority(exceptItemId: string, since?: Date) {
    this.priorityChecks.push(exceptItemId)
    if (since) this.prioritySince.push(since)
    return this.priorityWaiting
  }
  async markRetryPending(key: string) {
    this.calls.push('retry_pending')
    const row = this.renders.get(key)
    if (row?.status === 'rendering') row.status = 'queued'
  }
  async markFailed(key: string, error: string) {
    this.calls.push(`failed:${error}`)
    const row = this.renders.get(key)
    if (row) Object.assign(row, { status: 'failed', error })
  }
}

export type FakeContainerOptions = {
  renderStatus?: number
  renderBody?: unknown
  videoBytes?: number
  /** `missing` answers 404 like an old box image that has no thumb asset. */
  thumb?: 'ok' | 'missing'
}

export class FakeContainer implements ContainerFetcher {
  requests: { method: string; path: string; body?: unknown }[] = []
  rawBodies: string[] = []
  constructor(private opts: FakeContainerOptions = {}) {}

  async fetch(request: Request): Promise<Response> {
    const path = new URL(request.url).pathname
    const entry: { method: string; path: string; body?: unknown } = { method: request.method, path }
    if (request.method === 'POST') {
      const raw = await request.text()
      this.rawBodies.push(raw)
      entry.body = JSON.parse(raw)
    }
    this.requests.push(entry)
    const videoBytes = this.opts.videoBytes ?? 1000
    if (request.method === 'POST' && path === '/render') {
      const status = this.opts.renderStatus ?? 200
      const body =
        this.opts.renderBody !== undefined
          ? this.opts.renderBody
          : {
              jobId: (entry.body as { jobId: string }).jobId,
              bytes: 1000,
              posterBytes: 50,
              durationMs: 30_000,
              ttsDurationMs: 29_000,
              ttsChars: 400,
              renderMs: 20_000,
              cover: true,
              templateVersion: TEMPLATE_VERSION,
            }
      return Response.json(body, { status })
    }
    if (request.method === 'GET' && path.endsWith('/video'))
      return new Response(new Uint8Array(videoBytes))
    if (request.method === 'GET' && path.endsWith('/poster'))
      return new Response(new Uint8Array(50))
    if (request.method === 'GET' && path.endsWith('/thumb')) {
      if (this.opts.thumb === 'missing')
        return Response.json({ error: 'not_found' }, { status: 404 })
      return new Response(new Uint8Array(20))
    }
    if (request.method === 'DELETE') return Response.json({ deleted: true })
    return new Response('nope', { status: 404 })
  }
}

export class FakeMedia {
  puts: {
    key: string
    bytes: number
    contentType?: string
    cacheControl?: string
    streamed: boolean
    maxChunk: number
  }[] = []
  objects = new Map<string, string>()
  deletes: string[] = []
  failPuts = false
  async put(
    key: string,
    value: ArrayBuffer | string | ReadableStream<Uint8Array>,
    options?: R2PutOptions,
  ) {
    if (this.failPuts) throw new Error('r2 down')
    let bytes = 0
    let maxChunk = 0
    const streamed = value instanceof ReadableStream
    if (typeof value === 'string') {
      this.objects.set(key, value)
      bytes = new TextEncoder().encode(value).byteLength
    } else if (value instanceof ReadableStream) {
      const reader = value.getReader()
      for (;;) {
        const { done, value: chunk } = await reader.read()
        if (done) break
        bytes += chunk.byteLength
        maxChunk = Math.max(maxChunk, chunk.byteLength)
      }
    } else bytes = value.byteLength
    this.puts.push({
      key,
      bytes,
      maxChunk,
      streamed,
      contentType: (options?.httpMetadata as R2HTTPMetadata | undefined)?.contentType,
      cacheControl: (options?.httpMetadata as R2HTTPMetadata | undefined)?.cacheControl,
    })
    return null as unknown as R2Object
  }
  async get(key: string) {
    const text = this.objects.get(key)
    return text === undefined ? null : ({ text: async () => text } as unknown as R2ObjectBody)
  }
  async delete(key: string) {
    this.deletes.push(key)
    this.objects.delete(key)
  }
}

export function recorders() {
  const transitions: TransitionInput[] = []
  const spends: SpendInput[] = []
  return {
    transitions,
    spends,
    transition: async (input: TransitionInput) => {
      transitions.push(input)
    },
    spend: async (input: SpendInput) => {
      spends.push(input)
    },
  }
}
