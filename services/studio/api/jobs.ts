import { chmod, mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Logger } from 'pino'
import { reportSchema, type JobState, type Report } from '../contract/job'
import { TRACE_FILE } from '../contract/trace'
import type { RunJob, RunOutcome } from '../craft/engine/run'
import { SAFE_ID } from './payload'

const MINUTE = 60_000
const VIDEO = join('out', 'final.mp4')
const POSTER = join('out', 'poster.jpg')
const RESULT = 'result.json'
const KEEP = new Set(['out', RESULT, TRACE_FILE])

type Bytes = { video: number; poster: number; trace?: number }

export type RunFn = (input: {
  job: RunJob
  jobDir: string
  signal: AbortSignal
}) => Promise<RunOutcome>

export type JobManagerOptions = {
  /** Where job dirs live: one folder per job id. */
  root: string
  run: RunFn
  freeMemMb: () => Promise<number>
  logger: Logger
  /** Refuse a new job under this much free memory. */
  minFreeMb?: number
  jobTimeoutMs?: number
  /** How long a finished job is kept before the sweeper removes it. */
  retainMs?: number
  /** After an abort, how long to wait for the runner before the lock is released anyway. */
  abortGraceMs?: number
  now?: () => number
}

export type SubmitResult =
  | { status: 202; body: { state: JobState['state'] } }
  | { status: 409; body: { error: 'in_progress' } }
  | { status: 429; body: { error: 'busy' } }

type Ended = {
  state: JobState['state']
  reasons?: string[]
  report?: Report
  bytes?: Bytes
}

type Entry = {
  jobId: string
  dir: string
  itemId: string
  state: JobState['state']
  reasons?: string[]
  report?: Report
  finishedAt: number | null
  controller: AbortController
  timedOut: boolean
  removed: boolean
  done: Promise<void>
  bytes?: Bytes
}

/**
 * Runs one render job at a time. The lock is in this process, so the research service that shares
 * the box can ask `running()` and only work inside a job. Job dirs are private (mode 700) and hold
 * the job payload while it runs; finished jobs keep only their video and poster.
 */
export class JobManager {
  private readonly entries = new Map<string, Entry>()
  private holder: string | null = null
  private readonly now: () => number
  readonly config: Required<
    Pick<JobManagerOptions, 'minFreeMb' | 'jobTimeoutMs' | 'retainMs' | 'abortGraceMs'>
  > & {
    root: string
  }

  constructor(private readonly opts: JobManagerOptions) {
    this.now = opts.now ?? Date.now
    this.config = {
      root: opts.root,
      minFreeMb: opts.minFreeMb ?? 1000,
      jobTimeoutMs: opts.jobTimeoutMs ?? 35 * MINUTE,
      retainMs: opts.retainMs ?? 6 * 60 * MINUTE,
      abortGraceMs: opts.abortGraceMs ?? 15_000,
    }
  }

  /** The id of the job that holds the lock, or null. */
  running(): string | null {
    return this.holder
  }

  async submit(job: RunJob): Promise<SubmitResult> {
    const { jobId } = job
    if (!SAFE_ID.test(jobId)) throw new Error('unsafe job id')
    const log = this.opts.logger.child({ jobId, itemId: job.itemId, pipeline: 'studio-craft' })
    const existing = this.entries.get(jobId)
    if (existing) {
      if (existing.state === 'running') return { status: 409, body: { error: 'in_progress' } }
      log.info({ state: existing.state }, 'job submitted again, answering with its state')
      return { status: 202, body: { state: existing.state } }
    }
    if (this.holder) {
      log.info({ holder: this.holder }, 'busy: another job is running')
      return { status: 429, body: { error: 'busy' } }
    }

    this.holder = jobId
    const entry: Entry = {
      jobId,
      itemId: job.itemId,
      dir: join(this.config.root, jobId),
      state: 'running',
      finishedAt: null,
      controller: new AbortController(),
      timedOut: false,
      removed: false,
      done: Promise.resolve(),
    }
    this.entries.set(jobId, entry)
    try {
      const freeMb = await this.opts.freeMemMb()
      if (freeMb < this.config.minFreeMb) {
        log.warn({ freeMb, minFreeMb: this.config.minFreeMb }, 'busy: not enough free memory')
        this.entries.delete(jobId)
        this.holder = null
        return { status: 429, body: { error: 'busy' } }
      }
      await rm(entry.dir, { recursive: true, force: true })
      await mkdir(this.config.root, { recursive: true })
      await mkdir(entry.dir, { mode: 0o700 })
      await chmod(entry.dir, 0o700)
      await writeFile(join(entry.dir, 'job.json'), JSON.stringify(job), { mode: 0o600 })
    } catch (err) {
      this.entries.delete(jobId)
      this.holder = null
      await rm(entry.dir, { recursive: true, force: true }).catch(() => {})
      throw err
    }
    log.info({ timeoutMs: this.config.jobTimeoutMs }, 'job accepted')
    entry.done = this.execute(entry, job, log).catch((err: unknown) => {
      log.error({ errName: err instanceof Error ? err.name : 'Error' }, 'job bookkeeping failed')
      entry.state = 'failed'
      entry.reasons = ['output:error']
      entry.finishedAt = this.now()
    })
    return { status: 202, body: { state: 'running' } }
  }

