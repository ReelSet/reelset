import { z } from 'zod'

export { AUTHOR_PROMPT_SLOTS, OPTIONAL_PROMPT_SLOTS, PROMPT_SLOTS, type PromptSlot } from './slots'

export const SOURCES = ['hn', 'github', 'news', 'reddit', 'youtube', 'papers'] as const

const PIN_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}@[1-9][0-9]{0,8}$/

const promptPinSchema = z
  .string()
  .regex(PIN_RE, 'Pin a prompt as name@version')
  .transform((value) => value as `${string}@${number}`)

export const roleConfigSchema = z.strictObject({
  model: z.string().min(1).max(64),
  maxTokens: z.number().int().min(1).max(200_000),
  effort: z.enum(['low', 'medium', 'high']).optional(),
  thinking: z.enum(['adaptive', 'off']).optional(),
})
export type RoleConfig = z.infer<typeof roleConfigSchema>

export const SCRIPT_METHODS = ['simple', 'complex', 'lesson'] as const
export type ScriptMethod = (typeof SCRIPT_METHODS)[number]

export const craftProfileSchema = z.strictObject({
  kit: z.strictObject({
    version: z.number().int().positive(),
    captions: z.enum(['prod', 'studio']),
    progress: z.boolean(),
    sources: z.enum(['full', 'truncate']),
  }),
  script: z.strictObject({
    style: z.enum(['educational', 'news']),
    method: z.enum(SCRIPT_METHODS).optional(),
  }),
  roles: z.strictObject({
    planner: roleConfigSchema,
    writer: roleConfigSchema,
    fixer: roleConfigSchema,
    reviewer: roleConfigSchema.optional(),
    imageCaption: roleConfigSchema.optional(),
  }),
  prompts: z.strictObject({
    system: promptPinSchema,
    guide: promptPinSchema,
    examples: promptPinSchema,
    planTask: promptPinSchema,
    sceneTask: promptPinSchema,
    fixTask: promptPinSchema,
    reviewTask: promptPinSchema,
    imageCaptionTask: promptPinSchema,
    reelContext: promptPinSchema,
    planFeedbackInvalid: promptPinSchema,
    planFeedbackNotJson: promptPinSchema,
  }),
  stages: z.strictObject({
    screenshot: z.boolean(),
    broll: z.strictObject({
      enabled: z.boolean(),
      maxClips: z.number().int().min(0).max(12),
      grade: z.enum(['lime', 'warm', 'dim', 'none']),
    }),
    review: z.strictObject({ rounds: z.number().int().min(0).max(3) }),
    fixRounds: z.number().int().min(0).max(5),
    concurrency: z.number().int().min(1).max(16),
  }),
  voice: z.strictObject({
    engine: z.enum(['edge', 'qwen']),
    voice: z.string().min(1).max(80),
    rate: z.string().regex(/^[+-]\d{1,3}%$/, 'Use a signed percentage such as +10%'),
    fallback: z.enum(['edge']).nullable(),
  }),
  gate: z.strictObject({
    maxFallbackScenes: z.number().int().min(0).max(20),
    requireHonestyLint: z.boolean(),
  }),
  encode: z.strictObject({
    maxBytes: z
      .number()
      .int()
      .min(1_000_000)
      .max(64 * 1024 * 1024),
    crf: z.number().int().min(15).max(35),
  }),
  budget: z.strictObject({ perReelUsd: z.number().positive().max(10) }),
})
export type CraftProfileConfig = z.infer<typeof craftProfileSchema>

export const modelPriceSchema = z.strictObject({
  input: z.number().min(0),
  output: z.number().min(0),
  cacheRead: z.number().min(0),
  cacheWrite: z.number().min(0),
  peak: z
    .strictObject({
      days: z.array(z.number().int().min(0).max(6)).max(7),
      utcHours: z.array(z.number().int().min(0).max(23)).max(24),
      factor: z.number().positive().max(10),
    })
    .optional(),
})
export type ModelPrice = z.infer<typeof modelPriceSchema>

export const modelCardSchema = z.strictObject({
  id: z.string().regex(/^[a-z0-9][a-z0-9.-]{0,63}$/),
  provider: z.enum(['anthropic']),
  apiModel: z.string().min(1).max(80),
  baseUrl: z.url().nullable(),
  keyEnv: z.string().regex(/^[A-Z][A-Z0-9_]{0,63}$/, 'Name of the env var holding the key'),
  price: modelPriceSchema,
  vision: z.boolean(),
  maxOutput: z.number().int().positive(),
})
export type ModelCard = z.infer<typeof modelCardSchema>

