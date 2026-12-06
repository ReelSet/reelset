import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import pino from 'pino'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { jobStateSchema, type Report } from '../contract/job'
import type { RunOutcome } from '../craft/engine/run'
import { SENTINEL, makeJob } from '../test/job-fixture'
import { JobManager, type RunFn } from './jobs'
import { parseJobPayload } from './payload'

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>((r) => {
    resolve = r
  })
  return { promise, resolve }
}

const roots: string[] = []
const newRoot = () => {
  const dir = mkdtempSync(join(tmpdir(), 'studio-jobs-'))
  roots.push(dir)
  return join(dir, 'jobs')
}
afterEach(() => {
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true })
})

const job = (id = 'job-1') => {
  const parsed = parseJobPayload(makeJob({ jobId: id }))
  if (!parsed.ok) throw new Error(parsed.issues.join())
  return parsed.job
}

const report = (id = 'job-1'): Report => ({
  jobId: id,
  itemId: 'item-1',
  pipeline: 'studio-craft',
  profile: 'craft-ds@1',
  promptSet: 'a'.repeat(64),
  kitVersion: 1,
  prompts: [],
  stages: [],
  llm: [],
  totalUsd: 0.2,
  fallbacks: [],
  gateReasons: [],
  warnings: [],
  pexelsCredits: [],
  references: [],
})

const doneRun =
  (extra?: (dir: string) => void): RunFn =>
  async ({ job: j, jobDir }) => {
    mkdirSync(join(jobDir, 'out'), { recursive: true })
    mkdirSync(join(jobDir, 'src'), { recursive: true })
    writeFileSync(join(jobDir, 'out', 'final.mp4'), 'video-bytes')
    writeFileSync(join(jobDir, 'out', 'poster.jpg'), 'poster-bytes')
    writeFileSync(join(jobDir, 'out', 'reel.mp4'), 'intermediate')
    extra?.(jobDir)
    return {
      state: 'done',
      report: report(j.jobId),
      video: join(jobDir, 'out', 'final.mp4'),
      poster: join(jobDir, 'out', 'poster.jpg'),
    }
  }

function manager(
  root: string,
  run: RunFn,
  over: Partial<ConstructorParameters<typeof JobManager>[0]> = {},
) {
  let clock = 1_000_000
  const m = new JobManager({
    root,
    run,
    freeMemMb: async () => 3000,
    logger: pino({ level: 'silent' }),
    now: () => clock,
    ...over,
  })
  return { m, tick: (ms: number) => (clock += ms) }
}

const settle = async (m: JobManager, id = 'job-1') => {
  for (let i = 0; i < 200; i++) {
    if (m.state(id).state !== 'running') return m.state(id)
    await new Promise((r) => setTimeout(r, 5))
  }
  throw new Error('the job never finished')
}

