import type { UserDetail } from '@/server/admin/users'
import type { GateView } from './gate-view'

export type Serialized<T> = T extends Date
  ? string
  : T extends readonly (infer U)[]
    ? Serialized<U>[]
    : T extends object
      ? { [K in keyof T]: Serialized<T[K]> }
      : T

export type ScriptView = {
  hook: string
  beats: { text: string; visualType: string }[]
  outro: string
}

export type RenderPipelineView = {
  pipeline: string
  label: string
  profile: string | null
  promptSet: string | null
  kitVersion: number | null
  totalUsd: number | null
  /** Only on rows from before craft stopped falling back to classic. */
  fellBack: { reason: string; reasons: string[] } | null
  /** Craft attempts that did not ship, oldest first. */
  attempts: { n: number; reason: string; reasons: string[] }[]
  /** Why and until when a queued craft render waits (the daily cap, a busy or unreachable box). */
  waiting: { reason: string; until: string } | null
  fallbacks: { sceneId: string; reason: string }[]
  gateReasons: string[]
  warnings: string[]
  pexelsCredits: { creator: string; creatorUrl: string; pageUrl: string }[]
}

export type RenderVersionOption = { id: string; label: string }

export type ItemDrawerData = {
  now: string
  item: {
    id: string
    title: string
    source: string
    status: string
    attempts: number
    firstSeenAt: string
    canonicalUrl: string
    visibility: string
    hiddenReason: string | null
    hiddenAt: string | null
    lastError: string | null
    lastOkStage: string | null
    tldr: string | null
  }
  retryStage: string
  script: ScriptView | null
  events: {
    stage: string
    outcome: string
    attempt: number
    duration_ms: number | null
    error: string | null
    created_at: string
  }[]
  renders: {
    id: string
    status: string
    attempts: number
    templateVersion: number | null
    renderMs: number | null
    videoDurationMs: number | null
    bytes: number | null
    hasVideo: boolean
    pipeline: RenderPipelineView
  }[]
  renderVersions: RenderVersionOption[]
  video: { url: string; posterUrl: string | null } | null
  narrationProvider: string | null
  spend: { category: string; costUsd: number; label: string | null }[]
  totalUsd: number
  postedPermalink: string | null
  gate: GateView | null
}

export type UserDrawerData = Serialized<UserDetail>

export type ItemPreview = { title?: string; source?: string; status?: string }
export type UserPreview = { name?: string }
