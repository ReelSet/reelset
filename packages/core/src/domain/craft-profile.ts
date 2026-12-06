import { z } from 'zod'
import { contentHash } from './hash'

export const CRAFT_SUPPORTED_KIT_VERSIONS: readonly number[] = [1]

export const CRAFT_PROMPT_SLOTS = [
  'system',
  'guide',
  'examples',
  'planTask',
  'sceneTask',
  'fixTask',
  'reviewTask',
  'imageCaptionTask',
] as const
export type RequiredPromptSlot = (typeof CRAFT_PROMPT_SLOTS)[number]

/** Pinned by every profile: the author stage reads them, so a job without them cannot run. */
export const CRAFT_OPTIONAL_PROMPT_SLOTS = [
  'reelContext',
  'planFeedbackInvalid',
  'planFeedbackNotJson',
] as const
export type OptionalPromptSlot = (typeof CRAFT_OPTIONAL_PROMPT_SLOTS)[number]
export type PromptSlot = RequiredPromptSlot | OptionalPromptSlot

export const STUDIO_PROMPT_KINDS = ['system', 'guide', 'example', 'task'] as const
export type StudioPromptKind = (typeof STUDIO_PROMPT_KINDS)[number]

export const CRAFT_SLOT_KINDS: Record<PromptSlot, StudioPromptKind> = {
  system: 'system',
  guide: 'guide',
  examples: 'example',
  planTask: 'task',
  sceneTask: 'task',
  fixTask: 'task',
  reviewTask: 'task',
  imageCaptionTask: 'task',
  reelContext: 'task',
  planFeedbackInvalid: 'task',
  planFeedbackNotJson: 'task',
}

export const CRAFT_ROLES = ['planner', 'writer', 'fixer', 'reviewer', 'imageCaption'] as const
export type CraftRole = (typeof CRAFT_ROLES)[number]

/** Roles that send images to the model, so the model must have vision. */
export const CRAFT_VISION_ROLES: readonly CraftRole[] = ['reviewer', 'imageCaption']

export const MAX_CRAFT_ENCODE_BYTES = 64 * 1024 * 1024

export type PromptPin = `${string}@${number}`

const PIN_RE = /^([A-Za-z0-9][A-Za-z0-9._-]{0,79})@([1-9][0-9]{0,8})$/
export const STUDIO_PROMPT_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/

const promptPinSchema = z.custom<PromptPin>(
  (value) => typeof value === 'string' && PIN_RE.test(value),
  'Pin a prompt as name@version, for example craft.system@1',
)

export function parsePromptPin(pin: string): { name: string; version: number } {
  const match = PIN_RE.exec(pin)
  if (!match) throw new Error(`invalid prompt pin: ${pin.slice(0, 120)}`)
  return { name: match[1]!, version: Number(match[2]) }
}

const roleSchema = z.strictObject({
  model: z.string().min(1).max(64),
  maxTokens: z.number().int().min(1).max(200_000),
  effort: z.enum(['low', 'medium', 'high']).optional(),
  thinking: z.enum(['adaptive', 'off']).optional(),
})
export type RoleConfig = z.infer<typeof roleSchema>

/**
 * How the box writes the script. `lesson` is the original teaching pipeline (plan, research, facts,
 * hooks, critic); `simple` is one call over the scraped sources; `complex` adds angle, hook,
 * retention and fact-check passes. A profile without a method keeps `lesson`.
 */
export const SCRIPT_METHODS = ['simple', 'complex', 'lesson'] as const
export type ScriptMethod = (typeof SCRIPT_METHODS)[number]
export const DEFAULT_SCRIPT_METHOD: ScriptMethod = 'lesson'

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
    planner: roleSchema,
    writer: roleSchema,
    fixer: roleSchema,
    reviewer: roleSchema.optional(),
    imageCaption: roleSchema.optional(),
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
    maxBytes: z.number().int().min(1_000_000).max(MAX_CRAFT_ENCODE_BYTES),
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

export const llmModelInputSchema = z.strictObject({
  id: z.string().regex(/^[a-z0-9][a-z0-9.-]{0,63}$/),
  provider: z.enum(['anthropic']),
  apiModel: z.string().min(1).max(80),
  baseUrl: z.url().nullable(),
  keyEnv: z.string().regex(/^[A-Z][A-Z0-9_]{0,63}$/, 'Name of the env var holding the key'),
  price: modelPriceSchema,
  vision: z.boolean(),
  maxOutput: z.number().int().positive(),
  enabled: z.boolean(),
})
export type LlmModelInput = z.infer<typeof llmModelInputSchema>

export type ResolvedModel = Omit<LlmModelInput, 'enabled'>

export type ResolvedPrompt = { name: string; version: number; sha256: string; content: string }

export type ResolvedPrompts = Record<RequiredPromptSlot, ResolvedPrompt> &
  Partial<Record<OptionalPromptSlot, ResolvedPrompt>>

/** Stable over slot order; hashes pins and content hashes, so it moves exactly when a prompt does. */
export function promptSetHash(prompts: Record<string, ResolvedPrompt>): Promise<string> {
  const parts = Object.keys(prompts)
    .sort()
    .map((slot) => {
      const p = prompts[slot]!
      return `${slot}=${p.name}@${p.version}:${p.sha256}`
    })
  return contentHash(parts)
}
