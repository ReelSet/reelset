import { describe, expect, it } from 'vitest'
import {
  CRAFT_OPTIONAL_PROMPT_SLOTS,
  CRAFT_PROMPT_SLOTS,
  CRAFT_SLOT_KINDS,
  CRAFT_SUPPORTED_KIT_VERSIONS,
  craftProfileSchema,
  llmModelInputSchema,
  parsePromptPin,
  promptSetHash,
  type ResolvedPrompt,
} from './craft-profile'
import { craftProfileFixture } from './craft-profile.fixtures'

describe('craftProfileSchema', () => {
  it('accepts the craft-ds recipe', () => {
    const parsed = craftProfileSchema.parse(craftProfileFixture())
    expect(parsed.roles.planner.model).toBe('deepseek-flash')
    expect(parsed.prompts.system).toBe('craft.system@1')
  })

  it('lets reviewer and imageCaption be absent but requires planner, writer and fixer', () => {
    const cfg = craftProfileFixture()
    delete cfg.roles.imageCaption
    expect(craftProfileSchema.safeParse(cfg).success).toBe(true)
    const noFixer = structuredClone(cfg) as unknown as { roles: Record<string, unknown> }
    delete noFixer.roles['fixer']
    expect(craftProfileSchema.safeParse(noFixer).success).toBe(false)
  })

  it('rejects unknown keys at every level', () => {
    const top = { ...craftProfileFixture(), extra: 1 }
    expect(craftProfileSchema.safeParse(top).success).toBe(false)

    const nested = craftProfileFixture() as unknown as Record<string, Record<string, unknown>>
    nested['stages']!['surprise'] = true
    expect(craftProfileSchema.safeParse(nested).success).toBe(false)

    const role = craftProfileFixture() as unknown as { roles: { writer: Record<string, unknown> } }
    role.roles.writer['temperature'] = 0.2
    expect(craftProfileSchema.safeParse(role).success).toBe(false)

    const slot = craftProfileFixture() as unknown as { prompts: Record<string, unknown> }
    slot.prompts['rawText'] = 'craft.x@1'
    expect(craftProfileSchema.safeParse(slot).success).toBe(false)
  })

  it('rejects prompts that are not pinned to a name@version', () => {
    for (const bad of [
      'craft.system',
      'craft.system@',
      'craft.system@0',
      'craft.system@latest',
      '@1',
    ]) {
      const cfg = craftProfileFixture()
      cfg.prompts.system = bad as never
      expect(craftProfileSchema.safeParse(cfg).success, bad).toBe(false)
    }
  })

  it('requires every prompt slot to be pinned', () => {
    const cfg = craftProfileFixture() as unknown as { prompts: Record<string, unknown> }
    delete cfg.prompts['fixTask']
    expect(craftProfileSchema.safeParse(cfg).success).toBe(false)
  })

  it('bounds the numbers a bad edit could blow up', () => {
    const cases: ((c: ReturnType<typeof craftProfileFixture>) => void)[] = [
      (c) => (c.stages.concurrency = 0),
      (c) => (c.stages.fixRounds = -1),
      (c) => (c.encode.crf = 80),
      (c) => (c.encode.maxBytes = 200_000_000),
      (c) => (c.budget.perReelUsd = 0),
      (c) => (c.roles.writer.maxTokens = 0),
      (c) => (c.voice.rate = 'fast'),
      (c) => (c.stages.broll.grade = 'neon' as never),
    ]
    for (const mutate of cases) {
      const cfg = craftProfileFixture()
      mutate(cfg)
      expect(craftProfileSchema.safeParse(cfg).success).toBe(false)
    }
  })

  it('parses an unsupported kit version here and leaves the refusal to resolution', () => {
    const cfg = craftProfileFixture()
    cfg.kit.version = 99
    expect(craftProfileSchema.safeParse(cfg).success).toBe(true)
    expect(CRAFT_SUPPORTED_KIT_VERSIONS).toContain(1)
    expect(CRAFT_SUPPORTED_KIT_VERSIONS).not.toContain(99)
  })
})