describe('JobManager.submit', () => {
  it('starts the job in a private dir that holds the payload, and takes the lock', async () => {
    const root = newRoot()
    let seenMode = 0
    let seenJobFile = ''
    const gate = deferred()
    const { m } = manager(root, async (input) => {
      seenMode = statSync(input.jobDir).mode & 0o777
      seenJobFile = readFileSync(join(input.jobDir, 'job.json'), 'utf8')
      await gate.promise
      return { state: 'failed', reasons: ['x'], report: null }
    })
    const res = await m.submit(job())
    expect(res).toEqual({ status: 202, body: { state: 'running' } })
    expect(m.running()).toBe('job-1')
    await new Promise((r) => setTimeout(r, 20))
    expect(seenMode).toBe(0o700)
    expect(seenJobFile).toContain('SENTINEL')
    expect(statSync(join(root, 'job-1', 'job.json')).mode & 0o777).toBe(0o600)
    gate.resolve()
    await settle(m)
    expect(m.running()).toBeNull()
  })

  it('answers 409 in_progress for a repeat of the running job and 429 busy for another', async () => {
    const gate = deferred()
    const { m } = manager(newRoot(), async () => {
      await gate.promise
      return { state: 'failed', reasons: ['x'], report: null }
    })
    await m.submit(job('job-1'))
    expect(await m.submit(job('job-1'))).toEqual({ status: 409, body: { error: 'in_progress' } })
    expect(await m.submit(job('job-2'))).toEqual({ status: 429, body: { error: 'busy' } })
    gate.resolve()
    await settle(m)
    expect((await m.submit(job('job-2'))).status).toBe(202)
  })

  it('refuses with 429 busy when free memory is under the floor, and creates nothing', async () => {
    const root = newRoot()
    const run = vi.fn<RunFn>()
    const { m } = manager(root, run, { freeMemMb: async () => 999, minFreeMb: 1000 })
    expect(await m.submit(job())).toEqual({ status: 429, body: { error: 'busy' } })
    expect(run).not.toHaveBeenCalled()
    expect(m.running()).toBeNull()
    expect(existsSync(join(root, 'job-1'))).toBe(false)
  })

  it('accepts at exactly the floor and honours a different floor', async () => {
    const { m } = manager(newRoot(), doneRun(), { freeMemMb: async () => 1000, minFreeMb: 1000 })
    expect((await m.submit(job())).status).toBe(202)
    await settle(m)
    const tight = manager(newRoot(), doneRun(), { freeMemMb: async () => 1200, minFreeMb: 1500 })
    expect((await tight.m.submit(job())).status).toBe(429)
  })

  it('lets only one of two simultaneous submits through', async () => {
    const gate = deferred()
    const { m } = manager(newRoot(), async () => {
      await gate.promise
      return { state: 'failed', reasons: ['x'], report: null }
    })
    const [a, b] = await Promise.all([m.submit(job('job-1')), m.submit(job('job-2'))])
    expect([a.status, b.status].sort()).toEqual([202, 429])
    gate.resolve()
  })

  it('does not run a finished job again but answers with its state', async () => {
    const run = vi.fn(doneRun())
    const { m } = manager(newRoot(), run)
    await m.submit(job())
    await settle(m)
    expect(await m.submit(job())).toEqual({ status: 202, body: { state: 'done' } })
    expect(run).toHaveBeenCalledTimes(1)
  })
})

