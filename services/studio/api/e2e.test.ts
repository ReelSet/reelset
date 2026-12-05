import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import pino from 'pino'
import { afterEach, describe, expect, it } from 'vitest'
import { jobStateSchema } from '../contract/job'
import type { AuthorResult } from '../craft/engine/author/types'
import { runJob, type EncodeOutput, type ScriptResult, type Stages } from '../craft/engine/run'
import { SENTINEL, makeJob } from '../test/job-fixture'
import { createHandler } from './handler'
import { JobManager } from './jobs'

const TOKEN = 'e2e-token-value'
const cleanups: (() => void | Promise<void>)[] = []
afterEach(async () => {
  for (const c of cleanups.splice(0)) await c()
})

const gate = (over: Record<string, unknown> = {}) => ({
  ok: true,
  scenes: [],
  failing: [],
  fallbacks: [],
  fallbackCount: 0,
  fallbackBudgetExceeded: false,
  reasons: [],
  ...over,
})

const authored = (): AuthorResult =>
  ({
    plan: [],
    scenes: [],
    clipOf: {},
    gate: gate(),
    report: {
      stages: {},
      totalUsd: 0,
      calls: 0,
      scenes: 0,
      fallbacks: [],
      planAttempts: 1,
      compileRounds: 0,
      runtimeRounds: 0,
      gateFixed: [],
      reviewed: [],
      reverted: [],
      gateReasons: [],
      prompts: [],
    },
  }) as AuthorResult

const scripted = (): ScriptResult => ({
  script: { title: 'T', chapters: [], scenes: [], caption: '' },
  references: [],
  referenceLinks: [],
  urls: new Map(),
  facts: '',
  end: { name: 'T', subtitle: '' },
  gate: { ok: true, reasons: [], warnings: [] },
})

const encoded: EncodeOutput = {
  bytes: 11,
  durationSec: 90,
  width: 1080,
  height: 1920,
  crf: 24,
  posterBytes: 6,
}

function stages(over: Partial<Stages> = {}): Stages {
  return {
    script: async () => scripted(),
    voice: async () => ({
      timeline: { fps: 30, durationInFrames: 30, scenes: [] },
      engine: 'edge',
      fallbackUsed: false,
      seconds: 1,
      audioSeconds: 1,
      gpuUsd: 0,
    }),
    images: async () => ({ images: [], skipped: [], screenshot: 'off', captioned: 0 }),
    broll: async () => ({ clips: [], skipped: [] }),
    assemble: async () => ({
      reel: {
        title: 'T',
        sourceLabel: 's',
        endCardAt: 1,
        words: [],
        facts: '',
        images: [],
        clips: [],
      },
      writeData: async () => {},
      clips: {},
      warnings: [],
    }),
    author: async () => authored(),
    finalize: async () => ({ scenes: 0, usedClips: [] }),
    render: async () => {},
    encode: async (ctx) => {
      mkdirSync(join(ctx.jobDir, 'out'), { recursive: true })
      writeFileSync(join(ctx.jobDir, 'out', 'final.mp4'), 'VIDEO-BYTES')
      writeFileSync(join(ctx.jobDir, 'out', 'poster.jpg'), 'POSTER')
      return encoded
    },
    ...over,
  }
}

async function start(s: Stages, createLlm?: Parameters<typeof runJob>[1]['createLlm']) {
  const dir = mkdtempSync(join(tmpdir(), 'studio-e2e-'))
  const root = join(dir, 'jobs')
  const lines: string[] = []
  const logger = pino({ level: 'debug' }, { write: (chunk: string) => void lines.push(chunk) })
  const freeMemMb = async () => 4000
  const manager = new JobManager({
    root,
    freeMemMb,
    logger,
    run: ({ job, jobDir, signal }) =>
      runJob({ job, jobDir, signal }, { stages: s, logger, createLlm }),
  })
  const server: Server = createServer(
    createHandler({
      token: TOKEN,
      manager,
      logger,
      sample: async () => ({
        freeMemMb: await freeMemMb(),
        memTotalMb: 4000,
        memUsedMb: 0,
        swapUsedMb: 0,
        load1: 0,
      }),
      version: 'e2e',
    }),
  )
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  cleanups.push(async () => {
    server.closeAllConnections()
    await new Promise((resolve) => server.close(resolve))
    rmSync(dir, { recursive: true, force: true })
  })
  const call = (path: string, init: RequestInit = {}) =>
    fetch(`${base}${path}`, { ...init, headers: { authorization: `Bearer ${TOKEN}` } })
  const run = async (job = makeJob()) => {
    const res = await call('/render', { method: 'POST', body: JSON.stringify(job) })
    expect(res.status).toBe(202)
    for (let i = 0; i < 400; i++) {
      const text = await (await call(`/render/${job.jobId}`)).text()
      const body = JSON.parse(text) as { state: string }
      if (body.state !== 'running') return { body, text }
      await new Promise((r) => setTimeout(r, 5))
    }
    throw new Error('never finished')
  }
  return { call, run, lines, root }
}

