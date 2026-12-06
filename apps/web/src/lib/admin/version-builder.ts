import type { CraftProfileConfig, ModelPrice, ScriptMethod } from '@reelset/core'
import { z } from 'zod'

export const SCRIPT_ROLES = ['planner', 'writer', 'fixer'] as const
type ScriptRole = (typeof SCRIPT_ROLES)[number]

export type BuilderModel = { id: string; price: ModelPrice; direct: boolean; maxOutput: number }

export type TokenCounts = { input: number; output: number; cacheRead: number; cacheWrite: number }

/** Average tokens one finished craft reel used per role, from recent spend rows. */
export type TokenProfile = { reels: number; perRole: Record<string, TokenCounts> }

const PER_MILLION = 1_000_000
/** Qwen GPU narration, about $0.014 a reel; booked as tts, outside the LLM per-reel budget. */
export const QWEN_VOICE_USD = 0.014
const MIN_PER_REEL_USD = 0.3
const MAX_PER_REEL_USD = 10
// A reel with extra fix rounds can cost about twice the average, and the box stops a reel at its budget.
const PER_REEL_HEADROOM = 2

const MODEL_LABELS: Record<string, { name: string; hint: string }> = {
  'deepseek-flash': { name: 'DeepSeek Flash', hint: 'cheapest' },
  'claude-sonnet-5-5': { name: 'Claude Sonnet 5.5', hint: 'best writing' },
  'claude-haiku-5-5': { name: 'Claude Haiku 5.5', hint: 'fast and cheap' },
  'claude-opus-5-5': { name: 'Claude Opus 5.5', hint: 'most capable, priciest' },
}

// the form is a client component: a value import from @reelset/core would pull pg into the bundle
export const SCRIPT_METHODS = [
  'simple',
  'complex',
  'lesson',
] as const satisfies readonly ScriptMethod[]
const DEFAULT_SCRIPT_METHOD: ScriptMethod = 'lesson'

export const SCRIPT_METHOD_LABELS: Record<ScriptMethod, { name: string; hint: string }> = {
  simple: {
    name: 'Simple',
    hint: 'One call reads every scraped page and tells the story. Fastest and cheapest.',
  },
  complex: {
    name: 'Complex',
    hint: 'Picks the angle, runs a hook contest, then a retention pass and a fact check. About 5 calls.',
  },
  lesson: {
    name: 'Lesson (old)',
    hint: 'The original teaching pipeline: plan, research, facts, hooks and critic.',
  },
}

/** The method a version runs: one saved before methods existed runs the lesson pipeline. */
export function scriptMethodOf(config: Pick<CraftProfileConfig, 'script'>): ScriptMethod {
  return config.script.method ?? DEFAULT_SCRIPT_METHOD
}

/** The form starts on the base's method, and on Simple when the base still runs the lesson. */
export function defaultScriptMethod(base: ScriptMethod): ScriptMethod {
  return base === 'lesson' ? 'simple' : base
}

export function modelName(id: string): string {
  return MODEL_LABELS[id]?.name ?? id
}

export function modelHint(id: string): string | null {
  return MODEL_LABELS[id]?.hint ?? null
}

export const builderInputSchema = z.object({
  base: z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}@\d+$/, 'Pick a version to start from'),
  script: z.enum(SCRIPT_METHODS, 'Pick how the script is written'),
  writer: z.string().min(1).max(64),
  helpers: z.enum(['same', 'keep']),
  voice: z.enum(['qwen', 'edge']),
  perReelUsd: z.coerce.number().positive().max(MAX_PER_REEL_USD),
  then: z.enum(['draft', 'activate']),
})
export type BuilderInput = z.infer<typeof builderInputSchema>

export type BuilderChoice = Pick<
  BuilderInput,
  'script' | 'writer' | 'helpers' | 'voice' | 'perReelUsd'
>

export function parseVersionLabel(label: string): { name: string; version: number } {
  const at = label.lastIndexOf('@')
  return { name: label.slice(0, at), version: Number(label.slice(at + 1)) }
}

