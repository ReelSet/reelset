import {
  DEFAULT_SCRIPT_METHOD,
  SCRIPT_METHODS as CORE_SCRIPT_METHODS,
  craftProfileSchema,
  type CraftProfileConfig,
} from '@reelset/core'
import { describe, expect, it } from 'vitest'
import {
  buildVersionConfig,
  builderInputSchema,
  chooseRoles,
  SCRIPT_METHODS,
  defaultScriptMethod,
  scriptMethodOf,
  estimateReelUsd,
  parseVersionLabel,
  reelsPerDay,
  suggestedPerReelUsd,
  type BuilderModel,
  type TokenProfile,
} from './version-builder'

function baseProfile(): CraftProfileConfig {
  return {
    kit: { version: 1, captions: 'studio', progress: false, sources: 'truncate' },
    script: { style: 'educational' },
    roles: {
      planner: { model: 'deepseek-flash', maxTokens: 16000, effort: 'low', thinking: 'adaptive' },
      writer: { model: 'deepseek-flash', maxTokens: 48000, effort: 'low', thinking: 'adaptive' },
      fixer: { model: 'deepseek-flash', maxTokens: 12000, thinking: 'off' },
      imageCaption: { model: 'claude-haiku-5-5', maxTokens: 1000, effort: 'low' },
    },
    prompts: {
      system: 'craft.system@1',
      guide: 'craft.guide@1',
      examples: 'craft.examples@1',
      planTask: 'craft.planTask@1',
      sceneTask: 'craft.sceneTask@1',
      fixTask: 'craft.fixTask@1',
      reviewTask: 'craft.reviewTask@1',
      imageCaptionTask: 'craft.imageCaptionTask@1',
      reelContext: 'craft.reelContext@1',
      planFeedbackInvalid: 'craft.planFeedback.invalid@1',
      planFeedbackNotJson: 'craft.planFeedback.notJson@1',
    },
    stages: {
      screenshot: true,
      broll: { enabled: true, maxClips: 4, grade: 'lime' },
      review: { rounds: 0 },
      fixRounds: 2,
      concurrency: 5,
    },
    voice: { engine: 'qwen', voice: 'genz', rate: '+0%', fallback: 'edge' },
    gate: { maxFallbackScenes: 2, requireHonestyLint: true },
    encode: { maxBytes: 36000000, crf: 24 },
    budget: { perReelUsd: 1 },
  }
}

const price = (input: number, output: number) => ({
  input,
  output,
  cacheRead: input / 20,
  cacheWrite: input * 1.25,
})

const MODELS = new Map<string, BuilderModel>([
  [
    'deepseek-flash',
    { id: 'deepseek-flash', price: price(0.15, 0.6), direct: false, maxOutput: 64000 },
  ],
  [
    'claude-sonnet-5-5',
    { id: 'claude-sonnet-5-5', price: price(2, 10), direct: true, maxOutput: 128000 },
  ],
  [
    'claude-haiku-5-5',
    { id: 'claude-haiku-5-5', price: price(0.1, 0.5), direct: true, maxOutput: 64000 },
  ],
])

const tokens = (input: number, output: number) => ({ input, output, cacheRead: 0, cacheWrite: 0 })

const TOKENS: TokenProfile = {
  reels: 5,
  perRole: {
    planner: tokens(100_000, 10_000),
    writer: tokens(200_000, 50_000),
    fixer: tokens(50_000, 5_000),
    imageCaption: tokens(20_000, 1_000),
  },
}

describe('chooseRoles', () => {
  it('puts the writer, planner and fixer on the chosen model and leaves image captions alone', () => {
    const roles = chooseRoles(
      baseProfile().roles,
      { writer: 'claude-sonnet-5-5', helpers: 'same' },
      MODELS,
    )
    expect([roles.planner.model, roles.writer.model, roles.fixer.model]).toEqual([
      'claude-sonnet-5-5',
      'claude-sonnet-5-5',
      'claude-sonnet-5-5',
    ])
    expect(roles.imageCaption?.model).toBe('claude-haiku-5-5')
  })

  it('turns thinking "off" into low adaptive thinking on a direct Claude model, which rejects disabled', () => {
    const roles = chooseRoles(
      baseProfile().roles,
      { writer: 'claude-sonnet-5-5', helpers: 'same' },
      MODELS,
    )
    expect(roles.fixer).toEqual({
      model: 'claude-sonnet-5-5',
      maxTokens: 12000,
      thinking: 'adaptive',
      effort: 'low',
    })
  })

  it('keeps the planner and fixer on their own model when asked', () => {
    const roles = chooseRoles(
      baseProfile().roles,
      { writer: 'claude-sonnet-5-5', helpers: 'keep' },
      MODELS,
    )
    expect(roles.writer.model).toBe('claude-sonnet-5-5')
    expect(roles.planner).toEqual(baseProfile().roles.planner)
    expect(roles.fixer).toEqual(baseProfile().roles.fixer)
  })

  it('caps max tokens at what the model can write', () => {
    const base = baseProfile().roles
    const roles = chooseRoles(
      { ...base, writer: { ...base.writer, maxTokens: 100_000 } },
      { writer: 'deepseek-flash', helpers: 'same' },
      MODELS,
    )
    expect(roles.writer.maxTokens).toBe(64000)
  })

  it('refuses a model that is not enabled', () => {
    expect(() =>
      chooseRoles(baseProfile().roles, { writer: 'claude-opus-5-5', helpers: 'same' }, MODELS),
    ).toThrow('claude-opus-5-5 is not available')
  })
})

