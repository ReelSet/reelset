import type { Logger } from 'pino'
import type { PromptSet } from './prompts'

export type LlmRequest = {
  system: string
  user: string
  label: string
  model?: string
  effort?: string
}

export type LlmReply = {
  text: string
  costUsd: number
  /** A sample answer, not a model's: the Lab offline mode. Retry loops stop on it. */
  canned?: boolean
}

/** The one way the pipeline reaches a model. The box passes the metered callRole, the Lab its client. */
export type LlmFn = (req: LlmRequest) => Promise<LlmReply>

export type ResearchRequest = {
  itemId: string
  title: string
  canonicalUrl: string
  queries: string[]
  budget: { maxUsd: number; maxSearches: number; maxPages: number; targetChars: number }
}

export type ResearchReply = {
  documents: { url: string; title: string; text: string }[]
  warnings: string[]
  costUsd: number
  jobId: string
}

/** The one way the pipeline reaches the research service. null means it was not run. */
export type ResearchFn = (req: ResearchRequest) => Promise<ResearchReply | null>

export type StageDeps = {
  llm: LlmFn
  prompts: PromptSet
  /** A pino logger that already carries the job ids (jobId, itemId). */
  log: Logger
  progress?: (pct: number, note?: string) => void
}
