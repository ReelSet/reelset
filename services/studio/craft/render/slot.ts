import { withDeadline } from './deadline.js'
import { CodedError } from './errors.js'
import type { Queue } from './queue.js'

export interface SlotOpts<T> {
  timeoutMs: number
  work: (signal: AbortSignal) => Promise<T>
  recycle: () => Promise<void>
  cleanup: () => Promise<void>
  onTimeout?: () => void
  graceMs?: number
}

/**
 * Runs `work` in a queue slot under a whole-job deadline. On timeout the browser is recycled and the
 * partial output removed before the slot is released, so the next waiter never shares Chrome with a
 * job that is being torn down.
 */
export function runInSlot<T>(queue: Queue, o: SlotOpts<T>): Promise<T> {
  return queue.run(async () => {
    try {
      return await withDeadline(o.timeoutMs, o.work, { graceMs: o.graceMs })
    } catch (err) {
      if (err instanceof CodedError && err.code === 'timeout') {
        o.onTimeout?.()
        try {
          await o.recycle()
        } finally {
          await o.cleanup()
        }
      }
      throw err
    }
  })
}
