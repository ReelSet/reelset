import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Queue } from './queue.js'
import { runInSlot } from './slot.js'

beforeEach(() => vi.useFakeTimers())
afterEach(() => vi.useRealTimers())

describe('runInSlot', () => {
  it('recycles the browser and cleans up before the next waiter starts', async () => {
    const queue = new Queue(1)
    const events: string[] = []
    const first = runInSlot(queue, {
      timeoutMs: 1000,
      graceMs: 10,
      work: () => new Promise<string>(() => undefined),
      recycle: async () => {
        await new Promise((r) => setTimeout(r, 20))
        events.push('recycle')
      },
      cleanup: async () => {
        events.push('cleanup')
      },
    })
    const firstErr = first.catch((e) => e)
    const second = queue.run(async () => {
      events.push('second-start')
      return 'ok'
    })
    await vi.advanceTimersByTimeAsync(1000)
    await vi.advanceTimersByTimeAsync(10)
    await vi.advanceTimersByTimeAsync(20)
    expect(await second).toBe('ok')
    expect((await firstErr).code).toBe('timeout')
    expect(events).toEqual(['recycle', 'cleanup', 'second-start'])
  })

  it('still removes the partial output when recycling fails', async () => {
    const queue = new Queue(1)
    const cleanup = vi.fn(async () => undefined)
    const p = runInSlot(queue, {
      timeoutMs: 100,
      graceMs: 10,
      work: () => new Promise<string>(() => undefined),
      recycle: async () => {
        throw new Error('stop failed')
      },
      cleanup,
    }).catch((e) => e)
    await vi.advanceTimersByTimeAsync(110)
    expect((await p).message).toBe('stop failed')
    expect(cleanup).toHaveBeenCalledOnce()
    expect(queue.active).toBe(0)
  })

  it('does not recycle on success or on ordinary errors', async () => {
    const queue = new Queue(1)
    const recycle = vi.fn(async () => undefined)
    const cleanup = vi.fn(async () => undefined)
    const base = { timeoutMs: 1000, recycle, cleanup }
    expect(await runInSlot(queue, { ...base, work: async () => 1 })).toBe(1)
    await expect(
      runInSlot(queue, {
        ...base,
        work: async () => {
          throw new Error('boom')
        },
      }),
    ).rejects.toThrow('boom')
    expect(recycle).not.toHaveBeenCalled()
    expect(cleanup).not.toHaveBeenCalled()
    expect(queue.active).toBe(0)
  })
})
