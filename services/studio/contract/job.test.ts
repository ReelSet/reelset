import { describe, expect, it } from 'vitest'
import {
  assertJobComplete,
  BOX_ERRORS,
  boxErrorSchema,
  craftProfileSchema,
  healthSchema,
  JOB_STATES,
  jobStateSchema,
  llmRowsFromCalls,
  modelCardSchema,
  OPTIONAL_PROMPT_SLOTS,
  PROMPT_SLOTS,
  reportSchema,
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
    PROMPT_SLOTS.map((slot) => [
      slot,
      { name: `craft.${slot}`, version: 1, sha256: sha, content: 'x' },
    ]),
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
    models: {
      'deepseek-flash': card('deepseek-flash'),
      'claude-haiku-5-5': card('claude-haiku-5-5'),
    },
    prompts,
    promptSet: sha,
    profileRef: 'craft-ds@1',
    scriptPrompts: {
      'studio.plan.tail': { name: 'studio.plan.tail', version: 3, sha256: sha, content: 'x' },
    },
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

  it.each(['reelContext', 'planFeedbackInvalid', 'planFeedbackNotJson'])(
    'rejects a profile that does not pin %s',
    (slot) => {
      const p = profile() as Record<string, any>
      expect(craftProfileSchema.safeParse(p).success).toBe(true)
      delete p.prompts[slot]
      expect(craftProfileSchema.safeParse(p).success).toBe(false)
    },
  )

  it('lists the three author slots beyond the base eight', () => {
    expect([...OPTIONAL_PROMPT_SLOTS].sort()).toEqual([
      'planFeedbackInvalid',
      'planFeedbackNotJson',
      'reelContext',
    ])
  })

  it('carries optional prompt slots when the job resolves them and not otherwise', () => {
    const j = job() as Record<string, any>
    j.prompts.reelContext = { name: 'craft.reelContext', version: 1, sha256: sha, content: 'x' }
    expect(studioCraftJobSchema.safeParse(j).success).toBe(true)
    j.prompts.notASlot = { name: 'x', version: 1, sha256: sha, content: 'x' }
    expect(studioCraftJobSchema.safeParse(j).success).toBe(false)
  })

  it('carries the profile pin and the script pipeline rows by name', () => {
    const parsed = studioCraftJobSchema.parse(job())
    expect(parsed.profileRef).toBe('craft-ds@1')
    expect(parsed.scriptPrompts['studio.plan.tail']!.version).toBe(3)
    const { profileRef: _p, ...noRef } = job()
    expect(studioCraftJobSchema.safeParse(noRef).success).toBe(false)
    const { scriptPrompts: _s, ...noScript } = job()
    expect(studioCraftJobSchema.safeParse(noScript).success).toBe(false)
    expect(studioCraftJobSchema.safeParse({ ...job(), profileRef: 'craft-ds' }).success).toBe(false)
    const bad = job() as Record<string, any>
    bad.scriptPrompts['studio.plan.tail'].sha256 = 'nope'
    expect(studioCraftJobSchema.safeParse(bad).success).toBe(false)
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

  it('takes mentions as an optional list of at most ten with a strict shape', () => {
    expect(studioCraftJobSchema.parse(job()).mentions).toBeUndefined()
    const mention = { source: 'hn', url: 'https://news.ycombinator.com/item?id=1' }
    const ok = studioCraftJobSchema.parse({
      ...job(),
      mentions: [mention, { ...mention, title: 'T' }],
    })
    expect(ok.mentions).toHaveLength(2)
    const parse = (mentions: unknown) => studioCraftJobSchema.safeParse({ ...job(), mentions })
    expect(parse(Array(11).fill(mention)).success).toBe(false)
    expect(parse([{ ...mention, source: 'blog' }]).success).toBe(false)
    expect(parse([{ ...mention, url: 'nope' }]).success).toBe(false)
    expect(parse([{ ...mention, extra: 1 }]).success).toBe(false)
  })
})

describe('box contract', () => {
  const report = () => ({
    jobId: 'job-1',
    itemId: 'item-1',
    pipeline: 'studio-craft',
    profile: 'craft-ds@3',
    promptSet: sha,
    kitVersion: 1,
    prompts: [{ slot: 'system', name: 'craft.system', version: 1, sha256: sha }],
    stages: [{ name: 'author', ms: 1200, ok: true }],
    llm: [
      {
        role: 'planner',
        model: 'deepseek-flash',
        calls: 2,
        inputTokens: 10,
        outputTokens: 5,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        costUsd: 0.01,
        peak: false,
      },
    ],
    totalUsd: 0.01,
    fallbacks: [{ sceneId: 's3', reason: 'compile' }],
    gateReasons: [],
    warnings: [],
    pexelsCredits: [
      {
        creator: 'Jo',
        creatorUrl: 'https://www.pexels.com/@jo',
        pageUrl: 'https://www.pexels.com/video/1',
      },
    ],
    video: { bytes: 5_000_000, durationSec: 41.2, width: 1080, height: 1920, crf: 23 },
    poster: { bytes: 90_000 },
  })

  it('accepts a full report and a minimal one', () => {
    expect(reportSchema.safeParse(report()).success).toBe(true)
    const { video, poster, ...minimal } = report()
    expect(reportSchema.safeParse(minimal).success).toBe(true)
  })

  it('has no references or voice on an older report and fills the list in', () => {
    const parsed = reportSchema.parse(report())
    expect(parsed.references).toEqual([])
    expect(parsed.voice).toBeUndefined()
  })

  it('takes references and the voice summary', () => {
    const ref = { title: 'T', url: 'https://example.com/a', host: 'example.com', kind: 'news' }
    const voice = { engine: 'qwen', fallbackUsed: false, gpuUsd: 0.02, seconds: 80 }
    expect(reportSchema.safeParse({ ...report(), references: [ref], voice }).success).toBe(true)
    expect(reportSchema.safeParse({ ...report(), references: Array(7).fill(ref) }).success).toBe(
      false,
    )
    expect(
      reportSchema.safeParse({ ...report(), references: [{ ...ref, kind: 'x' }] }).success,
    ).toBe(false)
    expect(reportSchema.safeParse({ ...report(), voice: { ...voice, engine: 'x' } }).success).toBe(
      false,
    )
  })

  it('is strict so prompt text cannot ride along', () => {
    expect(reportSchema.safeParse({ ...report(), promptText: 'x' }).success).toBe(false)
    const r = report() as Record<string, any>
    r.prompts[0].content = 'x'
    expect(reportSchema.safeParse(r).success).toBe(false)
    const s = report() as Record<string, any>
    s.pipeline = 'classic'
    expect(reportSchema.safeParse(s).success).toBe(false)
  })

  it('parses every job state and keeps the report optional', () => {
    for (const state of JOB_STATES) expect(jobStateSchema.safeParse({ state }).success).toBe(true)
    expect(jobStateSchema.safeParse({ state: 'gated', reasons: ['s1:safety:eval'] }).success).toBe(
      true,
    )
    expect(jobStateSchema.safeParse({ state: 'done', report: report() }).success).toBe(true)
    expect(jobStateSchema.safeParse({ state: 'weird' }).success).toBe(false)
  })

  it('parses health', () => {
    const ok = {
      ok: true,
      freeMemMb: 2048,
      memTotalMb: 3900,
      memUsedMb: 1852,
      swapUsedMb: 120,
      load1: 0.42,
      running: null,
      version: '1',
    }
    expect(healthSchema.safeParse(ok).success).toBe(true)
    const { load1: _l, ...noLoad } = ok
    expect(healthSchema.safeParse(noLoad).success).toBe(false)
    expect(healthSchema.safeParse({ ...ok, running: 'job-1' }).success).toBe(true)
    expect(healthSchema.safeParse({ ...ok, extra: 1 }).success).toBe(false)
  })

  it('exposes the box error shapes', () => {
    expect(BOX_ERRORS.busy).toEqual({ status: 429, body: { error: 'busy' } })
    expect(BOX_ERRORS.inProgress).toEqual({ status: 409, body: { error: 'in_progress' } })
    expect(BOX_ERRORS.unauthorized).toEqual({ status: 401, body: { error: 'unauthorized' } })
    for (const e of Object.values(BOX_ERRORS))
      expect(boxErrorSchema.safeParse(e.body).success).toBe(true)
  })

  it('aggregates call records by role, model and peak', () => {
    const rec = (role: string, peak: boolean) => ({
      role,
      model: 'm',
      input: 10,
      output: 2,
      cacheRead: 1,
      cacheWrite: 0,
      usd: 0.5,
      peak,
    })
    const rows = llmRowsFromCalls([rec('writer', false), rec('writer', false), rec('writer', true)])
    expect(rows).toHaveLength(2)
    expect(rows[0]).toMatchObject({ calls: 2, inputTokens: 20, cacheReadTokens: 2, costUsd: 1 })
    expect(rows[1]).toMatchObject({ calls: 1, peak: true })
  })
})
