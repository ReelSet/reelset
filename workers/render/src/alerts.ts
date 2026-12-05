import type { AlertInput, Logger } from '@reelset/core'
import {
  STUDIO_ATTEMPT_FAILURE_RATE_THRESHOLD,
  STUDIO_ATTEMPT_MIN_ATTEMPTS,
  STUDIO_ATTEMPT_WINDOW_MS,
  STUDIO_FAILURE_MIN_ATTEMPTS,
  STUDIO_FAILURE_RATE_THRESHOLD,
  STUDIO_FAILURE_WINDOW_MS,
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

export const ATTEMPT_BUCKETS = ['gate', 'honesty', 'size', 'timeout', 'crashed', 'other'] as const
export type AttemptBucket = (typeof ATTEMPT_BUCKETS)[number]

/** A craft render row; failed attempts of an item still being retried live in its meta. */
export type CraftAttemptRow = {
  status: 'queued' | 'rendering' | 'done' | 'failed'
  error: string | null
  pipeline: string | null
  meta: unknown
  finishedAt: Date | null
}

// The studio broke or vanished. A gate or size refusal is the system working.
const BROKEN_REASONS = new Set(['failed', 'absent', 'bad_report', 'timeout', 'stuck'])
const CRASHED_REASONS = new Set(['failed', 'absent', 'bad_report'])

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null

export function attemptBucket(reason: string, reasons: readonly string[] = []): AttemptBucket {
  if (reason === 'gated') {
    const honestyOnly = reasons.length > 0 && reasons.every((r) => r.includes(':honesty:'))
    return honestyOnly ? 'honesty' : 'gate'
  }
  if (reason === 'too_large') return 'size'
  if (reason === 'timeout') return 'timeout'
  if (CRASHED_REASONS.has(reason)) return 'crashed'
  return 'other'
}

export type CraftAttempt = {
  shipped: boolean
  reason: string | null
  reasons: string[]
  at: Date | null
}

function recordedAttempts(list: unknown): CraftAttempt[] {
  if (!Array.isArray(list)) return []
  return list.flatMap((entry): CraftAttempt[] => {
    if (!isRecord(entry) || typeof entry.reason !== 'string') return []
    const at = typeof entry.at === 'string' ? new Date(entry.at) : null
    const reasons = Array.isArray(entry.reasons)
      ? entry.reasons.filter((r): r is string => typeof r === 'string')
      : []
    return [
      { shipped: false, reason: entry.reason, reasons, at: at && !Number.isNaN(+at) ? at : null },
    ]
  })
}

/** Every craft attempt that happened since `since`, whether its row is done, failed or still retrying. */
export function craftAttemptsOf(rows: readonly CraftAttemptRow[], since: Date): CraftAttempt[] {
  const out: CraftAttempt[] = []
  for (const row of rows) {
    if (row.pipeline !== CRAFT_PIPELINE) continue
    const meta = isRecord(row.meta) ? row.meta : {}
    const recorded = [...recordedAttempts(meta.earlier), ...recordedAttempts(meta.attempts)]
    const inWindow = (a: CraftAttempt) => (a.at ?? row.finishedAt ?? since) >= since
    out.push(...recorded.filter(inWindow))
    if (row.status === 'done') {
      if (row.finishedAt && row.finishedAt >= since) {
        out.push({ shipped: true, reason: null, reasons: [], at: row.finishedAt })
      }
      continue
    }
    if (row.status !== 'failed' || recorded.length > 0) continue
    // A row from before attempts were recorded, or one the stuck reaper failed.
    const fallback = isRecord(meta.fallback) ? meta.fallback : null
    const fromError = row.error?.startsWith('studio_') ? row.error.slice('studio_'.length) : null
    const reason = typeof fallback?.reason === 'string' ? fallback.reason : (fromError ?? 'stuck')
    if (!row.finishedAt || row.finishedAt < since) continue
    const reasons = Array.isArray(fallback?.reasons)
      ? fallback.reasons.filter((r): r is string => typeof r === 'string')
      : []
    out.push({ shipped: false, reason, reasons, at: row.finishedAt })
  }
  return out
}

export type AttemptSummary = {
  attempts: number
  /** Attempts that did not ship, for any reason. */
  failures: number
  /** The ones where the studio itself broke or vanished. */
  broke: number
  buckets: Record<AttemptBucket, number>
}

export function summarizeAttempts(attempts: readonly CraftAttempt[]): AttemptSummary {
  const summary: AttemptSummary = {
    attempts: attempts.length,
    failures: 0,
    broke: 0,
    buckets: { gate: 0, honesty: 0, size: 0, timeout: 0, crashed: 0, other: 0 },
  }
  for (const attempt of attempts) {
    if (attempt.shipped || attempt.reason === null) continue
    summary.failures += 1
    if (BROKEN_REASONS.has(attempt.reason)) summary.broke += 1
    summary.buckets[attemptBucket(attempt.reason, attempt.reasons)] += 1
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

  const hourSince = new Date(now.getTime() - STUDIO_FAILURE_WINDOW_MS)
  const hour = summarizeAttempts(craftAttemptsOf(await read(hourSince), hourSince))
  if (
    hour.attempts >= STUDIO_FAILURE_MIN_ATTEMPTS &&
    hour.broke / hour.attempts > STUDIO_FAILURE_RATE_THRESHOLD
  ) {
    log.error({ attempts: hour.attempts, failed: hour.broke }, 'studio failure rate high')
    await deps.alert({
      key: 'studio_failure_rate_high',
      message: 'More than 20% of craft attempts failed in the last hour',
      fields: { attempts: hour.attempts, failed: hour.broke },
    })
  }

  const daySince = new Date(now.getTime() - STUDIO_ATTEMPT_WINDOW_MS)
  const day = summarizeAttempts(craftAttemptsOf(await read(daySince), daySince))
  if (
    day.attempts >= STUDIO_ATTEMPT_MIN_ATTEMPTS &&
    day.failures / day.attempts > STUDIO_ATTEMPT_FAILURE_RATE_THRESHOLD
  ) {
    log.error(
      { attempts: day.attempts, failed: day.failures, ...day.buckets },
      'studio attempt failure rate high',
    )
    await deps.alert({
      key: 'studio_attempt_failure_rate_high',
      message: 'More than 30% of craft attempts in the last 24 hours did not produce a reel',
      fields: { attempts: day.attempts, failed: day.failures, ...day.buckets },
    })
  }
}