  private async execute(entry: Entry, job: RunJob, log: Logger): Promise<void> {
    const { signal } = entry.controller
    const timer = setTimeout(() => {
      entry.timedOut = true
      entry.controller.abort()
    }, this.config.jobTimeoutMs)
    timer.unref()
    const started = this.now()

    const grace = new Promise<'grace'>((resolve) => {
      signal.addEventListener(
        'abort',
        () => setTimeout(() => resolve('grace'), this.config.abortGraceMs).unref(),
        { once: true },
      )
    })
    const ran = (async () => this.opts.run({ job, jobDir: entry.dir, signal }))().catch(
      (err: unknown) => {
        log.error({ errName: err instanceof Error ? err.name : 'Error' }, 'job runner crashed')
        return 'crashed' as const
      },
    )
    const result = await Promise.race([ran, grace])
    clearTimeout(timer)

    try {
      if (entry.removed) return
      let end: Ended
      try {
        if (entry.timedOut) end = await this.discard(entry, 'failed', ['timeout'])
        else if (result === 'crashed' || result === 'grace') {
          end = await this.discard(entry, 'failed', ['crashed'])
        } else end = await this.settle(entry, result)
      } catch (err) {
        log.error({ errName: err instanceof Error ? err.name : 'Error' }, 'settling the job failed')
        end = await this.discard(entry, 'failed', ['output:error'])
      }
      // the lock and the state change together, after every file operation has finished
      this.holder = null
      entry.state = end.state
      entry.reasons = end.reasons
      entry.report = end.report
      entry.bytes = end.bytes
      entry.finishedAt = this.now()
      log.info(
        { state: entry.state, reasons: entry.reasons, ms: this.now() - started },
        'job finished',
      )
    } finally {
      if (this.holder === entry.jobId) this.holder = null
    }
  }

  private async settle(entry: Entry, outcome: RunOutcome): Promise<Ended> {
    if (outcome.state !== 'done') {
      return this.discard(entry, outcome.state, outcome.reasons, outcome.report ?? undefined)
    }
    const sizes = await Promise.all(
      [VIDEO, POSTER, TRACE_FILE].map((rel) =>
        stat(join(entry.dir, rel)).then(
          (s) => (s.isFile() ? s.size : null),
          () => null,
        ),
      ),
    )
    const [video, poster, trace] = sizes
    if (!video || !poster) return this.discard(entry, 'failed', ['output:missing'])
    await this.keepOutput(entry, outcome.report)
    return {
      state: 'done',
      report: outcome.report,
      bytes: { video, poster, ...(trace ? { trace } : {}) },
    }
  }

  /** A job that will not be fetched: delete everything it left. */
  private async discard(
    entry: Entry,
    state: 'failed' | 'gated',
    reasons: string[],
    report?: Report,
  ): Promise<Ended> {
    await rm(entry.dir, { recursive: true, force: true }).catch(() => {})
    return { state, reasons, report }
  }

  /** A done job keeps its video, poster and trace until they are fetched and deleted, or swept. */
  private async keepOutput(entry: Entry, report: Report): Promise<void> {
    for (const name of await readdir(entry.dir)) {
      if (!KEEP.has(name)) await rm(join(entry.dir, name), { recursive: true, force: true })
    }
    for (const name of await readdir(join(entry.dir, 'out'))) {
      if (name !== 'final.mp4' && name !== 'poster.jpg') {
        await rm(join(entry.dir, 'out', name), { recursive: true, force: true })
      }
    }
    await writeFile(join(entry.dir, RESULT), JSON.stringify({ report, finishedAt: this.now() }), {
      mode: 0o600,
    })
  }

