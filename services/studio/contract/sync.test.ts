import { describe, expect, it } from 'vitest'
import {
  CRAFT_OPTIONAL_PROMPT_SLOTS,
  CRAFT_PROMPT_SLOTS,
  MAX_CRAFT_ENCODE_BYTES,
  craftProfileSchema as coreSchema,
  llmModelInputSchema,
} from '../../../packages/core/src/domain/craft-profile'
import {
  OPTIONAL_PROMPT_SLOTS,
  PROMPT_SLOTS,
  craftProfileSchema as boxSchema,
  modelCardSchema,
} from './job'

type Json = Record<string, any>

function defaultProfile(): Json {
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
    voice: {
      engine: 'edge',
      voice: 'en-US-AndrewMultilingualNeural',
      rate: '+10%',
      fallback: null,
    },
    gate: { maxFallbackScenes: 2, requireHonestyLint: true },
    encode: { maxBytes: 36_000_000, crf: 24 },
    budget: { perReelUsd: 1.0 },
  }
}

const good: [string, (p: Json) => void][] = [
  ['the default profile', () => {}],
  [
    'an author prompt slot pinned to a later version',
    (p) => (p.prompts.reelContext = 'craft.reelContext@2'),
  ],
  [
    'a reviewer role and review rounds',
    (p) => {
      p.roles.reviewer = { model: 'claude-sonnet-5-5', maxTokens: 8000, thinking: 'adaptive' }
      p.stages.review.rounds = 1
    },
  ],
  ['no imageCaption role', (p) => delete p.roles.imageCaption],
  ['the simple script method', (p) => (p.script.method = 'simple')],
  ['the complex script method', (p) => (p.script.method = 'complex')],
  ['the lesson script method', (p) => (p.script.method = 'lesson')],
  [
    'news style, full sources, prod captions',
    (p) => {
      p.script.style = 'news'
      p.kit.sources = 'full'
      p.kit.captions = 'prod'
    },
  ],
  [
    'the crf range ends',
    (p) => {
      p.encode.crf = 15
      p.stages.concurrency = 16
      p.budget.perReelUsd = 10
    },
  ],
  [
    'an unsupported kit version (resolution refuses it, not the schema)',
    (p) => (p.kit.version = 99),
  ],
  ['the encode cap exactly', (p) => (p.encode.maxBytes = MAX_CRAFT_ENCODE_BYTES)],
  [
    'qwen voice with an edge fallback',
    (p) => {
      p.voice.engine = 'qwen'
      p.voice.fallback = 'edge'
    },
  ],
]

const bad: [string, (p: Json) => void][] = [
  ['an unknown top-level key', (p) => (p.extra = true)],
  ['an unknown nested key', (p) => (p.stages.broll.surprise = 1)],
  ['an unknown role key', (p) => (p.roles.writer.temperature = 0.2)],
  ['an unknown role', (p) => (p.roles.author = p.roles.writer)],
  ['an unknown prompt slot', (p) => (p.prompts.rawText = 'craft.x@1')],
  ['an unpinned prompt', (p) => (p.prompts.system = 'craft.system')],
  ['a prompt pinned to latest', (p) => (p.prompts.guide = 'craft.guide@latest')],
  ['a prompt pinned to version 0', (p) => (p.prompts.fixTask = 'craft.fixTask@0')],
  ['a missing required prompt slot', (p) => delete p.prompts.sceneTask],
  ['a missing reelContext pin', (p) => delete p.prompts.reelContext],
  ['a missing planFeedbackInvalid pin', (p) => delete p.prompts.planFeedbackInvalid],
  ['a missing planFeedbackNotJson pin', (p) => delete p.prompts.planFeedbackNotJson],
  ['an unpinned optional prompt', (p) => (p.prompts.reelContext = 'craft.reelContext')],
  ['a zero kit version', (p) => (p.kit.version = 0)],
  ['a fractional kit version', (p) => (p.kit.version = 1.5)],
  ['a string kit version', (p) => (p.kit.version = '1')],
  ['an unknown caption mode', (p) => (p.kit.captions = 'neon')],
  ['an unknown script method', (p) => (p.script.method = 'viral')],
  ['a missing fixer role', (p) => delete p.roles.fixer],
  ['an unknown thinking mode', (p) => (p.roles.planner.thinking = 'max')],
  ['zero concurrency', (p) => (p.stages.concurrency = 0)],
  ['an unknown b-roll grade', (p) => (p.stages.broll.grade = 'neon')],
  ['a voice rate without a sign', (p) => (p.voice.rate = '10%')],
  ['a crf out of range', (p) => (p.encode.crf = 80)],
  ['an encode size over the worker cap', (p) => (p.encode.maxBytes = MAX_CRAFT_ENCODE_BYTES + 1)],
  ['a crf just under the range', (p) => (p.encode.crf = 14)],
  ['a crf just over the range', (p) => (p.encode.crf = 36)],
  ['too many b-roll clips', (p) => (p.stages.broll.maxClips = 13)],
  ['too many review rounds', (p) => (p.stages.review.rounds = 4)],
  ['too many fix rounds', (p) => (p.stages.fixRounds = 6)],
  ['too much concurrency', (p) => (p.stages.concurrency = 17)],
  ['too many output tokens', (p) => (p.roles.writer.maxTokens = 200_001)],
  ['a budget over the ceiling', (p) => (p.budget.perReelUsd = 10.01)],
  ['an encode size under the floor', (p) => (p.encode.maxBytes = 999_999)],
  ['a zero budget', (p) => (p.budget.perReelUsd = 0)],
]

