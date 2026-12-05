import type { AlertInput } from '@reelset/core'
import { describe, expect, it } from 'vitest'
import {
  attemptBucket,
  checkStudioAlerts,
  craftAttemptsOf,
  studioCapExceeded,
  studioJobEstimateUsd,
  summarizeAttempts,
  type CraftAttemptRow,
} from './alerts'
import { silentLog } from './testing'

const now = new Date('2026-12-05T12:00:00Z')
const minutesAgo = (m: number) => new Date(now.getTime() - m * 60_000)

const shipped = (finished = minutesAgo(5), attempts: unknown[] = []): CraftAttemptRow => ({
  status: 'done',
  error: null,
  pipeline: 'studio-craft',
  meta: { attempts },
  finishedAt: finished,
})
const attempt = (n: number, reason: string, ago = 5, reasons: string[] = []) => ({
  n,
  reason,
  reasons,
  at: minutesAgo(ago).toISOString(),
})
/** A craft row that is still being retried: its failed attempts live in the meta only. */
const retrying = (...attempts: ReturnType<typeof attempt>[]): CraftAttemptRow => ({
  status: 'queued',
  error: null,
  pipeline: 'studio-craft',
  meta: { attempts },
  finishedAt: null,
})
const exhausted = (...attempts: ReturnType<typeof attempt>[]): CraftAttemptRow => ({
  status: 'failed',
  error: 'studio_exhausted',
  pipeline: 'studio-craft',
  meta: { attempts },
  finishedAt: minutesAgo(1),
})

describe('daily cap rule', () => {
  it('reserves the full peak-safe budget for every job, at any hour', () => {
    expect(studioJobEstimateUsd(1)).toBe(1)
    expect(studioCapExceeded({ spentTodayUsd: 1.1, perReelUsd: 1, capUsd: 2 })).toBe(true)
    expect(studioCapExceeded({ spentTodayUsd: 0.9, perReelUsd: 1, capUsd: 2 })).toBe(false)
  })

  it('allows a job that lands exactly on the cap and refuses one cent over', () => {
    expect(studioCapExceeded({ spentTodayUsd: 1, perReelUsd: 1, capUsd: 2 })).toBe(false)
    expect(studioCapExceeded({ spentTodayUsd: 1.01, perReelUsd: 1, capUsd: 2 })).toBe(true)
  })
})

describe('attemptBucket', () => {
  it('maps the box and worker reasons onto gate, honesty, size, timeout and crashed', () => {
    expect(attemptBucket('gated', ['s1:honesty:POC', 's2:honesty:1970'])).toBe('honesty')
    expect(attemptBucket('gated', ['s1:honesty:POC', 's2:safety:fetch'])).toBe('gate')
    expect(attemptBucket('gated', [])).toBe('gate')
    expect(attemptBucket('too_large')).toBe('size')
    expect(attemptBucket('timeout')).toBe('timeout')
    for (const r of ['failed', 'absent', 'bad_report']) expect(attemptBucket(r)).toBe('crashed')
    expect(attemptBucket('weird')).toBe('other')
  })
})

describe('craftAttemptsOf', () => {
  const since = minutesAgo(60)

  it('reads failed attempts from the meta of a row that is still being retried', () => {
    const out = craftAttemptsOf([retrying(attempt(1, 'gated'), attempt(2, 'failed'))], since)
    expect(out.map((a) => [a.shipped, a.reason])).toEqual([
      [false, 'gated'],
      [false, 'failed'],
    ])
  })

  it('counts the shipped attempt of a done row on top of its earlier failures', () => {
    const out = craftAttemptsOf([shipped(minutesAgo(5), [attempt(1, 'gated', 20)])], since)
    expect(out.map((a) => a.shipped)).toEqual([false, true])
  })

  it('leaves out attempts older than the window', () => {
    const out = craftAttemptsOf(
      [retrying(attempt(1, 'gated', 300), attempt(2, 'failed', 10))],
      since,
    )
    expect(out.map((a) => a.reason)).toEqual(['failed'])
    expect(craftAttemptsOf([shipped(minutesAgo(300))], since)).toEqual([])
  })

  it('counts an exhausted item by every one of its attempts', () => {
    const out = craftAttemptsOf(
      [exhausted(attempt(1, 'gated'), attempt(2, 'gated'), attempt(3, 'timeout'))],
      since,
    )
    expect(out).toHaveLength(3)
    expect(out.every((a) => !a.shipped)).toBe(true)
  })

  it('also reads the attempts a restart set aside', () => {
    const row: CraftAttemptRow = {
      ...retrying(),
      meta: { attempts: [], earlier: [attempt(1, 'failed', 30)] },
    }
    expect(craftAttemptsOf([row], since).map((a) => a.reason)).toEqual(['failed'])
  })

  it('reads a row written before attempts existed from its studio_ error', () => {
    const old: CraftAttemptRow = {
      status: 'failed',
      error: 'studio_gated',
      pipeline: 'studio-craft',
      meta: { fallback: { reason: 'gated', reasons: ['a:honesty:x'] } },
      finishedAt: minutesAgo(10),
    }
    const out = craftAttemptsOf([old], since)
    expect(out).toEqual([
      expect.objectContaining({ shipped: false, reason: 'gated', reasons: ['a:honesty:x'] }),
    ])
  })

  it('ignores classic rows and garbage meta', () => {
    const classic: CraftAttemptRow = {
      status: 'done',
      error: null,
      pipeline: null,
      meta: null,
      finishedAt: minutesAgo(5),
    }
    const junk: CraftAttemptRow = { ...retrying(), meta: { attempts: 'nope' } }
    expect(craftAttemptsOf([classic, junk], since)).toEqual([])
  })
})