export const resolvedPromptSchema = z.strictObject({
  name: z.string().min(1).max(80),
  version: z.number().int().positive(),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  content: z.string().min(1),
})
export type ResolvedPrompt = z.infer<typeof resolvedPromptSchema>

export const itemImageSchema = z.strictObject({
  url: z.url(),
  alt: z.string().max(500).optional(),
  width: z.number().int().positive().optional(),
  height: z.number().int().positive().optional(),
})
export type JobImage = z.infer<typeof itemImageSchema>

export const brollPickSchema = z.strictObject({
  id: z.union([z.string(), z.number()]).transform(String),
  url: z.url(),
  creator: z.string().max(200),
  creatorUrl: z.url(),
  pageUrl: z.url(),
  about: z.string().max(300).optional(),
  duration: z.number().positive().optional(),
})
export type BrollPick = z.infer<typeof brollPickSchema>

export const jobMentionSchema = z.strictObject({
  source: z.enum(SOURCES),
  url: z.url(),
  title: z.string().max(500).optional(),
})
export type JobMention = z.infer<typeof jobMentionSchema>

export const MAX_JOB_MENTIONS = 10

export const ANGLE_MAX = { hook: 300, summary: 800 } as const

/** What ingest already wrote about the item; the hook stage may build a candidate from it. */
export const jobAngleSchema = z.strictObject({
  hook: z.string().min(1).max(ANGLE_MAX.hook).optional(),
  summary: z.string().min(1).max(ANGLE_MAX.summary).optional(),
})
export type JobAngle = z.infer<typeof jobAngleSchema>

export const studioCraftJobSchema = z.strictObject({
  jobId: z.string().min(1).max(128),
  itemId: z.string().min(1).max(128),
  canonicalUrl: z.url(),
  title: z.string().min(1).max(500),
  source: z.enum(SOURCES),
  /** The item's kind; picks the optional `studio.kind.*` guidance block for the writer. */
  itemKind: z.enum(['repo', 'video', 'article', 'discussion']).optional(),
  evidence: z.string().optional(),
  /** Every page the item was mentioned on; the research reads them next to the canonical url. */
  mentions: z.array(jobMentionSchema).max(MAX_JOB_MENTIONS).optional(),
  angle: jobAngleSchema.optional(),
  images: z.array(itemImageSchema).max(20),
  broll: z.array(brollPickSchema).max(20),
  profile: craftProfileSchema,
  models: z.record(z.string(), modelCardSchema),
  prompts: z.strictObject({
    system: resolvedPromptSchema,
    guide: resolvedPromptSchema,
    examples: resolvedPromptSchema,
    planTask: resolvedPromptSchema,
    sceneTask: resolvedPromptSchema,
    fixTask: resolvedPromptSchema,
    reviewTask: resolvedPromptSchema,
    imageCaptionTask: resolvedPromptSchema,
    reelContext: resolvedPromptSchema.optional(),
    planFeedbackInvalid: resolvedPromptSchema.optional(),
    planFeedbackNotJson: resolvedPromptSchema.optional(),
  }),
  promptSet: z.string().regex(/^[0-9a-f]{64}$/),
  profileRef: promptPinSchema,
  scriptPrompts: z.record(z.string().min(1).max(80), resolvedPromptSchema),
})
export type StudioCraftJob = z.infer<typeof studioCraftJobSchema>

/** Every model a role names must be resolved in the payload. */
export function assertJobComplete(job: StudioCraftJob): void {
  for (const [role, cfg] of Object.entries(job.profile.roles)) {
    if (cfg && !job.models[cfg.model])
      throw new Error(`job is missing model ${cfg.model} (${role})`)
  }
}

const sha256Schema = z.string().regex(/^[0-9a-f]{64}$/)
const countSchema = z.number().int().min(0)

/** One aggregate per (role, model, peak) from the meter's call records; calls says how many. */
export const reportLlmSchema = z.strictObject({
  role: z.string().min(1).max(40),
  model: z.string().min(1).max(64),
  calls: countSchema,
  inputTokens: countSchema,
  outputTokens: countSchema,
  cacheReadTokens: countSchema,
  cacheWriteTokens: countSchema,
  costUsd: z.number().min(0),
  peak: z.boolean(),
})

export const MAX_REPORT_REFERENCES = 6

/** A page the end card cites, with the url the card itself only shows as a host. */
export const reportReferenceSchema = z.strictObject({
  title: z.string().max(300),
  url: z.url(),
  host: z.string().max(200),
  kind: z.enum(['news', 'concept']),
})
export type ReportReference = z.infer<typeof reportReferenceSchema>

