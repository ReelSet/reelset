import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import pino from 'pino'
import { afterEach, describe, expect, it } from 'vitest'
import { boxErrorSchema, healthSchema, jobStateSchema, type Report } from '../contract/job'
import { makeJob } from '../test/job-fixture'
import { createHandler } from './handler'
import { JobManager, type RunFn } from './jobs'

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>((r) => {
    resolve = r
  })
  return { promise, resolve }
}

const TOKEN = 'tok-9f3c1d7a-do-not-echo'
const cleanups: (() => void | Promise<void>)[] = []
afterEach(async () => {
  for (const c of cleanups.splice(0)) await c()
})

const report = (): Report => ({
  jobId: 'job-1',
  itemId: 'item-1',
  pipeline: 'studio-craft',
  profile: 'craft-ds@1',
  promptSet: 'a'.repeat(64),
  kitVersion: 1,
  prompts: [],
  stages: [],
  llm: [],
  totalUsd: 0,
  fallbacks: [],
  gateReasons: [],
  warnings: [],
  pexelsCredits: [],
  references: [],
})

const doneRun: RunFn = async ({ jobDir }) => {
  mkdirSync(join(jobDir, 'out'), { recursive: true })
  writeFileSync(join(jobDir, 'out', 'final.mp4'), 'VIDEO-BYTES')
  writeFileSync(join(jobDir, 'out', 'poster.jpg'), 'POSTER')
  return {
    state: 'done',
    report: report(),
    video: join(jobDir, 'out', 'final.mp4'),
    poster: join(jobDir, 'out', 'poster.jpg'),
  }
}

async function start(run: RunFn = doneRun, freeMemMb = async () => 3000) {
  const dir = mkdtempSync(join(tmpdir(), 'studio-api-'))
  const root = join(dir, 'jobs')
  const lines: string[] = []
  const logger = pino({ level: 'debug' }, { write: (chunk: string) => void lines.push(chunk) })
  const manager = new JobManager({ root, run, freeMemMb, logger })
  const server: Server = createServer(
    createHandler({
      token: TOKEN,
      manager,
      logger,
      sample: async () => ({
        freeMemMb: await freeMemMb(),
        memTotalMb: 3900,
        memUsedMb: 1852,
        swapUsedMb: 120,
        load1: 0.42,
      }),
      version: 'studio-api@test',
    }),
  )
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  cleanups.push(async () => {
    server.closeAllConnections()
    await new Promise((resolve) => server.close(resolve))
    rmSync(dir, { recursive: true, force: true })
  })
  const call = (path: string, init: RequestInit & { auth?: string | null } = {}) => {
    const { auth, ...rest } = init
    const headers = new Headers(rest.headers)
    if (auth !== null) headers.set('authorization', auth ?? `Bearer ${TOKEN}`)
    return fetch(`${base}${path}`, { ...rest, headers })
  }
  const post = (body: unknown, init: { auth?: string | null } = {}) =>
    call('/render', {
      method: 'POST',
      body: typeof body === 'string' ? body : JSON.stringify(body),
      headers: { 'content-type': 'application/json' },
      ...init,
    })
  const waitDone = async (id = 'job-1') => {
    for (let i = 0; i < 200; i++) {
      const body = (await (await call(`/render/${id}`)).json()) as { state: string }
      if (body.state !== 'running') return body
      await new Promise((r) => setTimeout(r, 5))
    }
    throw new Error('never finished')
  }
  return { call, post, waitDone, manager, lines, root }
}

describe('auth', () => {
  it('answers 401 without a token, with a wrong one, and never echoes the token', async () => {
    const { call, post, lines } = await start()
    const cases = [
      await call('/render/job-1', { auth: null }),
      await call('/render/job-1', { auth: 'Bearer wrong' }),
      await call('/render/job-1', { auth: `Basic ${TOKEN}` }),
      await post(makeJob(), { auth: `Bearer ${TOKEN}x` }),
      await call('/render/job-1', { method: 'DELETE', auth: null }),
      await call('/render/job-1/video', { auth: 'Bearer nope' }),
    ]
    for (const res of cases) {
      expect(res.status).toBe(401)
      const text = await res.text()
      expect(boxErrorSchema.parse(JSON.parse(text))).toEqual({ error: 'unauthorized' })
      expect(text).not.toContain(TOKEN)
      expect(res.headers.get('www-authenticate') ?? '').not.toContain(TOKEN)
    }
    expect(lines.join('')).not.toContain(TOKEN)
  })

  it('leaves /health open', async () => {
    const { call } = await start()
    const res = await call('/health', { auth: null })
    expect(res.status).toBe(200)
  })

  it('checks auth before it reads or validates a body', async () => {
    const { post } = await start()
    const res = await post('{not json', { auth: null })
    expect(res.status).toBe(401)
  })
})

describe('GET /health', () => {
  it('reports memory from the injected reader and the running job', async () => {
    const gate = deferred()
    const { call, post } = await start(
      async () => {
        await gate.promise
        return { state: 'failed', reasons: ['x'], report: null }
      },
      async () => 2048,
    )
    expect(healthSchema.parse(await (await call('/health', { auth: null })).json())).toEqual({
      ok: true,
      freeMemMb: 2048,
      memTotalMb: 3900,
      memUsedMb: 1852,
      swapUsedMb: 120,
      load1: 0.42,
      running: null,
      version: 'studio-api@test',
    })
    await post(makeJob())
    const body = healthSchema.parse(await (await call('/health', { auth: null })).json())
    expect(body.running).toBe('job-1')
    gate.resolve()
  })
})

