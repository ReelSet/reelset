import { z } from 'zod'

export const PROMPT_SLOTS = [
  'system',
  'guide',
  'examples',
  'planTask',
  'sceneTask',
  'fixTask',
  'reviewTask',
  'imageCaptionTask',
] as const
export const OPTIONAL_PROMPT_SLOTS = [
  'reelContext',
  'planFeedbackInvalid',
  'planFeedbackNotJson',
] as const
export type PromptSlot = (typeof PROMPT_SLOTS)[number] | (typeof OPTIONAL_PROMPT_SLOTS)[number]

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

export const craftProfileSchema = z.strictObject({
  kit: z.strictObject({
    version: z.number().int().positive(),
    captions: z.enum(['prod', 'studio']),
    progress: z.boolean(),
    sources: z.enum(['full', 'truncate']),
  }),
  script: z.strictObject({ style: z.enum(['educational', 'news']) }),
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
    reelContext: promptPinSchema.optional(),
    planFeedbackInvalid: promptPinSchema.optional(),
    planFeedbackNotJson: promptPinSchema.optional(),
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
    maxBytes: z.number().int().min(1_000_000).max(64 * 1024 * 1024),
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

export const studioCraftJobSchema = z.strictObject({
  jobId: z.string().min(1).max(128),
  itemId: z.string().min(1).max(128),
  canonicalUrl: z.url(),
  title: z.string().min(1).max(500),
  source: z.enum(SOURCES),
  evidence: z.string().optional(),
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
})
export type StudioCraftJob = z.infer<typeof studioCraftJobSchema>

/** Every model a role names must be resolved in the payload. */
export function assertJobComplete(job: StudioCraftJob): void {
  for (const [role, cfg] of Object.entries(job.profile.roles)) {
    if (cfg && !job.models[cfg.model]) throw new Error(`job is missing model ${cfg.model} (${role})`)
  }
}
