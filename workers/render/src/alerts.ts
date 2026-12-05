import type { AlertInput, Logger } from '@reelset/core'
import {
  STUDIO_FAILURE_MIN_ATTEMPTS,
  STUDIO_FAILURE_RATE_THRESHOLD,
  STUDIO_FAILURE_WINDOW_MS,
  STUDIO_FALLBACK_MIN_ATTEMPTS,
  STUDIO_FALLBACK_RATE_THRESHOLD,
  STUDIO_FALLBACK_WINDOW_MS,
} from './constants'
import { CRAFT_PIPELINE } from './craft'

/**
 * What a job reserves against the daily cap. The profile budget is sized for the DeepSeek peak
 * window (worst measured run $0.83 against a $1.00 budget), so it is reserved in full whatever
 * hour the job starts in. Spend rows already carry the peak-priced cost the box metered.
 */
export function studioJobEstimateUsd(perReelUsd: number): number {
  return perReelUsd
}

export function studioCapExceeded(input: {
  spentTodayUsd: number
  perReelUsd: number
  capUsd: number
}): boolean {
  return input.spentTodayUsd + studioJobEstimateUsd(input.perReelUsd) > input.capUsd
}

export const FALLBACK_BUCKETS = ['gate', 'honesty', 'cap', 'size', 'timeout', 'other'] as const
export type FallbackBucket = (typeof FALLBACK_BUCKETS)[number]

/** A craft render row, or a classic one that the router sent there instead of craft. */
export type CraftAttemptRow = {
  status: 'done' | 'failed'
  error: string | null
  pipeline: string | null
  meta: unknown
}

const TIMEOUT_REASONS = new Set(['timeout', 'busy_timeout', 'unreachable_timeout'])
// The studio broke or vanished. A gate, cap or size refusal is the system working, and a busy
// box that never freed up is a capacity matter, so none of those count as failures.
const FAILURE_REASONS = new Set([
  'failed',
  'absent',
  'bad_report',
  'timeout',
  'unreachable_timeout',
])

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null

export function fallbackBucket(reason: string, reasons: readonly string[] = []): FallbackBucket {
  if (reason === 'gated') {
    const honestyOnly = reasons.length > 0 && reasons.every((r) => r.includes(':honesty:'))
    return honestyOnly ? 'honesty' : 'gate'
  }
  if (reason === 'spend_cap') return 'cap'
  if (reason === 'too_large') return 'size'
  if (TIMEOUT_REASONS.has(reason)) return 'timeout'
  return 'other'
}

export type AttemptClass =
  { shipped: true; failure: false } | { shipped: false; failure: boolean; bucket: FallbackBucket }

export function classifyAttempt(row: CraftAttemptRow): AttemptClass {
  const meta = isRecord(row.meta) ? row.meta : {}
  if (row.pipeline !== CRAFT_PIPELINE) {
    const reason = typeof meta.reason === 'string' ? meta.reason : ''
    return { shipped: false, failure: false, bucket: fallbackBucket(reason) }
  }
  if (row.status === 'done') return { shipped: true, failure: false }

  const fallback = isRecord(meta.fallback) ? meta.fallback : null
  const fromError = row.error?.startsWith('studio_') ? row.error.slice('studio_'.length) : null
  const reason = typeof fallback?.reason === 'string' ? fallback.reason : fromError
  if (reason === null) return { shipped: false, failure: true, bucket: 'other' }
  const reasons = Array.isArray(fallback?.reasons)
    ? fallback.reasons.filter((r): r is string => typeof r === 'string')
    : []
  return {
    shipped: false,
    failure: FAILURE_REASONS.has(reason),
    bucket: fallbackBucket(reason, reasons),
  }
}

export type AttemptSummary = {
  attempts: number
  failures: number
  fallbacks: number
  buckets: Record<FallbackBucket, number>
}

export function summarizeAttempts(rows: readonly CraftAttemptRow[]): AttemptSummary {
  const summary: AttemptSummary = {
    attempts: rows.length,
    failures: 0,
    fallbacks: 0,
    buckets: { gate: 0, honesty: 0, cap: 0, size: 0, timeout: 0, other: 0 },
  }
  for (const row of rows) {
    const verdict = classifyAttempt(row)
    if (verdict.failure) summary.failures += 1
    if (!verdict.shipped) {
      summary.fallbacks += 1
      summary.buckets[verdict.bucket] += 1
    }
  }
  return summary
}

export type StudioAlertDeps = {
  store: { craftAttemptsSince?: (since: Date) => Promise<CraftAttemptRow[]> }
  alert: (input: AlertInput) => Promise<unknown>
  log: Logger
  now?: Date
}

export async function checkStudioAlerts(deps: StudioAlertDeps): Promise<void> {
  const read = deps.store.craftAttemptsSince
  if (!read) return
  const now = deps.now ?? new Date()
  const log = deps.log.child({ pipeline: CRAFT_PIPELINE })

  const hour = summarizeAttempts(await read(new Date(now.getTime() - STUDIO_FAILURE_WINDOW_MS)))
  if (
    hour.attempts >= STUDIO_FAILURE_MIN_ATTEMPTS &&
    hour.failures / hour.attempts > STUDIO_FAILURE_RATE_THRESHOLD
  ) {
    log.error({ attempts: hour.attempts, failed: hour.failures }, 'studio failure rate high')
    await deps.alert({
      key: 'studio_failure_rate_high',
      message: 'More than 20% of craft attempts failed in the last hour',
      fields: { attempts: hour.attempts, failed: hour.failures },
    })
  }

  const day = summarizeAttempts(await read(new Date(now.getTime() - STUDIO_FALLBACK_WINDOW_MS)))
  if (
    day.attempts >= STUDIO_FALLBACK_MIN_ATTEMPTS &&
    day.fallbacks / day.attempts > STUDIO_FALLBACK_RATE_THRESHOLD
  ) {
    log.error(
      { attempts: day.attempts, fallbacks: day.fallbacks, ...day.buckets },
      'studio fallback rate high',
    )
    await deps.alert({
      key: 'studio_fallback_rate_high',
      message: 'More than 30% of craft attempts ended as classic reels in the last 24 hours',
      fields: { attempts: day.attempts, fallbacks: day.fallbacks, ...day.buckets },
    })
  }
}
