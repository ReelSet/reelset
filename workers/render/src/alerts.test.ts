import type { AlertInput } from '@reelset/core'
import { describe, expect, it } from 'vitest'
import {
  checkStudioAlerts,
  classifyAttempt,
  fallbackBucket,
  studioCapExceeded,
  studioJobEstimateUsd,
  summarizeAttempts,
  type CraftAttemptRow,
} from './alerts'
import { silentLog } from './testing'

const now = new Date('2026-12-05T12:00:00Z')

const shipped: CraftAttemptRow = { status: 'done', error: null, pipeline: 'studio-craft', meta: {} }
const fell = (reason: string, reasons: string[] = []): CraftAttemptRow => ({
  status: 'failed',
  error: `studio_${reason}`,
  pipeline: 'studio-craft',
  meta: { fallback: { reason, reasons } },
})
const routedClassic = (reason: string): CraftAttemptRow => ({
  status: 'done',
  error: null,
  pipeline: 'classic',
  meta: { fellBackFrom: 'studio-craft', reason },
})

describe('daily cap rule', () => {
  it('reserves the full peak-safe budget for every job, at any hour', () => {
    // The measured worst peak run is $0.83 and an off-peak run $0.38; the profile budget is $1.00.
    // The check never scales the reserve down for an off-peak start, so a peak-window job fits.
    expect(studioJobEstimateUsd(1)).toBe(1)
    expect(studioCapExceeded({ spentTodayUsd: 1.1, perReelUsd: 1, capUsd: 2 })).toBe(true)
    expect(studioCapExceeded({ spentTodayUsd: 0.9, perReelUsd: 1, capUsd: 2 })).toBe(false)
  })

  it('allows a job that lands exactly on the cap and refuses one cent over', () => {
    expect(studioCapExceeded({ spentTodayUsd: 1, perReelUsd: 1, capUsd: 2 })).toBe(false)
    expect(studioCapExceeded({ spentTodayUsd: 1.01, perReelUsd: 1, capUsd: 2 })).toBe(true)
  })

  it('matches the plan example: $1.80 spent and a $0.80 budget goes classic', () => {
    expect(studioCapExceeded({ spentTodayUsd: 1.8, perReelUsd: 0.8, capUsd: 2 })).toBe(true)
  })
})

describe('fallbackBucket', () => {
  it('maps the box and worker reasons onto gate, honesty, cap, size and timeout', () => {
    expect(fallbackBucket('gated', ['s1:honesty:POC', 's2:honesty:1970'])).toBe('honesty')
    expect(fallbackBucket('gated', ['s1:honesty:POC', 's2:safety:fetch'])).toBe('gate')
    expect(fallbackBucket('gated', [])).toBe('gate')
    expect(fallbackBucket('spend_cap')).toBe('cap')
    expect(fallbackBucket('too_large')).toBe('size')
    for (const r of ['timeout', 'busy_timeout', 'unreachable_timeout']) {
      expect(fallbackBucket(r)).toBe('timeout')
    }
    for (const r of ['failed', 'absent', 'bad_report', 'profile_unresolved', 'weird']) {
      expect(fallbackBucket(r)).toBe('other')
    }
  })
})

describe('classifyAttempt', () => {
  it('tells a shipped craft reel from a fallback and a routing-time classic', () => {
    expect(classifyAttempt(shipped)).toEqual({ shipped: true, failure: false })
    expect(classifyAttempt(fell('gated'))).toMatchObject({
      shipped: false,
      failure: false,
      bucket: 'gate',
    })
    expect(classifyAttempt(routedClassic('spend_cap'))).toMatchObject({
      shipped: false,
      failure: false,
      bucket: 'cap',
    })
    expect(classifyAttempt(routedClassic('studio_unconfigured'))).toMatchObject({ bucket: 'other' })
  })

  it('counts a broken or lost studio run as a failure but not a policy fallback', () => {
    for (const reason of ['failed', 'absent', 'bad_report', 'timeout', 'unreachable_timeout']) {
      expect(classifyAttempt(fell(reason)).failure).toBe(true)
    }
    for (const reason of [
      'gated',
      'spend_cap',
      'too_large',
      'busy_timeout',
      'profile_unresolved',
    ]) {
      expect(classifyAttempt(fell(reason)).failure).toBe(false)
    }
    const stuck: CraftAttemptRow = {
      status: 'failed',
      error: 'stuck_timeout',
      pipeline: 'studio-craft',
      meta: null,
    }
    expect(classifyAttempt(stuck)).toMatchObject({ failure: true, shipped: false, bucket: 'other' })
  })

  it('reads the reason from the error when the meta is missing', () => {
    const row: CraftAttemptRow = { ...fell('too_large'), meta: null }
    expect(classifyAttempt(row)).toMatchObject({ bucket: 'size' })
  })
})

describe('summarizeAttempts', () => {
  it('counts attempts, failures, fallbacks and the buckets', () => {
    const summary = summarizeAttempts([
      shipped,
      fell('gated', ['a:honesty:POC']),
      fell('gated', ['a:structure:x']),
      fell('timeout'),
      routedClassic('spend_cap'),
      fell('too_large'),
    ])
    expect(summary).toEqual({
      attempts: 6,
      failures: 1,
      fallbacks: 5,
      buckets: { gate: 1, honesty: 1, cap: 1, size: 1, timeout: 1, other: 0 },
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

  it('fires studio_failure_rate_high above 20% failures in the last hour', async () => {
    const r = run([shipped, shipped, shipped, fell('failed')], [])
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
    const edge = run([shipped, shipped, shipped, shipped, fell('failed')], [])
    await edge.go()
    expect(edge.alerts).toEqual([])
    const lone = run([fell('failed')], [])
    await lone.go()
    expect(lone.alerts).toEqual([])
  })

  it('does not count policy fallbacks as failures', async () => {
    const r = run([fell('gated'), fell('gated'), fell('spend_cap')], [])
    await r.go()
    expect(r.alerts.find((a) => a.key === 'studio_failure_rate_high')).toBeUndefined()
  })

  it('fires studio_fallback_rate_high above 30% of 24 h attempts, broken down by reason', async () => {
    const day = [
      shipped,
      shipped,
      shipped,
      fell('gated', ['x:honesty:POC']),
      fell('gated', ['x:safety:fetch']),
      routedClassic('spend_cap'),
      fell('too_large'),
    ]
    const r = run([], day)
    await r.go()
    expect(r.alerts).toHaveLength(1)
    expect(r.alerts[0]).toMatchObject({
      key: 'studio_fallback_rate_high',
      fields: {
        attempts: 7,
        fallbacks: 4,
        gate: 1,
        honesty: 1,
        cap: 1,
        size: 1,
        timeout: 0,
        other: 0,
      },
    })
  })

  it('stays quiet at 30% or below and when there are too few attempts', async () => {
    const edge = run(
      [],
      [
        shipped,
        shipped,
        shipped,
        shipped,
        shipped,
        shipped,
        shipped,
        fell('gated'),
        fell('gated'),
        fell('gated'),
      ],
    )
    await edge.go()
    expect(edge.alerts).toEqual([])
    const few = run([], [fell('gated'), fell('gated')])
    await few.go()
    expect(few.alerts).toEqual([])
  })

  it('never puts reason text in the alert, only counts', async () => {
    const r = run([], [fell('gated', ['secret-prompt-text:honesty:x']), fell('gated'), shipped])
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
