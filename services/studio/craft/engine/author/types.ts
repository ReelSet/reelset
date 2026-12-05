import type { Logger } from 'pino'
import type { CraftProfileConfig, PromptSlot } from '../../../contract/job'
import type { GateResult } from '../gate'
import type { LlmContent, LlmResult } from '../llm'
import type { Meter, TokenUsage } from '../meter'

export type AuthorRole = 'planner' | 'writer' | 'fixer' | 'reviewer'
export type Tone = 'ink' | 'bone' | 'lime'

export type PlannedScene = {
  id: string
  t0: number
  t1: number
  tone: Tone
  exit: 'up' | null
  clip: string | null
  beat: string
  treatment: string
  focal: string
  cause: string
}

/** The word clock: text, start second, end second, boxed. */
export type Word = [string, number, number, boolean?]

export type PromptVars = Readonly<Record<string, string | number>>
export type PromptRef = { slot: string; name: string; version: number; sha256: string }

/** The job project the author works in: scene files, the compiler and the render server. */
export type Workspace = {
  /** Writes scenes/index.ts and the job data for the plan and the clip each scene uses. */
  prepare(plan: PlannedScene[], clipOf: Record<string, string>): Promise<void>
  writeScene(id: string, code: string): Promise<void>
  /** Compiler errors per planned scene id; errors in other files are not the scenes' fault. */
  compile(): Promise<Map<string, string[]>>
  /** The error a scene throws while rendering its frames, or null. */
  renderCheck(scene: PlannedScene): Promise<string | null>
  /** A tiled jpeg of the scene at absolute times. */
  sheet(scene: PlannedScene, times: number[]): Promise<Buffer>
}

export type AuthorCtx = {
  jobId: string
  itemId: string
  profile: Pick<CraftProfileConfig, 'roles' | 'stages' | 'gate'>
  callRole: (role: AuthorRole, content: LlmContent) => Promise<LlmResult>
  /** Renders a pinned prompt row: the only place author text comes from. */
  prompt: (slot: PromptSlot, vars?: PromptVars) => string
  hasPrompt: (slot: PromptSlot) => boolean
  promptRefs: PromptRef[]
  meter: Meter
  workspace: Workspace
  logger: Logger
}

export type ReelClip = { key: string; about: string; seconds: number; grade: string }
export type ReelImage = {
  key: string
  kind: string
  w: number
  h: number
  focus?: [number, number]
  about?: string
}

/** What the author needs to know about the reel; it was made by earlier stages. */
export type AuthorReel = {
  title: string
  sourceLabel: string
  endCardAt: number
  words: Word[]
  facts: string
  images: ReelImage[]
  clips: ReelClip[]
  allow?: string[]
}

export type AuthoredScene = { id: string; code: string; fallback: boolean }

export type StageTotals = TokenUsage & { calls: number; usd: number }
export type Fallback = { id: string; reason: string }

export type AuthorReport = {
  stages: Record<string, StageTotals>
  totalUsd: number
  calls: number
  scenes: number
  fallbacks: Fallback[]
  planAttempts: number
  compileRounds: number
  runtimeRounds: number
  gateFixed: string[]
  reviewed: string[]
  reverted: string[]
  gateReasons: string[]
  prompts: PromptRef[]
}

export type AuthorResult = {
  plan: PlannedScene[]
  scenes: AuthoredScene[]
  clipOf: Record<string, string>
  gate: GateResult
  report: AuthorReport
}