const QWEN_VOICE: CraftProfileConfig['voice'] = {
  engine: 'qwen',
  voice: 'genz',
  rate: '+0%',
  fallback: 'edge',
}
const EDGE_VOICE: CraftProfileConfig['voice'] = {
  engine: 'edge',
  voice: 'en-US-AndrewMultilingualNeural',
  rate: '+0%',
  fallback: null,
}

function voiceFor(base: CraftProfileConfig['voice'], choice: BuilderChoice['voice']) {
  if (base.engine === choice) return base
  return choice === 'qwen' ? QWEN_VOICE : EDGE_VOICE
}

// Direct Claude models reject thinking "disabled" (Sonnet 5.5 returns a 400), so they think a little instead.
function roleFor(
  base: CraftProfileConfig['roles'][ScriptRole],
  model: BuilderModel,
): CraftProfileConfig['roles'][ScriptRole] {
  const role = { ...base, model: model.id, maxTokens: Math.min(base.maxTokens, model.maxOutput) }
  if (model.direct && role.thinking === 'off')
    return { ...role, thinking: 'adaptive', effort: 'low' }
  return role
}

/** The base roles with the chosen writer, and the planner and fixer on it too unless kept. */
export function chooseRoles(
  base: CraftProfileConfig['roles'],
  choice: Pick<BuilderChoice, 'writer' | 'helpers'>,
  models: ReadonlyMap<string, BuilderModel>,
): CraftProfileConfig['roles'] {
  const writer = models.get(choice.writer)
  if (!writer) throw new Error(`model ${choice.writer} is not available`)
  const roles = { ...base }
  for (const role of SCRIPT_ROLES) {
    const keep = choice.helpers === 'keep' && role !== 'writer'
    const model = keep ? models.get(base[role].model) : writer
    if (!model) throw new Error(`model ${base[role].model} is not available`)
    roles[role] = roleFor(base[role], model)
  }
  return roles
}

/** The next version's recipe: the base with the chosen script method, models, voice and budget. */
export function buildVersionConfig(
  base: CraftProfileConfig,
  choice: BuilderChoice,
  models: ReadonlyMap<string, BuilderModel>,
): CraftProfileConfig {
  return {
    ...base,
    script: { ...base.script, method: choice.script },
    roles: chooseRoles(base.roles, choice, models),
    voice: voiceFor(base.voice, choice.voice),
    budget: { perReelUsd: choice.perReelUsd },
  }
}

function tokenUsd(tokens: TokenCounts, price: ModelPrice): number {
  return (
    (tokens.input * price.input +
      tokens.output * price.output +
      tokens.cacheRead * price.cacheRead +
      tokens.cacheWrite * price.cacheWrite) /
    PER_MILLION
  )
}

/**
 * Rough LLM cost of one reel under a recipe: recent token use per role priced at that role's model.
 * Off-peak prices; a different model thinks and writes a different amount, so treat it as a guide.
 */
export function estimateReelUsd(
  roles: CraftProfileConfig['roles'],
  tokens: TokenProfile,
  models: ReadonlyMap<string, BuilderModel>,
): number | null {
  if (tokens.reels === 0) return null
  let total = 0
  for (const [role, config] of Object.entries(roles)) {
    const used = tokens.perRole[role]
    const model = config ? models.get(config.model) : undefined
    if (used && model) total += tokenUsd(used, model.price)
  }
  return total
}

/** Budget the box holds back per reel: about twice the estimate, rounded up to 5 cents. */
export function suggestedPerReelUsd(estimateUsd: number | null): number {
  if (estimateUsd === null) return 1
  const padded = Math.ceil(estimateUsd * PER_REEL_HEADROOM * 20) / 20
  return Math.min(MAX_PER_REEL_USD, Math.max(MIN_PER_REEL_USD, padded))
}

/**
 * Reels a day fits: a job starts only while spent + perReelUsd stays within the cap, and each
 * finished reel spends about the estimate.
 */
export function reelsPerDay(
  capUsd: number,
  perReelUsd: number,
  estimateUsd: number | null,
): number {
  if (perReelUsd > capUsd) return 0
  if (estimateUsd === null || estimateUsd <= 0) return Math.floor(capUsd / perReelUsd)
  return Math.floor((capUsd - perReelUsd) / estimateUsd + 1e-9) + 1
}
