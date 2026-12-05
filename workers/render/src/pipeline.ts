import { reelPipelineSchema, type ReelPipelineId } from '@reelset/core'
import { studioCapExceeded } from './alerts'
import {
  BUSY_RETRY_DELAY_SECONDS,
  PRIORITY_BUSY_RETRY_DELAY_SECONDS,
  QUEUE_MAX_DELAY_SECONDS,
  STUDIO_CAP_NORMAL_EXTRA_MS,
  STUDIO_CAP_RESET_GRACE_MS,
  STUDIO_WAIT_BACKOFF_EVERY,
  STUDIO_WAIT_MAX_DELAY_SECONDS,
} from './constants'

export type PipelineMessage = {
  pipeline?: ReelPipelineId
  deferrals?: number
  accepted?: boolean
  craftAttempt?: number
}

/** The newest done render of the item; a null pipeline is a classic render from before versions existed. */
export type LatestRender = { pipeline: string | null } | null

export type PipelineSettings = {
  reelPipeline: ReelPipelineId
  craftProfileName: string
  studioDailySpendCapUsd: number
  studioConfigured: boolean
  /** From the resolved profile; null when it did not resolve. */
  perReelUsd: number | null
  /** The core failure reason when the active profile did not resolve, else null. */
  profileError: string | null
  /** A prompt the box would refuse the job for (a script row or author slot), else null. */
  promptMissing: string | null
}

export type PipelineRequest = { pipeline: ReelPipelineId; reason: string }

function pipelineOf(raw: string | null): ReelPipelineId {
  const parsed = reelPipelineSchema.safeParse(raw ?? 'classic')
  return parsed.success ? parsed.data : 'classic'
}

/** The version asked for, before anything about the studio box is known: message, latest render, setting. */
export function requestedPipeline(
  message: PipelineMessage,
  latestRender: LatestRender,
  settings: Pick<PipelineSettings, 'reelPipeline'>,
): PipelineRequest {
  if (message.pipeline) return { pipeline: message.pipeline, reason: 'message' }
  if (latestRender) return { pipeline: pipelineOf(latestRender.pipeline), reason: 'latest_render' }
  return { pipeline: settings.reelPipeline, reason: 'setting' }
}

export type CraftGate = { go: true } | { go: false; kind: 'config' | 'cap'; reason: string }

/**
 * Whether a craft job that the box has not taken may be submitted now. Every refusal is a wait:
 * a craft request never becomes a classic reel. Config waits re-check soon; the cap waits for
 * the next UTC day.
 */
export function craftGate(settings: PipelineSettings, spentToday: number): CraftGate {
  const config = (reason: string): CraftGate => ({ go: false, kind: 'config', reason })
  if (!settings.studioConfigured) return config('studio_unconfigured')
  if (settings.promptMissing) return config(`prompt_missing:${settings.promptMissing}`)
  if (settings.profileError) return config(`profile_unresolved:${settings.profileError}`)
  if (settings.perReelUsd === null) return config('profile_unresolved')
  // One reel can never fit: waiting for tomorrow would wait for ever.
  if (settings.perReelUsd > settings.studioDailySpendCapUsd) return config('cap_below_budget')
  if (
    studioCapExceeded({
      spentTodayUsd: spentToday,
      perReelUsd: settings.perReelUsd,
      capUsd: settings.studioDailySpendCapUsd,
    })
  ) {
    return { go: false, kind: 'cap', reason: 'waiting_for_cap' }
  }
  return { go: true }
}

/** A message that starts a craft sequence: not an accepted check-in, not a deferral, not attempt 2+. */
export function isFreshCraftMessage(message: PipelineMessage): boolean {
  return (
    message.accepted !== true &&
    (message.deferrals ?? 0) === 0 &&
    message.craftAttempt === undefined
  )
}

/** The pause before asking a busy or unreachable studio box again; it grows but never ends the wait. */
export function studioWaitDelaySeconds(deferrals: number, priority: boolean): number {
  const base = priority ? PRIORITY_BUSY_RETRY_DELAY_SECONDS : BUSY_RETRY_DELAY_SECONDS
  const steps = Math.floor(Math.max(0, deferrals - 1) / STUDIO_WAIT_BACKOFF_EVERY)
  return Math.min(base * 2 ** Math.min(steps, 20), STUDIO_WAIT_MAX_DELAY_SECONDS)
}

/**
 * How long a job over the daily cap sleeps before it looks again: up to 00:05 UTC of the next
 * day, in hops of at most the queue's 12 h limit. Requested reels wake before normal jobs.
 */
export function capWaitSeconds(nowMs: number, priority: boolean): number {
  const now = new Date(nowMs)
  const nextDay = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1)
  const wake = nextDay + STUDIO_CAP_RESET_GRACE_MS + (priority ? 0 : STUDIO_CAP_NORMAL_EXTRA_MS)
  const seconds = Math.ceil((wake - nowMs) / 1000)
  return Math.min(QUEUE_MAX_DELAY_SECONDS, Math.max(60, seconds))
}