describe('job outcomes', () => {
  it('done: keeps the video and poster, drops the prompts and the rest of the project', async () => {
    const root = newRoot()
    const { m } = manager(root, doneRun())
    await m.submit(job())
    const state = await settle(m)
    expect(jobStateSchema.parse(state)).toEqual(state)
    expect(state.state).toBe('done')
    expect(state.report?.jobId).toBe('job-1')
    const dir = join(root, 'job-1')
    expect(existsSync(join(dir, 'job.json'))).toBe(false)
    expect(existsSync(join(dir, 'src'))).toBe(false)
    expect(readdirSync(join(dir, 'out')).sort()).toEqual(['final.mp4', 'poster.jpg'])
    const video = m.file('job-1', 'video')
    expect(video).toEqual({ path: join(dir, 'out', 'final.mp4'), bytes: 11 })
    expect(m.file('job-1', 'poster')?.bytes).toBe(12)
    expect(statSync(dir).mode & 0o777).toBe(0o700)
  })

  it('done: keeps trace.json next to the video and serves it as a file', async () => {
    const root = newRoot()
    const { m } = manager(
      root,
      doneRun((dir) => writeFileSync(join(dir, 'trace.json'), '{"v":1}')),
    )
    await m.submit(job())
    await settle(m)
    const dir = join(root, 'job-1')
    expect(readdirSync(dir).sort()).toEqual(['out', 'result.json', 'trace.json'])
    expect(m.file('job-1', 'trace')).toEqual({ path: join(dir, 'trace.json'), bytes: 7 })
  })

  it('done: a job without a trace has none to serve', async () => {
    const root = newRoot()
    const { m } = manager(root, doneRun())
    await m.submit(job())
    await settle(m)
    expect(m.file('job-1', 'trace')).toBeNull()
    expect(m.file('job-1', 'video')).not.toBeNull()
  })

  it('gated: carries the reasons and the report, and removes the dir at once', async () => {
    const root = newRoot()
    const { m } = manager(root, async () => ({
      state: 'gated',
      reasons: ['citations', 'budget'],
      report: report(),
    }))
    await m.submit(job())
    const state = await settle(m)
    expect(state).toEqual({ state: 'gated', reasons: ['citations', 'budget'], report: report() })
    expect(existsSync(join(root, 'job-1'))).toBe(false)
    expect(m.file('job-1', 'video')).toBeNull()
  })

  it('failed: carries the reasons and removes the dir', async () => {
    const root = newRoot()
    const { m } = manager(root, async () => ({
      state: 'failed',
      reasons: ['author:Error'],
      report: null,
    }))
    await m.submit(job())
    const state = await settle(m)
    expect(state).toEqual({ state: 'failed', reasons: ['author:Error'] })
    expect(existsSync(join(root, 'job-1'))).toBe(false)
  })

  it('fails with a reason when the runner throws, never echoing its message', async () => {
    const { m } = manager(newRoot(), async () => {
      throw new Error(`boom ${SENTINEL}`)
    })
    await m.submit(job())
    const state = await settle(m)
    expect(state).toEqual({ state: 'failed', reasons: ['crashed'] })
    expect(m.running()).toBeNull()
  })

  it('fails the same way when the runner throws before it returns a promise', async () => {
    const { m } = manager(newRoot(), (() => {
      throw new Error('sync boom')
    }) as unknown as RunFn)
    await m.submit(job())
    expect(await settle(m)).toEqual({ state: 'failed', reasons: ['crashed'] })
    expect(m.running()).toBeNull()
  })

  it('fails when a done job has no video', async () => {
    const { m } = manager(newRoot(), async ({ job: j }) => ({
      state: 'done' as const,
      report: report(j.jobId),
      video: '/nope/final.mp4',
      poster: '/nope/poster.jpg',
    }))
    await m.submit(job())
    expect(await settle(m)).toEqual({ state: 'failed', reasons: ['output:missing'] })
  })

  it('fails the job and frees the lock when keeping the output throws', async () => {
    const unhandled = vi.fn()
    process.on('unhandledRejection', unhandled)
    try {
      const { m } = manager(
        newRoot(),
        doneRun((dir) => mkdirSync(join(dir, 'result.json'))),
      )
      await m.submit(job())
      const state = await settle(m)
      expect(state).toEqual({ state: 'failed', reasons: ['output:error'] })
      expect(m.running()).toBeNull()
      expect(m.file('job-1', 'video')).toBeNull()
      await new Promise((r) => setTimeout(r, 20))
      expect(unhandled).not.toHaveBeenCalled()
      await m.remove('job-1')
    } finally {
      process.off('unhandledRejection', unhandled)
    }
  })

  it('reports an unknown job as absent', () => {
    const { m } = manager(newRoot(), doneRun())
    expect(m.state('nope')).toEqual({ state: 'absent' })
    expect(m.file('nope', 'video')).toBeNull()
  })
})

describe('JobManager.remove', () => {
  it('deletes a finished job and its dir, and is safe to repeat', async () => {
    const root = newRoot()
    const { m } = manager(root, doneRun())
    await m.submit(job())
    await settle(m)
    await m.remove('job-1')
    expect(existsSync(join(root, 'job-1'))).toBe(false)
    expect(m.state('job-1')).toEqual({ state: 'absent' })
    await expect(m.remove('job-1')).resolves.toBeUndefined()
  })

  it('aborts a running job, removes its dir and frees the lock once it stops', async () => {
    const root = newRoot()
    let aborted = false
    const { m } = manager(root, async ({ signal }) => {
      await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve()))
      aborted = true
      return { state: 'failed', reasons: ['aborted'], report: null }
    })
    await m.submit(job())
    await new Promise((r) => setTimeout(r, 10))
    await m.remove('job-1')
    expect(aborted).toBe(true)
    expect(existsSync(join(root, 'job-1'))).toBe(false)
    expect(m.state('job-1')).toEqual({ state: 'absent' })
    expect(m.running()).toBeNull()
  })

  it('frees the lock after the grace period even if the runner ignores the abort', async () => {
    const { m } = manager(newRoot(), () => new Promise<RunOutcome>(() => {}), { abortGraceMs: 20 })
    await m.submit(job())
    await m.remove('job-1')
    expect(m.running()).toBeNull()
  })

  it('refuses an id that is not a safe file name', async () => {
    const root = newRoot()
    mkdirSync(join(root, '..', 'victim'), { recursive: true })
    const { m } = manager(root, doneRun())
    await m.remove('../victim')
    expect(existsSync(join(root, '..', 'victim'))).toBe(true)
    expect(m.state('../victim')).toEqual({ state: 'absent' })
  })
})

