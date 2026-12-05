import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DeadlineError, withDeadline } from './deadline.js'

beforeEach(() => vi.useFakeTimers())
afterEach(() => vi.useRealTimers())

describe('withDeadline', () => {
  it('returns the result and clears the timer when work finishes in time', async () => {
    const out = await withDeadline(1000, async () => 'ok')
    expect(out).toBe('ok')
    expect(vi.getTimerCount()).toBe(0)
  })

  it('aborts the signal at the deadline, waits for the work to stop, then throws', async () => {
    let aborted = false
    const p = withDeadline(
      1000,
      (signal) =>
        new Promise<string>((_, reject) => {
          signal.addEventListener('abort', () => {
            aborted = true
            setTimeout(() => reject(new Error('cancelled')), 50)
          })
        }),
      { graceMs: 5000 },
    )
    const caught = p.catch((e) => e)
    await vi.advanceTimersByTimeAsync(999)
    expect(aborted).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    expect(aborted).toBe(true)
    await vi.advanceTimersByTimeAsync(50)
    const err = await caught
    expect(err).toBeInstanceOf(DeadlineError)
    expect(err.code).toBe('timeout')
  })

  it('stops waiting after the grace period when the work ignores the abort', async () => {
    const caught = withDeadline(1000, () => new Promise<void>(() => undefined), {
      graceMs: 200,
    }).catch((e) => e)
    await vi.advanceTimersByTimeAsync(1200)
    expect(await caught).toBeInstanceOf(DeadlineError)
  })

  it('passes through errors the work throws before the deadline', async () => {
    await expect(
      withDeadline(1000, async () => {
        throw new Error('boom')
      }),
    ).rejects.toThrow('boom')
  })
})