/** Which voice engine spoke, and what its GPU billed; the worker books the cost as tts spend. */
export const reportVoiceSchema = z.strictObject({
  engine: z.enum(['qwen', 'edge']),
  fallbackUsed: z.boolean(),
  gpuUsd: z.number().min(0),
  seconds: z.number().min(0),
})
export type ReportVoice = z.infer<typeof reportVoiceSchema>

/** Names, versions, hashes and numbers only: no prompt or script text may appear here. */
export const reportSchema = z.strictObject({
  jobId: z.string().min(1).max(128),
  itemId: z.string().min(1).max(128),
  pipeline: z.literal('studio-craft'),
  profile: promptPinSchema,
  promptSet: sha256Schema,
  kitVersion: z.number().int().positive(),
  prompts: z.array(
    z.strictObject({
      slot: z.string().min(1).max(40),
      name: z.string().min(1).max(80),
      version: z.number().int().positive(),
      sha256: sha256Schema,
    }),
  ),
  stages: z.array(
    z.strictObject({ name: z.string().min(1).max(40), ms: countSchema, ok: z.boolean() }),
  ),
  llm: z.array(reportLlmSchema),
  /** Model spend only: the voice's GPU cost is in `voice.gpuUsd`. */
  totalUsd: z.number().min(0),
  fallbacks: z.array(
    z.strictObject({ sceneId: z.string().min(1).max(80), reason: z.string().max(300) }),
  ),
  gateReasons: z.array(z.string().max(300)),
  warnings: z.array(z.string().max(300)),
  pexelsCredits: z.array(
    z.strictObject({ creator: z.string().max(200), creatorUrl: z.url(), pageUrl: z.url() }),
  ),
  video: z
    .strictObject({
      bytes: z.number().int().positive(),
      durationSec: z.number().positive(),
      width: z.number().int().positive(),
      height: z.number().int().positive(),
      crf: z.number().int().min(0).max(63),
    })
    .optional(),
  poster: z.strictObject({ bytes: z.number().int().positive() }).optional(),
  references: z.array(reportReferenceSchema).max(MAX_REPORT_REFERENCES).default([]),
  voice: reportVoiceSchema.optional(),
})
export type Report = z.infer<typeof reportSchema>
export type ReportLlm = z.infer<typeof reportLlmSchema>

export const JOB_STATES = ['running', 'done', 'gated', 'failed', 'absent'] as const

export const jobStateSchema = z.strictObject({
  state: z.enum(JOB_STATES),
  reasons: z.array(z.string().max(300)).optional(),
  report: reportSchema.optional(),
})
export type JobState = z.infer<typeof jobStateSchema>

export const healthSchema = z.strictObject({
  ok: z.boolean(),
  freeMemMb: countSchema,
  memTotalMb: countSchema,
  memUsedMb: countSchema,
  swapUsedMb: countSchema,
  load1: z.number().min(0),
  running: z.string().min(1).max(128).nullable(),
  version: z.string().min(1).max(64),
})
export type Health = z.infer<typeof healthSchema>

export const BOX_ERRORS = {
  busy: { status: 429, body: { error: 'busy' } },
  inProgress: { status: 409, body: { error: 'in_progress' } },
  unauthorized: { status: 401, body: { error: 'unauthorized' } },
} as const

export const boxErrorSchema = z.strictObject({
  error: z.enum(['busy', 'in_progress', 'unauthorized']),
})
export type BoxError = z.infer<typeof boxErrorSchema>

/** Meter totals do not know the model or the peak window; the box keeps call records. */
export type ReportCall = {
  role: string
  model: string
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  usd: number
  peak: boolean
}

/** Aggregates call records into report rows without losing model or peak. */
export function llmRowsFromCalls(calls: readonly ReportCall[]): ReportLlm[] {
  const rows = new Map<string, ReportLlm>()
  for (const c of calls) {
    const key = `${c.role}\u0000${c.model}\u0000${c.peak}`
    const row = rows.get(key) ?? {
      role: c.role,
      model: c.model,
      calls: 0,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      costUsd: 0,
      peak: c.peak,
    }
    row.calls += 1
    row.inputTokens += c.input
    row.outputTokens += c.output
    row.cacheReadTokens += c.cacheRead
    row.cacheWriteTokens += c.cacheWrite
    row.costUsd += c.usd
    rows.set(key, row)
  }
  return [...rows.values()]
}