describe('buildVersionConfig', () => {
  it('builds a valid profile with the new voice and budget, prompts untouched', () => {
    const config = buildVersionConfig(
      baseProfile(),
      {
        script: 'complex',
        writer: 'claude-sonnet-5-5',
        helpers: 'same',
        voice: 'edge',
        perReelUsd: 2.5,
      },
      MODELS,
    )
    expect(craftProfileSchema.safeParse(config).success).toBe(true)
    expect(config.prompts).toEqual(baseProfile().prompts)
    expect(config.voice.engine).toBe('edge')
    expect(config.voice.fallback).toBeNull()
    expect(config.budget.perReelUsd).toBe(2.5)
    expect(config.script).toEqual({ style: 'educational', method: 'complex' })
  })

  it('keeps the base voice settings when the engine does not change', () => {
    const base = { ...baseProfile(), voice: { ...baseProfile().voice, rate: '+5%' } }
    const config = buildVersionConfig(
      base,
      {
        script: 'simple',
        writer: 'deepseek-flash',
        helpers: 'same',
        voice: 'qwen',
        perReelUsd: 0.5,
      },
      MODELS,
    )
    expect(config.voice).toEqual(base.voice)
  })
})

describe('estimateReelUsd', () => {
  it('prices each role at its model', () => {
    const usd = estimateReelUsd(baseProfile().roles, TOKENS, MODELS)
    // deepseek: (350k in * 0.15 + 65k out * 0.6) / 1e6; haiku: (20k * 0.1 + 1k * 0.5) / 1e6
    expect(usd).toBeCloseTo(0.0525 + 0.039 + 0.0025, 6)
  })

  it('costs more when Sonnet writes', () => {
    const roles = chooseRoles(
      baseProfile().roles,
      { writer: 'claude-sonnet-5-5', helpers: 'keep' },
      MODELS,
    )
    // writer on sonnet: 200k * 2 + 50k * 10 = 0.9; planner + fixer on deepseek 0.0315; captions 0.0025
    expect(estimateReelUsd(roles, TOKENS, MODELS)).toBeCloseTo(0.9 + 0.0315 + 0.0025, 6)
  })

  it('is unknown without recent reels', () => {
    expect(estimateReelUsd(baseProfile().roles, { reels: 0, perRole: {} }, MODELS)).toBeNull()
  })
})

describe('suggestedPerReelUsd', () => {
  it('is about twice the estimate, rounded up to 5 cents, within bounds', () => {
    expect(suggestedPerReelUsd(0.28)).toBe(0.6)
    expect(suggestedPerReelUsd(0.05)).toBe(0.3)
    expect(suggestedPerReelUsd(8)).toBe(10)
    expect(suggestedPerReelUsd(null)).toBe(1)
  })
})

describe('reelsPerDay', () => {
  it('counts reels that can start while spent plus the per-reel hold stays in the cap', () => {
    expect(reelsPerDay(2, 1, 0.28)).toBe(4)
    expect(reelsPerDay(2, 0.6, 0.28)).toBe(6)
    expect(reelsPerDay(2, 2, 1)).toBe(1)
  })

  it('is zero when one reel holds more than the whole budget', () => {
    expect(reelsPerDay(2, 2.5, 1)).toBe(0)
  })

  it('falls back to cap over hold without an estimate', () => {
    expect(reelsPerDay(2, 0.5, null)).toBe(4)
  })
})

describe('builder input', () => {
  it('parses the form fields and the version label', () => {
    const parsed = builderInputSchema.parse({
      base: 'craft-ds@2',
      script: 'simple',
      writer: 'claude-sonnet-5-5',
      helpers: 'keep',
      voice: 'qwen',
      perReelUsd: '1.5',
      then: 'draft',
    })
    expect(parsed.perReelUsd).toBe(1.5)
    expect(parseVersionLabel(parsed.base)).toEqual({ name: 'craft-ds', version: 2 })
  })

  it('rejects a budget over $10 and a bad label', () => {
    const ok = {
      base: 'craft-ds@2',
      script: 'complex',
      writer: 'x',
      helpers: 'same',
      voice: 'qwen',
      perReelUsd: '1',
      then: 'draft',
    }
    expect(builderInputSchema.safeParse({ ...ok, perReelUsd: '11' }).success).toBe(false)
    expect(builderInputSchema.safeParse({ ...ok, base: 'craft-ds' }).success).toBe(false)
    expect(builderInputSchema.safeParse({ ...ok, script: 'viral' }).success).toBe(false)
    const { script: _script, ...noScript } = ok
    expect(builderInputSchema.safeParse(noScript).success).toBe(false)
  })
})

describe('script method', () => {
  it('lists the same methods and default as core', () => {
    expect([...SCRIPT_METHODS]).toEqual([...CORE_SCRIPT_METHODS])
    expect(scriptMethodOf({ script: { style: 'news' } })).toBe(DEFAULT_SCRIPT_METHOD)
  })

  it('reads a version saved before methods existed as the lesson pipeline', () => {
    expect(scriptMethodOf(baseProfile())).toBe('lesson')
    expect(scriptMethodOf({ script: { style: 'news', method: 'complex' } })).toBe('complex')
  })

  it('starts the form on Simple unless the base already picked simple or complex', () => {
    expect(defaultScriptMethod('lesson')).toBe('simple')
    expect(defaultScriptMethod('simple')).toBe('simple')
    expect(defaultScriptMethod('complex')).toBe('complex')
  })
})