describe('summarizeAttempts', () => {
  it('counts attempts, failures and the buckets', () => {
    const rows = [
      shipped(),
      retrying(attempt(1, 'gated', 5, ['a:honesty:POC'])),
      retrying(attempt(1, 'gated', 5, ['a:structure:x'])),
      retrying(attempt(1, 'timeout')),
      retrying(attempt(1, 'too_large')),
      retrying(attempt(1, 'failed')),
    ]
    expect(summarizeAttempts(craftAttemptsOf(rows, minutesAgo(60)))).toEqual({
      attempts: 6,
      failures: 5,
      broke: 2,
      buckets: { gate: 1, honesty: 1, size: 1, timeout: 1, crashed: 1, other: 0 },
    })
  })
})

describe('checkStudioAlerts', () => {
  function run(hour: CraftAttemptRow[], day: CraftAttemptRow[]) {
    const alerts: AlertInput[] = []
    const asked: Date[] = []
    return {
      alerts,
      asked,
      go: () =>
        checkStudioAlerts({
          store: {
            craftAttemptsSince: async (since: Date) => {
              asked.push(since)
              return since.getTime() === now.getTime() - 3_600_000 ? hour : day
            },
          },
          alert: async (input) => {
            alerts.push(input)
          },
          log: silentLog,
          now,
        }),
    }
  }

  it('fires studio_failure_rate_high above 20% broken attempts in the last hour', async () => {
    const r = run([shipped(), shipped(), shipped(), retrying(attempt(1, 'failed'))], [])
    await r.go()
    expect(r.alerts).toHaveLength(1)
    expect(r.alerts[0]).toMatchObject({
      key: 'studio_failure_rate_high',
      fields: { attempts: 4, failed: 1 },
    })
    expect(r.asked.map((d) => d.getTime())).toContain(now.getTime() - 3_600_000)
    expect(r.asked.map((d) => d.getTime())).toContain(now.getTime() - 24 * 3_600_000)
  })

  it('stays quiet at exactly 20% and under the minimum attempts', async () => {
    const edge = run(
      [shipped(), shipped(), shipped(), shipped(), retrying(attempt(1, 'failed'))],
      [],
    )
    await edge.go()
    expect(edge.alerts).toEqual([])
    const lone = run([retrying(attempt(1, 'failed'))], [])
    await lone.go()
    expect(lone.alerts).toEqual([])
  })

  it('does not count a gate or size refusal as a broken studio', async () => {
    const r = run([retrying(attempt(1, 'gated'), attempt(2, 'gated'), attempt(3, 'too_large'))], [])
    await r.go()
    expect(r.alerts.find((a) => a.key === 'studio_failure_rate_high')).toBeUndefined()
  })

  it('fires studio_attempt_failure_rate_high above 30% of 24 h attempts, broken down by reason', async () => {
    const day = [
      shipped(),
      shipped(),
      shipped(),
      retrying(attempt(1, 'gated', 60, ['x:honesty:POC'])),
      retrying(attempt(1, 'gated', 60, ['x:safety:fetch'])),
      retrying(attempt(1, 'timeout', 60)),
      retrying(attempt(1, 'too_large', 60)),
    ]
    const r = run([], day)
    await r.go()
    expect(r.alerts).toHaveLength(1)
    expect(r.alerts[0]).toMatchObject({
      key: 'studio_attempt_failure_rate_high',
      fields: {
        attempts: 7,
        failed: 4,
        gate: 1,
        honesty: 1,
        size: 1,
        timeout: 1,
        crashed: 0,
        other: 0,
      },
    })
  })

  it('stays quiet at 30% or below and when there are too few attempts', async () => {
    const edge = run(
      [],
      [
        ...Array.from({ length: 7 }, () => shipped()),
        retrying(attempt(1, 'gated', 60), attempt(2, 'gated', 60), attempt(3, 'gated', 60)),
      ],
    )
    await edge.go()
    expect(edge.alerts).toEqual([])
    const few = run([], [retrying(attempt(1, 'gated', 60), attempt(2, 'gated', 60))])
    await few.go()
    expect(few.alerts).toEqual([])
  })

  it('never fires the removed classic fallback alert', async () => {
    const r = run(
      [],
      [retrying(attempt(1, 'gated', 60), attempt(2, 'gated', 60), attempt(3, 'gated', 60))],
    )
    await r.go()
    expect(r.alerts.map((a) => a.key)).not.toContain('studio_fallback_rate_high')
  })

  it('never puts reason text in the alert, only counts', async () => {
    const r = run(
      [],
      [retrying(attempt(1, 'gated', 60, ['secret-prompt-text:honesty:x'])), shipped(), shipped()],
    )
    await r.go()
    expect(JSON.stringify(r.alerts)).not.toContain('secret-prompt-text')
  })

  it('does nothing when the store cannot read craft attempts', async () => {
    const alerts: AlertInput[] = []
    await checkStudioAlerts({
      store: {},
      alert: async (a) => void alerts.push(a),
      log: silentLog,
      now,
    })
    expect(alerts).toEqual([])
  })
})
