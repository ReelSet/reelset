import { reelPipelineSchema, type ReelPipelineId, type Source } from '@reelset/core'
import { studioCapExceeded } from './alerts'
import { CRAFT_PIPELINE } from './craft'

export type PipelineMessage = {
  pipeline?: ReelPipelineId
  deferrals?: number
  accepted?: boolean
}
export type PipelineItem = { source: Source | null }
/** The newest done render of the item; a null pipeline is a classic render from before versions existed. */
export type LatestRender = { pipeline: string | null } | null

export type PipelineSettings = {
  reelPipeline: ReelPipelineId
  craftProfileName: string
  studioDailySpendCapUsd: number
  studioConfigured: boolean
  /** From the resolved profile; null until it is resolved (a check-in never needs it). */
  perReelUsd: number | null
  /** The core failure reason when the active profile did not resolve, else null. */
  profileError: string | null
  /** A prompt the box would refuse the job for (a script row or author slot), else null. */
  promptMissing: string | null
}

export type PipelineDecision = {
  pipeline: ReelPipelineId
  reason: string
  /** Set when studio-craft was asked for but the item goes classic. */
  fellBackFrom?: ReelPipelineId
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

/**
 * A craft message that was deferred before: routing does not re-resolve the profile or re-judge
 * the cap for it. Whether the box took the job is the message's `accepted` mark (set only after a
 * 202/409), never the render row; a job the box has not taken has both gates run again right
 * before the submit.
 */
export function isCheckIn(message: PipelineMessage): boolean {
  return message.pipeline === CRAFT_PIPELINE && (message.deferrals ?? 0) > 0
}

export function pipelineFor(
  message: PipelineMessage,
  item: PipelineItem,
  latestRender: LatestRender,
  settings: PipelineSettings,
  spentToday: number,
): PipelineDecision {
  const asked = requestedPipeline(message, latestRender, settings)
  if (asked.pipeline !== CRAFT_PIPELINE) return asked

  const classic = (reason: string): PipelineDecision => ({
    pipeline: 'classic',
    reason,
    fellBackFrom: CRAFT_PIPELINE,
  })
  if (!settings.studioConfigured) return classic('studio_unconfigured')
  if (!item.source) return classic('no_source')
  if (isCheckIn(message)) return asked
  if (settings.promptMissing) return classic(`prompt_missing:${settings.promptMissing}`)
  if (settings.profileError) return classic(`profile_unresolved:${settings.profileError}`)
  if (
    settings.perReelUsd !== null &&
    studioCapExceeded({
      spentTodayUsd: spentToday,
      perReelUsd: settings.perReelUsd,
      capUsd: settings.studioDailySpendCapUsd,
    })
  ) {
    return classic('spend_cap')
  }
  return asked
}
