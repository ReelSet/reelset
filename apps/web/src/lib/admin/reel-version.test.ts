import { craftProfileSchema } from '@reelset/core'
import { describe, expect, it } from 'vitest'
import { budgetUsage, describeRecipe, recipeSummary } from './reel-version'

const role = (model: string) => ({ model, maxTokens: 4000 })
const pin = (name: string) => `${name}@1`

const config = craftProfileSchema.parse({
  kit: { version: 1, captions: 'prod', progress: true, sources: 'full' },
  script: { style: 'educational' },
  roles: {
    planner: role('deepseek-pro'),
    writer: role('deepseek-flash'),
    fixer: role('deepseek-flash'),
  },
  prompts: Object.fromEntries(
    [
      'system',
      'guide',
      'examples',
      'planTask',
      'sceneTask',
      'fixTask',
      'reviewTask',
      'imageCaptionTask',
      'reelContext',
      'planFeedbackInvalid',
      'planFeedbackNotJson',
    ].map((slot) => [slot, pin(`SECRET-${slot}`)]),
  ),
  stages: {
    screenshot: true,
    broll: { enabled: true, maxClips: 6, grade: 'warm' },
    review: { rounds: 1 },
    fixRounds: 2,
    concurrency: 4,
  },
  voice: { engine: 'edge', voice: 'en-US-AndrewNeural', rate: '+5%', fallback: null },
  gate: { maxFallbackScenes: 2, requireHonestyLint: true },
  encode: { maxBytes: 12_000_000, crf: 23 },
  budget: { perReelUsd: 0.4 },
})

const asMap = (items: { label: string; value: string }[]) =>
  Object.fromEntries(items.map((i) => [i.label, i.value]))

describe('describeRecipe', () => {
  it('says voice, models, scenes, video and gate in plain words', () => {
    const recipe = asMap(describeRecipe(config))
    expect(recipe.Script).toBe('Lesson (old)')
    expect(recipe.Voice).toBe('Edge TTS, en-US-AndrewNeural')
    expect(recipe.Models).toBe('deepseek-pro plans · deepseek-flash writes · deepseek-flash fixes')
    expect(recipe.Scenes).toBe('up to 6 b-roll clips · screenshots · 1 review round · 2 fix rounds')
    expect(recipe.Video).toBe('CRF 23 · up to 11.4 MB')
    expect(recipe['Quality gate']).toBe('up to 2 fallback scenes · honesty check on')
    expect(recipe['Per reel']).toBe('at most $0.40 of LLM spend')
  })

  it('names the voice fallback and a switched-off b-roll', () => {
    const recipe = asMap(
      describeRecipe({
        ...config,
        voice: { ...config.voice, engine: 'qwen', fallback: 'edge' },
        stages: { ...config.stages, broll: { ...config.stages.broll, enabled: false } },
      }),
    )
    expect(recipe.Voice).toBe('Qwen TTS, en-US-AndrewNeural, falls back to Edge TTS')
    expect(recipe.Scenes).toContain('no b-roll')
  })

  it('never carries prompt pins', () => {
    const text = JSON.stringify([describeRecipe(config), recipeSummary(config)])
    expect(text).not.toContain('SECRET')
  })
})

describe('recipeSummary', () => {
  it('fits the facts that tell two versions apart on one line', () => {
    expect(recipeSummary(config)).toBe(
      'Lesson (old) script · Edge TTS · CRF 23 · deepseek-flash writes · $0.40 a reel',
    )
    expect(
      recipeSummary({ ...config, script: { style: 'educational', method: 'simple' } }),
    ).toMatch(/^Simple script · /)
  })
})

describe('budgetUsage', () => {
  it('caps the bar at 100 and flags a spent budget', () => {
    expect(budgetUsage(0.5, 2)).toEqual({ spent: 0.5, cap: 2, pct: 25, over: false })
    expect(budgetUsage(2.5, 2)).toMatchObject({ pct: 100, over: true })
  })

  it('survives a zero cap', () => {
    expect(budgetUsage(1, 0)).toMatchObject({ pct: 0, over: false })
  })
})
