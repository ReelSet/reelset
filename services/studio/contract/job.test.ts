import { describe, expect, it } from 'vitest'
import {
  assertJobComplete,
  craftProfileSchema,
  modelCardSchema,
  OPTIONAL_PROMPT_SLOTS,
  PROMPT_SLOTS,
  studioCraftJobSchema,
} from './job'

const sha = 'a'.repeat(64)

function profile() {
  return {
    kit: { version: 1, captions: 'studio', progress: false, sources: 'truncate' },
    script: { style: 'educational' },
    roles: {
      planner: { model: 'deepseek-flash', maxTokens: 64000, effort: 'medium' },
      writer: { model: 'deepseek-flash', maxTokens: 64000, effort: 'medium' },
      fixer: { model: 'deepseek-flash', maxTokens: 64000, effort: 'medium' },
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
    },
    stages: {
      screenshot: true,
      broll: { enabled: true, maxClips: 4, grade: 'lime' },
      review: { rounds: 0 },
      fixRounds: 2,
      concurrency: 5,
    },
    voice: { engine: 'edge', voice: 'en-US-AndrewMultilingualNeural', rate: '+10%', fallback: null },
    gate: { maxFallbackScenes: 2, requireHonestyLint: true },
    encode: { maxBytes: 40_000_000, crf: 23 },
    budget: { perReelUsd: 0.8 },
  }
}

function card(id: string) {
  return {
    id,
    provider: 'anthropic',
    apiModel: id,
    baseUrl: null,
    keyEnv: 'CLAUDE_API_KEY',
    price: { input: 1, output: 5, cacheRead: 0.1, cacheWrite: 1.25 },
    vision: true,
    maxOutput: 64000,
  }
}

function job() {
  const prompts = Object.fromEntries(
    PROMPT_SLOTS.map((slot) => [slot, { name: `craft.${slot}`, version: 1, sha256: sha, content: 'x' }]),
  )
  return {
    jobId: 'job-1',
    itemId: 'item-1',
    canonicalUrl: 'https://example.com/a',
    title: 'A title',
    source: 'github',
    images: [],
    broll: [],
    profile: profile(),
    models: { 'deepseek-flash': card('deepseek-flash'), 'claude-haiku-5-5': card('claude-haiku-5-5') },
    prompts,
    promptSet: sha,
  }
}

describe('craftProfileSchema', () => {
  it('accepts the default craft-ds profile', () => {
    expect(craftProfileSchema.safeParse(profile()).success).toBe(true)
  })

  it('rejects unknown keys at every level', () => {
    expect(craftProfileSchema.safeParse({ ...profile(), extra: 1 }).success).toBe(false)
    const p = profile() as Record<string, any>
    p.stages.broll.extra = true
    expect(craftProfileSchema.safeParse(p).success).toBe(false)
    const q = profile() as Record<string, any>
    q.roles.planner.extra = 1
    expect(craftProfileSchema.safeParse(q).success).toBe(false)
  })

  it('rejects bad prompt pins and roles outside the contract', () => {
    const p = profile() as Record<string, any>
    p.prompts.system = 'craft.system'
    expect(craftProfileSchema.safeParse(p).success).toBe(false)
    const q = profile() as Record<string, any>
    q.roles.author = q.roles.writer
    expect(craftProfileSchema.safeParse(q).success).toBe(false)
  })

  it('requires planner, writer and fixer and allows a reviewer', () => {
    const p = profile() as Record<string, any>
    delete p.roles.fixer
    expect(craftProfileSchema.safeParse(p).success).toBe(false)
    const q = profile() as Record<string, any>
    q.roles.reviewer = { model: 'claude-sonnet-5-5', maxTokens: 8000, thinking: 'adaptive' }
    expect(craftProfileSchema.safeParse(q).success).toBe(true)
  })

  it('bounds the encode size at the worker cap', () => {
    const p = profile() as Record<string, any>
    p.encode.maxBytes = 65 * 1024 * 1024
    expect(craftProfileSchema.safeParse(p).success).toBe(false)
  })
})

describe('modelCardSchema', () => {
  it('accepts a card with a peak window', () => {
    const c = card('deepseek-flash') as Record<string, any>
    c.price.peak = { days: [1, 2, 3], utcHours: [2, 3], factor: 2 }
    expect(modelCardSchema.safeParse(c).success).toBe(true)
  })

  it('rejects a card that carries a key or an unknown field', () => {
    expect(modelCardSchema.safeParse({ ...card('x'), apiKey: 'secret' }).success).toBe(false)
  })

  it('requires keyEnv to be an env var name', () => {
    expect(modelCardSchema.safeParse({ ...card('x'), keyEnv: 'sk-live-123' }).success).toBe(false)
  })
})

describe('studioCraftJobSchema', () => {
  it('parses a full payload', () => {
    const parsed = studioCraftJobSchema.parse(job())
    expect(parsed.source).toBe('github')
    expect(() => assertJobComplete(parsed)).not.toThrow()
  })

  it('rejects an unknown source and unknown keys', () => {
    expect(studioCraftJobSchema.safeParse({ ...job(), source: 'twitter' }).success).toBe(false)
    expect(studioCraftJobSchema.safeParse({ ...job(), secret: 'x' }).success).toBe(false)
  })

  it('rejects a prompt with a malformed hash', () => {
    const j = job() as Record<string, any>
    j.prompts.system.sha256 = 'nope'
    expect(studioCraftJobSchema.safeParse(j).success).toBe(false)
  })

  it('requires every prompt slot', () => {
    const j = job() as Record<string, any>
    delete j.prompts.fixTask
    expect(studioCraftJobSchema.safeParse(j).success).toBe(false)
  })

  it('carries optional prompt slots when the profile pins them and not otherwise', () => {
    const p = profile() as Record<string, any>
    p.prompts.reelContext = 'craft.reelContext@1'
    expect(craftProfileSchema.safeParse(p).success).toBe(true)
    expect([...OPTIONAL_PROMPT_SLOTS].sort()).toEqual([
      'planFeedbackInvalid',
      'planFeedbackNotJson',
      'reelContext',
    ])

    const j = job() as Record<string, any>
    j.prompts.reelContext = { name: 'craft.reelContext', version: 1, sha256: sha, content: 'x' }
    expect(studioCraftJobSchema.safeParse(j).success).toBe(true)
    j.prompts.notASlot = { name: 'x', version: 1, sha256: sha, content: 'x' }
    expect(studioCraftJobSchema.safeParse(j).success).toBe(false)
  })

  it('assertJobComplete names the missing model and never any content', () => {
    const k = job() as Record<string, any>
    delete k.models['deepseek-flash']
    expect(() => assertJobComplete(studioCraftJobSchema.parse(k))).toThrow('deepseek-flash')
  })

  it('accepts evidence, images and broll', () => {
    const j = {
      ...job(),
      evidence: 'notes',
      images: [{ url: 'https://example.com/i.png', alt: 'a' }],
      broll: [
        {
          id: 123,
          url: 'https://videos.pexels.com/v.mp4',
          creator: 'Jo',
          creatorUrl: 'https://www.pexels.com/@jo',
          pageUrl: 'https://www.pexels.com/video/1',
        },
      ],
    }
    const parsed = studioCraftJobSchema.parse(j)
    expect(parsed.broll[0]!.id).toBe('123')
  })
})