const noLeak = (...texts: string[]) => {
  for (const t of texts) {
    expect(t).not.toContain('SENTINEL')
    expect(t).not.toContain(TOKEN)
  }
}

describe('box service, end to end', () => {
  it('runs a job to done: the state parses, the video streams, nothing leaks, DELETE cleans up', async () => {
    const seen: { jobJson: boolean } = { jobJson: false }
    const { run, call, lines, root } = await start(
      stages({
        author: async (ctx) => {
          seen.jobJson = existsSync(join(ctx.jobDir, 'job.json'))
          return authored()
        },
      }),
    )
    const { body, text } = await run()
    expect(jobStateSchema.parse(body)).toMatchObject({ state: 'done' })
    expect(seen.jobJson).toBe(true)
    noLeak(text, lines.join('\n'))
    const video = await call('/render/job-1/video')
    expect(await video.text()).toBe('VIDEO-BYTES')
    expect(existsSync(join(root, 'job-1', 'job.json'))).toBe(false)
    await call('/render/job-1', { method: 'DELETE' })
    expect(existsSync(join(root, 'job-1'))).toBe(false)
  })

  it('answers gated with the reasons when the script truth gate fails', async () => {
    const { run, lines } = await start(
      stages({
        script: async () => ({
          ...scripted(),
          gate: { ok: false, reasons: ['claims-match-facts'], warnings: [] },
        }),
      }),
    )
    const { body, text } = await run()
    expect(jobStateSchema.parse(body)).toMatchObject({
      state: 'gated',
      reasons: ['claims-match-facts'],
      report: { gateReasons: ['claims-match-facts'] },
    })
    noLeak(text, lines.join('\n'))
  })

  it('stops as gated with reason budget when the job budget is spent', async () => {
    const { run, lines } = await start(
      stages({
        author: async (ctx) => {
          const llm = ctx.makeLlm('shared system')
          for (let i = 0; i < 5; i++) await llm.callRole('writer', 'scene text')
          return authored()
        },
      }),
      (opts) => ({
        callRole: async (role) => {
          opts.meter.check(role)
          opts.meter.add({
            role,
            model: 'deepseek-flash',
            input: 10,
            output: 10,
            cacheRead: 0,
            cacheWrite: 0,
            usd: 0.4,
          })
          return {
            text: 'ok',
            usd: 0.4,
            usage: { input: 10, output: 10, cacheRead: 0, cacheWrite: 0 },
            stop: 'end_turn',
            attempts: 1,
          }
        },
      }),
    )
    const { body, text } = await run()
    expect(body).toMatchObject({ state: 'gated', reasons: ['budget'] })
    const state = jobStateSchema.parse(body)
    expect(state.report?.llm[0]).toMatchObject({ role: 'writer', calls: 3 })
    expect(state.report?.totalUsd).toBeCloseTo(1.2)
    noLeak(text, lines.join('\n'))
  })

  it('fails with a stage reason and leaks no prompt text from an error message', async () => {
    const window = makeJob().prompts.guide.content as string
    const { run, lines } = await start(
      stages({
        voice: async () => {
          throw new Error(`could not voice: ${window}`)
        },
      }),
    )
    const { body, text } = await run()
    expect(body).toMatchObject({ state: 'failed', reasons: ['voice:Error'] })
    expect(SENTINEL).toContain('SENTINEL')
    noLeak(text, lines.join('\n'))
  })
})