describe('job timeout', () => {
  it('stops the job, marks it failed with timeout and removes the dir', async () => {
    const root = newRoot()
    const { m } = manager(
      root,
      async ({ signal }) => {
        await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve()))
        return { state: 'failed', reasons: ['aborted'], report: null }
      },
      { jobTimeoutMs: 30 },
    )
    await m.submit(job())
    const state = await settle(m)
    expect(state).toEqual({ state: 'failed', reasons: ['timeout'] })
    expect(existsSync(join(root, 'job-1'))).toBe(false)
    expect(m.running()).toBeNull()
  })

  it('uses 35 minutes by default', () => {
    const { m } = manager(newRoot(), doneRun())
    expect(m.config.jobTimeoutMs).toBe(35 * 60_000)
    expect(m.config.retainMs).toBe(6 * 60 * 60_000)
    expect(m.config.minFreeMb).toBe(1000)
  })
})

describe('JobManager.sweep', () => {
  it('removes finished jobs six hours after they finished, and keeps younger ones', async () => {
    const root = newRoot()
    const { m, tick } = manager(root, doneRun())
    await m.submit(job('job-1'))
    await settle(m, 'job-1')
    tick(5 * 60 * 60_000)
    await m.submit(job('job-2'))
    await settle(m, 'job-2')
    tick(61 * 60_000)
    await m.sweep()
    expect(m.state('job-1')).toEqual({ state: 'absent' })
    expect(existsSync(join(root, 'job-1'))).toBe(false)
    expect(m.state('job-2').state).toBe('done')
    expect(existsSync(join(root, 'job-2', 'out', 'final.mp4'))).toBe(true)
  })

  it('removes orphan dirs that nothing tracks once they are old', async () => {
    const root = newRoot()
    const { m } = manager(root, doneRun(), { now: () => Date.now() })
    mkdirSync(join(root, 'old'), { recursive: true })
    mkdirSync(join(root, 'fresh'), { recursive: true })
    const old = new Date(Date.now() - 7 * 60 * 60_000)
    utimesSync(join(root, 'old'), old, old)
    await m.sweep()
    expect(existsSync(join(root, 'old'))).toBe(false)
    expect(existsSync(join(root, 'fresh'))).toBe(true)
  })

  it('does not touch the dir of a running job', async () => {
    const root = newRoot()
    const gate = deferred()
    const { m, tick } = manager(
      root,
      async () => {
        await gate.promise
        return { state: 'failed', reasons: ['x'], report: null }
      },
      { jobTimeoutMs: 99 * 60 * 60_000 },
    )
    await m.submit(job())
    await new Promise((r) => setTimeout(r, 10))
    tick(10 * 60 * 60_000)
    await m.sweep()
    expect(existsSync(join(root, 'job-1'))).toBe(true)
    gate.resolve()
  })
})

describe('JobManager.recover', () => {
  it('drops dirs of interrupted jobs and takes finished ones back', async () => {
    const root = newRoot()
    const first = manager(root, doneRun())
    await first.m.submit(job('job-1'))
    await settle(first.m, 'job-1')
    mkdirSync(join(root, 'job-9', 'src'), { recursive: true })
    writeFileSync(join(root, 'job-9', 'job.json'), SENTINEL)

    const second = manager(root, doneRun())
    await second.m.recover()
    expect(existsSync(join(root, 'job-9'))).toBe(false)
    const state = second.m.state('job-1')
    expect(state.state).toBe('done')
    expect(state.report?.jobId).toBe('job-1')
    expect(second.m.file('job-1', 'video')?.bytes).toBe(11)
  })

  it('takes the trace of a finished job back too', async () => {
    const root = newRoot()
    const first = manager(
      root,
      doneRun((dir) => writeFileSync(join(dir, 'trace.json'), '{"v":1}')),
    )
    await first.m.submit(job('job-1'))
    await settle(first.m, 'job-1')
    const second = manager(root, doneRun())
    await second.m.recover()
    expect(second.m.file('job-1', 'trace')?.bytes).toBe(7)
  })
})
