import { describe, expect, it } from 'vitest'
import { BudgetExceededError, Meter, costUsd, isPeak } from './meter'

const price = { input: 0.15, output: 0.6, cacheRead: 0.003, cacheWrite: 0.15 }
const peak = { days: [1, 2, 3, 4, 5], utcHours: [1, 2, 3, 6, 7, 8, 9], factor: 2 }

describe('isPeak', () => {
  it('matches the day and the utc hour', () => {
    expect(isPeak(peak, new Date('2026-12-07T02:30:00Z'))).toBe(true)
    expect(isPeak(peak, new Date('2026-12-07T05:30:00Z'))).toBe(false)
    expect(isPeak(peak, new Date('2026-12-06T02:30:00Z'))).toBe(false)
    expect(isPeak(undefined, new Date('2026-12-07T02:30:00Z'))).toBe(false)
  })
})

describe('costUsd', () => {
  const usage = { input: 1_000_000, output: 500_000, cacheRead: 2_000_000, cacheWrite: 100_000 }

  it('prices each token class per million', () => {
    expect(costUsd({ ...price }, usage, new Date('2026-12-07T05:00:00Z'))).toBeCloseTo(
      0.15 + 0.3 + 0.006 + 0.015,
      9,
    )
  })

  it('applies the peak factor only inside the window', () => {
    const card = { ...price, peak }
    const off = costUsd(card, usage, new Date('2026-12-07T05:00:00Z'))
    const on = costUsd(card, usage, new Date('2026-12-07T02:00:00Z'))
    expect(on).toBeCloseTo(off * 2, 9)
  })
})

describe('Meter', () => {
  const rec = (role: string, usd: number) => ({
    role,
    model: 'm',
    input: 10,
    output: 5,
    cacheRead: 1,
    cacheWrite: 2,
    usd,
  })

  it('accumulates per role and in total', () => {
    const meter = new Meter(1)
    meter.add(rec('writer', 0.1))
    meter.add(rec('writer', 0.2))
    meter.add(rec('planner', 0.05))
    const report = meter.report()
    expect(report.totalUsd).toBeCloseTo(0.35, 9)
    expect(report.roles.writer).toMatchObject({
      calls: 2,
      input: 20,
      output: 10,
      cacheRead: 2,
      cacheWrite: 4,
    })
    expect(report.roles.writer!.usd).toBeCloseTo(0.3, 9)
    expect(report.roles.planner!.calls).toBe(1)
    expect(report.budgetUsd).toBe(1)
  })

  it('refuses a call once the budget is spent', () => {
    const meter = new Meter(0.25)
    meter.check('writer')
    meter.add(rec('writer', 0.25))
    expect(() => meter.check('writer')).toThrow(BudgetExceededError)
    try {
      meter.check('planner')
    } catch (err) {
      expect(err).toBeInstanceOf(BudgetExceededError)
      expect((err as BudgetExceededError).spentUsd).toBeCloseTo(0.25, 9)
      expect((err as BudgetExceededError).budgetUsd).toBe(0.25)
      expect((err as BudgetExceededError).role).toBe('planner')
    }
  })

  it('still lets a call through just under the budget', () => {
    const meter = new Meter(1)
    meter.add(rec('writer', 0.999))
    expect(() => meter.check('writer')).not.toThrow()
  })
})