describe('POST /render', () => {
  it('answers 202 running and works in the background', async () => {
    const { post, waitDone } = await start()
    const res = await post(makeJob())
    expect(res.status).toBe(202)
    expect(jobStateSchema.parse(await res.json())).toEqual({ state: 'running' })
    const state = await waitDone()
    expect(state.state).toBe('done')
  })

  it('answers 429 busy for a second job and 409 in_progress for a repeat', async () => {
    const gate = deferred()
    const { post } = await start(async () => {
      await gate.promise
      return { state: 'failed', reasons: ['x'], report: null }
    })
    expect((await post(makeJob())).status).toBe(202)
    const repeat = await post(makeJob())
    expect(repeat.status).toBe(409)
    expect(boxErrorSchema.parse(await repeat.json())).toEqual({ error: 'in_progress' })
    const other = await post(makeJob({ jobId: 'job-2' }))
    expect(other.status).toBe(429)
    expect(boxErrorSchema.parse(await other.json())).toEqual({ error: 'busy' })
    gate.resolve()
  })

  it('answers 429 busy under the memory floor', async () => {
    const { post } = await start(doneRun, async () => 800)
    const res = await post(makeJob())
    expect(res.status).toBe(429)
    expect(await res.json()).toEqual({ error: 'busy' })
  })

  it('answers 400 for bad JSON and for an invalid job, without echoing values', async () => {
    const { post } = await start()
    const bad = await post('{nope')
    expect(bad.status).toBe(400)
    const invalid = await post(makeJob({ title: 'LEAK-VALUE-777', canonicalUrl: 'nope', rogue: 1 }))
    expect(invalid.status).toBe(400)
    const text = await invalid.text()
    expect(JSON.parse(text).error).toBe('invalid_job')
    expect(text).not.toContain('LEAK-VALUE-777')
  })

  it('rejects a body over the size limit with 413', async () => {
    const { call } = await start()
    const res = await call('/render', {
      method: 'POST',
      body: JSON.stringify({ blob: 'x'.repeat(17 * 1024 * 1024) }),
    })
    expect(res.status).toBe(413)
  })
})

describe('GET and DELETE /render/<jobId>', () => {
  it('answers absent for an unknown job', async () => {
    const { call } = await start()
    expect(await (await call('/render/nope')).json()).toEqual({ state: 'absent' })
    expect(await (await call('/render/..%2Fetc')).json()).toEqual({ state: 'absent' })
  })

  it('streams the video and the poster of a done job', async () => {
    const { post, call, waitDone } = await start()
    await post(makeJob())
    await waitDone()
    const video = await call('/render/job-1/video')
    expect(video.status).toBe(200)
    expect(video.headers.get('content-type')).toBe('video/mp4')
    expect(video.headers.get('content-length')).toBe('11')
    expect(await video.text()).toBe('VIDEO-BYTES')
    const poster = await call('/render/job-1/poster')
    expect(poster.headers.get('content-type')).toBe('image/jpeg')
    expect(await poster.text()).toBe('POSTER')
  })

  it('serves the trace of a done job as JSON, behind the token', async () => {
    const traced: RunFn = async (input) => {
      const out = await doneRun(input)
      writeFileSync(join(input.jobDir, 'trace.json'), '{"v":1,"calls":[]}')
      return out
    }
    const { post, call, waitDone } = await start(traced)
    await post(makeJob())
    await waitDone()
    const trace = await call('/render/job-1/trace')
    expect(trace.status).toBe(200)
    expect(trace.headers.get('content-type')).toBe('application/json')
    expect(await trace.json()).toEqual({ v: 1, calls: [] })
    expect((await call('/render/job-1/trace', { auth: 'Bearer nope' })).status).toBe(401)
    expect((await call('/render/job-1/trace', { method: 'POST' })).status).toBe(405)
  })

  it('answers 404 for the trace of a job that has none', async () => {
    const { post, call, waitDone } = await start()
    await post(makeJob())
    await waitDone()
    expect((await call('/render/job-1/trace')).status).toBe(404)
    expect((await call('/render/nope/trace')).status).toBe(404)
  })

  it('answers 404 for the video of a job that is not done', async () => {
    const { call, post, waitDone } = await start(async () => ({
      state: 'gated',
      reasons: ['citations'],
      report: report(),
    }))
    expect((await call('/render/nope/video')).status).toBe(404)
    await post(makeJob())
    const state = await waitDone()
    expect(jobStateSchema.parse(state)).toMatchObject({ state: 'gated', reasons: ['citations'] })
    expect((await call('/render/job-1/video')).status).toBe(404)
  })

  it('DELETE removes the job and its files', async () => {
    const { post, call, waitDone, root } = await start()
    await post(makeJob())
    await waitDone()
    const res = await call('/render/job-1', { method: 'DELETE' })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ state: 'absent' })
    expect((await call('/render/job-1/video')).status).toBe(404)
    expect(existsSync(join(root, 'job-1'))).toBe(false)
  })

  it('answers 404 for unknown routes and 405 for the wrong method', async () => {
    const { call } = await start()
    expect((await call('/nope')).status).toBe(404)
    expect((await call('/render', { method: 'GET' })).status).toBe(405)
    expect((await call('/render/job-1', { method: 'PUT' })).status).toBe(405)
  })
})
