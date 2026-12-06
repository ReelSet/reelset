import type { CraftProfileConfig, ReelPipelineId } from '@reelset/core'
import { fmtBytes } from './format'
import { SCRIPT_METHOD_LABELS, scriptMethodOf } from './version-builder'

export const fmtMoney = (usd: number) => `$${usd.toFixed(2)}`

export type RecipeItem = { label: string; value: string }

export const PIPELINE_LABELS: Record<ReelPipelineId, { name: string; runsOn: string }> = {
  'studio-craft': { name: 'Studio craft', runsOn: 'the Hetzner studio box' },
  classic: { name: 'Classic', runsOn: 'the original render box' },
}

const VOICE_ENGINE_LABELS: Record<string, string> = { edge: 'Edge TTS', qwen: 'Qwen TTS' }

const ROLE_ORDER = ['planner', 'writer', 'fixer', 'reviewer', 'imageCaption'] as const
const ROLE_LABELS: Record<(typeof ROLE_ORDER)[number], string> = {
  planner: 'plans',
  writer: 'writes',
  fixer: 'fixes',
  reviewer: 'reviews',
  imageCaption: 'captions images',
}

const STYLE_LABELS: Record<string, string> = { educational: 'Educational', news: 'News' }

const engineLabel = (engine: string) => VOICE_ENGINE_LABELS[engine] ?? engine

const methodLabel = (config: Pick<CraftProfileConfig, 'script'>) =>
  SCRIPT_METHOD_LABELS[scriptMethodOf(config)].name

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`

function voiceText(voice: CraftProfileConfig['voice']): string {
  const base = `${engineLabel(voice.engine)}, ${voice.voice}`
  return voice.fallback ? `${base}, falls back to ${engineLabel(voice.fallback)}` : base
}

function modelsText(roles: CraftProfileConfig['roles']): string {
  return ROLE_ORDER.flatMap((role) => {
    const config = roles[role]
    return config ? [`${config.model} ${ROLE_LABELS[role]}`] : []
  }).join(' · ')
}

function scenesText(stages: CraftProfileConfig['stages']): string {
  const { broll, review, fixRounds } = stages
  const parts = [
    broll.enabled ? `up to ${plural(broll.maxClips, 'b-roll clip')}` : 'no b-roll',
    stages.screenshot ? 'screenshots' : 'no screenshots',
    review.rounds > 0 ? plural(review.rounds, 'review round') : 'no review',
    fixRounds > 0 ? plural(fixRounds, 'fix round') : 'no fix rounds',
  ]
  return parts.join(' · ')
}

function gateText(gate: CraftProfileConfig['gate']): string {
  const fallback = `up to ${plural(gate.maxFallbackScenes, 'fallback scene')}`
  return `${fallback} · honesty check ${gate.requireHonestyLint ? 'on' : 'off'}`
}

/** Plain-words recipe of a profile: names, models, numbers; never prompt text or pins. */
export function describeRecipe(config: CraftProfileConfig): RecipeItem[] {
  return [
    { label: 'Script', value: methodLabel(config) },
    { label: 'Voice', value: voiceText(config.voice) },
    { label: 'Style', value: STYLE_LABELS[config.script.style] ?? config.script.style },
    { label: 'Models', value: modelsText(config.roles) },
    { label: 'Scenes', value: scenesText(config.stages) },
    {
      label: 'Video',
      value: `CRF ${config.encode.crf} · up to ${fmtBytes(config.encode.maxBytes)}`,
    },
    { label: 'Quality gate', value: gateText(config.gate) },
    { label: 'Per reel', value: `at most ${fmtMoney(config.budget.perReelUsd)} of LLM spend` },
  ]
}

/** One line for a version row, enough to tell two versions apart. */
export function recipeSummary(config: CraftProfileConfig): string {
  return [
    `${methodLabel(config)} script`,
    engineLabel(config.voice.engine),
    `CRF ${config.encode.crf}`,
    `${config.roles.writer.model} writes`,
    `${fmtMoney(config.budget.perReelUsd)} a reel`,
  ].join(' · ')
}

export type BudgetUsage = { spent: number; cap: number; pct: number; over: boolean }

export function budgetUsage(spent: number, cap: number): BudgetUsage {
  const pct = cap > 0 ? Math.min(100, Math.round((spent / cap) * 100)) : 0
  return { spent, cap, pct, over: cap > 0 && spent >= cap }
}

export function versionLabel(name: string, version: number): string {
  return `${name}@${version}`
}