const paths = (error: { issues: { path: PropertyKey[] }[] }) =>
  error.issues.map((i) => i.path.join('.')).sort()

describe('core and box profile schemas stay in sync', () => {
  it.each(good)('both accept %s and parse it to the same value', (_name, mutate) => {
    const profile = defaultProfile()
    mutate(profile)
    const core = coreSchema.safeParse(profile)
    const box = boxSchema.safeParse(profile)
    expect(core.success).toBe(true)
    expect(box.success).toBe(true)
    if (core.success && box.success) expect(box.data).toEqual(core.data)
  })

  it.each(bad)('both reject %s, at the same place', (_name, mutate) => {
    const profile = defaultProfile()
    mutate(profile)
    const core = coreSchema.safeParse(profile)
    const box = boxSchema.safeParse(profile)
    expect(core.success).toBe(false)
    expect(box.success).toBe(false)
    if (!core.success && !box.success) expect(paths(box.error)).toEqual(paths(core.error))
  })

  it('name the same prompt slots', () => {
    expect([...PROMPT_SLOTS]).toEqual([...CRAFT_PROMPT_SLOTS])
    expect([...OPTIONAL_PROMPT_SLOTS]).toEqual([...CRAFT_OPTIONAL_PROMPT_SLOTS])
  })
})

describe('core model rows and box model cards stay in sync', () => {
  const row = (): Json => ({
    id: 'deepseek-flash',
    provider: 'anthropic',
    apiModel: 'deepseek-v4-flash',
    baseUrl: 'https://api.deepseek.com/anthropic',
    keyEnv: 'DEEPSEEK_API_KEY',
    price: {
      input: 0.15,
      output: 0.6,
      cacheRead: 0.003,
      cacheWrite: 0.15,
      peak: { days: [1, 2, 3, 4, 5], utcHours: [1, 2, 3, 6, 7, 8, 9], factor: 2 },
    },
    vision: false,
    maxOutput: 64000,
    enabled: true,
  })
  const toCard = (r: Json) => {
    const { enabled: _enabled, ...card } = r
    return card
  }
  const cases: [string, (r: Json) => void, boolean][] = [
    ['a full row', () => {}, true],
    ['no base url', (r) => (r.baseUrl = null), true],
    ['a key instead of an env var name', (r) => (r.keyEnv = 'sk-live-123'), false],
    ['an unknown field', (r) => (r.apiKey = 'x'), false],
    ['an unknown provider', (r) => (r.provider = 'openai'), false],
    ['a bad peak window', (r) => (r.price.peak.utcHours = [25]), false],
  ]
  it.each(cases)('both treat %s alike', (_name, mutate, ok) => {
    const r = row()
    mutate(r)
    expect(llmModelInputSchema.safeParse(r).success).toBe(ok)
    expect(modelCardSchema.safeParse(toCard(r)).success).toBe(ok)
  })
})