  state(jobId: string): JobState {
    const e = this.entries.get(jobId)
    if (!e) return { state: 'absent' }
    return {
      state: e.state,
      ...(e.reasons ? { reasons: e.reasons } : {}),
      ...(e.report ? { report: e.report } : {}),
    }
  }

  file(jobId: string, kind: 'video' | 'poster' | 'trace'): { path: string; bytes: number } | null {
    const e = this.entries.get(jobId)
    if (!e || e.state !== 'done' || !e.bytes) return null
    const bytes = e.bytes[kind]
    if (!bytes) return null
    const rel = kind === 'video' ? VIDEO : kind === 'poster' ? POSTER : TRACE_FILE
    return { path: join(e.dir, rel), bytes }
  }

  async remove(jobId: string): Promise<void> {
    if (!SAFE_ID.test(jobId)) return
    const e = this.entries.get(jobId)
    if (e) {
      e.removed = true
      if (e.state === 'running') {
        this.opts.logger.info({ jobId }, 'job deleted while running, aborting')
        e.controller.abort()
        await e.done
      }
      this.entries.delete(jobId)
    }
    await rm(join(this.config.root, jobId), { recursive: true, force: true })
  }

  /** Removes finished jobs past their retention and old dirs nothing tracks. */
  async sweep(): Promise<void> {
    const now = this.now()
    for (const e of [...this.entries.values()]) {
      if (
        e.state !== 'running' &&
        e.finishedAt !== null &&
        now - e.finishedAt > this.config.retainMs
      ) {
        this.opts.logger.info({ jobId: e.jobId, state: e.state }, 'sweeping a job nobody fetched')
        await this.remove(e.jobId)
      }
    }
    let names: string[]
    try {
      names = await readdir(this.config.root)
    } catch {
      return
    }
    for (const name of names) {
      if (!SAFE_ID.test(name) || this.entries.has(name)) continue
      const info = await stat(join(this.config.root, name)).catch(() => null)
      if (info && now - info.mtimeMs > this.config.retainMs) {
        this.opts.logger.info({ jobId: name }, 'sweeping an orphan job dir')
        await rm(join(this.config.root, name), { recursive: true, force: true })
      }
    }
  }

  /** After a restart: dirs of interrupted jobs go, finished jobs that still have a video come back. */
  async recover(): Promise<void> {
    let names: string[]
    try {
      names = await readdir(this.config.root)
    } catch {
      return
    }
    for (const name of names) {
      const dir = join(this.config.root, name)
      if (!SAFE_ID.test(name) || this.entries.has(name)) continue
      const kept = await this.rehydrate(name, dir)
      if (!kept) await rm(dir, { recursive: true, force: true })
    }
  }

  private async rehydrate(jobId: string, dir: string): Promise<boolean> {
    try {
      const raw = JSON.parse(await readFile(join(dir, RESULT), 'utf8')) as {
        report?: unknown
        finishedAt?: unknown
      }
      const report = reportSchema.parse(raw.report)
      const finishedAt = typeof raw.finishedAt === 'number' ? raw.finishedAt : this.now()
      const [video, poster] = await Promise.all([stat(join(dir, VIDEO)), stat(join(dir, POSTER))])
      const trace = await stat(join(dir, TRACE_FILE)).then(
        (s) => (s.isFile() ? s.size : 0),
        () => 0,
      )
      this.entries.set(jobId, {
        jobId,
        itemId: report.itemId,
        dir,
        state: 'done',
        report,
        finishedAt,
        controller: new AbortController(),
        timedOut: false,
        removed: false,
        done: Promise.resolve(),
        bytes: { video: video.size, poster: poster.size, ...(trace ? { trace } : {}) },
      })
      return true
    } catch {
      return false
    }
  }

  startSweeper(intervalMs = 10 * MINUTE): () => void {
    const timer = setInterval(() => {
      this.sweep().catch((err: unknown) => {
        this.opts.logger.error(
          { errName: err instanceof Error ? err.name : 'Error' },
          'sweep failed',
        )
      })
    }, intervalMs)
    timer.unref()
    return () => clearInterval(timer)
  }
}