describe('author prompt slots', () => {
  const AUTHOR_SLOTS = ['planFeedbackInvalid', 'planFeedbackNotJson', 'reelContext']

  it('lists the three slots the author stage reads beyond the base eight', () => {
    expect([...CRAFT_OPTIONAL_PROMPT_SLOTS].sort()).toEqual(AUTHOR_SLOTS)
    for (const slot of CRAFT_OPTIONAL_PROMPT_SLOTS) {
      expect(CRAFT_PROMPT_SLOTS as readonly string[]).not.toContain(slot)
      expect(CRAFT_SLOT_KINDS[slot]).toBe('task')
    }
  })

  it('pins them in the fixture and accepts any pinned version', () => {
    const cfg = craftProfileFixture()
    expect(cfg.prompts.reelContext).toBe('craft.reelContext@1')
    expect(cfg.prompts.planFeedbackInvalid).toBe('craft.planFeedback.invalid@1')
    expect(cfg.prompts.planFeedbackNotJson).toBe('craft.planFeedback.notJson@1')
    cfg.prompts.reelContext = 'craft.reelContext@2'
    expect(craftProfileSchema.safeParse(cfg).success).toBe(true)
  })

  it.each(AUTHOR_SLOTS)('rejects a profile that does not pin %s', (slot) => {
    const cfg = craftProfileFixture() as unknown as { prompts: Record<string, string> }
    delete cfg.prompts[slot]
    const parsed = craftProfileSchema.safeParse(cfg)
    expect(parsed.success).toBe(false)
    if (!parsed.success) expect(parsed.error.issues[0]?.path).toEqual(['prompts', slot])
  })

  it('still pins them as name@version', () => {
    const cfg = craftProfileFixture() as unknown as { prompts: Record<string, string> }
    cfg.prompts['reelContext'] = 'craft.reelContext'
    expect(craftProfileSchema.safeParse(cfg).success).toBe(false)
  })
})

describe('parsePromptPin', () => {
  it('splits name and version', () => {
    expect(parsePromptPin('craft.system@12')).toEqual({ name: 'craft.system', version: 12 })
  })
  it('throws on a malformed pin without echoing more than the pin', () => {
    expect(() => parsePromptPin('nope')).toThrow(/prompt pin/)
  })
})

describe('promptSetHash', () => {
  const prompt = (slot: string, version: number, sha256: string): [string, ResolvedPrompt] => [
    slot,
    { name: `craft.${slot}`, version, sha256, content: `body of ${slot}` },
  ]
  const set = () =>
    Object.fromEntries([
      prompt('system', 1, 'a'.repeat(64)),
      prompt('guide', 2, 'b'.repeat(64)),
      prompt('planTask', 1, 'c'.repeat(64)),
    ])

  it('is a stable sha256 regardless of key order', async () => {
    const forward = await promptSetHash(set())
    const reversed = await promptSetHash(Object.fromEntries(Object.entries(set()).reverse()))
    expect(forward).toMatch(/^[0-9a-f]{64}$/)
    expect(reversed).toBe(forward)
  })

  it('moves when a version or content hash moves, and ignores the content text itself', async () => {
    const base = await promptSetHash(set())
    const bumped = set()
    bumped['guide'] = { ...bumped['guide']!, version: 3 }
    expect(await promptSetHash(bumped)).not.toBe(base)
    const rehashed = set()
    rehashed['system'] = { ...rehashed['system']!, sha256: 'd'.repeat(64) }
    expect(await promptSetHash(rehashed)).not.toBe(base)
    const retexted = set()
    retexted['system'] = { ...retexted['system']!, content: 'something else entirely' }
    expect(await promptSetHash(retexted)).toBe(base)
  })

  it('knows all eight slots', () => {
    expect(CRAFT_PROMPT_SLOTS).toHaveLength(8)
  })
})

describe('llmModelInputSchema', () => {
  const model = {
    id: 'deepseek-flash',
    provider: 'anthropic' as const,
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
  }

  it('accepts a model card with a peak rule', () => {
    expect(llmModelInputSchema.safeParse(model).success).toBe(true)
  })

  it('takes the env var name of the key, never a key-looking value', () => {
    expect(llmModelInputSchema.safeParse({ ...model, keyEnv: 'sk-ant-abc123' }).success).toBe(false)
    expect(llmModelInputSchema.safeParse({ ...model, keyEnv: 'lowercase' }).success).toBe(false)
  })

  it('rejects unknown providers and negative prices', () => {
    expect(llmModelInputSchema.safeParse({ ...model, provider: 'openai' }).success).toBe(false)
    expect(
      llmModelInputSchema.safeParse({ ...model, price: { ...model.price, input: -1 } }).success,
    ).toBe(false)
  })
})
