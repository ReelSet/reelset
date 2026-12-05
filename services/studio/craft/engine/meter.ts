import type { ModelPrice } from '../../contract/job'

const PER_MILLION = 1_000_000

export type TokenUsage = { input: number; output: number; cacheRead: number; cacheWrite: number }

export type CallRecord = TokenUsage & { role: string; model: string; usd: number }

export type RoleTotals = TokenUsage & { calls: number; usd: number }

export type MeterReport = {
  budgetUsd: number
  totalUsd: number
  roles: Record<string, RoleTotals>
}

export class BudgetExceededError extends Error {
  constructor(
    readonly role: string,
    readonly spentUsd: number,
    readonly budgetUsd: number,
  ) {
    super(`budget spent before ${role}: $${spentUsd.toFixed(4)} of $${budgetUsd}`)
    this.name = 'BudgetExceededError'
  }
}

export function isPeak(peak: ModelPrice['peak'], at: Date): boolean {
  if (!peak) return false
  return peak.days.includes(at.getUTCDay()) && peak.utcHours.includes(at.getUTCHours())
}

export function costUsd(price: ModelPrice, usage: TokenUsage, at: Date): number {
  const base =
    (usage.input * price.input +
      usage.output * price.output +
      usage.cacheRead * price.cacheRead +
      usage.cacheWrite * price.cacheWrite) /
    PER_MILLION
  return isPeak(price.peak, at) ? base * price.peak!.factor : base
}

export class Meter {
  private spent = 0
  private readonly roles = new Map<string, RoleTotals>()

  constructor(readonly budgetUsd: number) {}

  get spentUsd(): number {
    return this.spent
  }

  check(role: string): void {
    if (this.spent >= this.budgetUsd)
      throw new BudgetExceededError(role, this.spent, this.budgetUsd)
  }

  add(rec: CallRecord): void {
    const totals = this.roles.get(rec.role) ?? {
      calls: 0,
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      usd: 0,
    }
    totals.calls += 1
    totals.input += rec.input
    totals.output += rec.output
    totals.cacheRead += rec.cacheRead
    totals.cacheWrite += rec.cacheWrite
    totals.usd += rec.usd
    this.roles.set(rec.role, totals)
    this.spent += rec.usd
  }

  report(): MeterReport {
    return {
      budgetUsd: this.budgetUsd,
      totalUsd: this.spent,
      roles: Object.fromEntries([...this.roles].map(([role, totals]) => [role, { ...totals }])),
    }
  }
}
