import { CodedError } from './errors.js'

export class DeadlineError extends CodedError {
  constructor(ms: number) {
    super('timeout', `timed out after ${Math.round(ms / 1000)}s`, 504, { ms })
  }
}

/**
 * Runs `work` with a hard deadline for the whole job (not per frame). At the deadline the signal is
 * aborted so the work can cancel; we then wait up to `graceMs` for it to stop before failing, so the
 * caller's slot is not handed to the next job while Chrome is still rendering.
 */
export async function withDeadline<T>(
  ms: number,
  work: (signal: AbortSignal) => Promise<T>,
  opts: { graceMs?: number } = {},
): Promise<T> {
  const graceMs = opts.graceMs ?? 30_000
  const ctl = new AbortController()
  const running = work(ctl.signal)
  let timer: ReturnType<typeof setTimeout> | undefined
  let grace: ReturnType<typeof setTimeout> | undefined
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      ctl.abort()
      const settled = running.then(
        () => undefined,
        () => undefined,
      )
      const cap = new Promise<void>((resolve) => {
        grace = setTimeout(resolve, graceMs)
      })
      void Promise.race([settled, cap]).then(() => reject(new DeadlineError(ms)))
    }, ms)
  })
  try {
    const guarded = running.then(
      (v) => {
        if (ctl.signal.aborted) throw new DeadlineError(ms)
        return v
      },
      (e) => {
        throw ctl.signal.aborted ? new DeadlineError(ms) : e
      },
    )
    return await Promise.race([guarded, deadline])
  } finally {
    clearTimeout(timer)
    clearTimeout(grace)
    running.catch(() => undefined)
  }
}
