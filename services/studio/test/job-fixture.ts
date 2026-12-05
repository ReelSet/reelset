import { createHash } from 'node:crypto'
import { OPTIONAL_PROMPT_SLOTS, PROMPT_SLOTS } from '../contract/job'
import { PROMPT_CATALOG } from '../pipeline/prompts'

/** A marker inside every prompt row of the fixture job: it must never leave the box in any form. */
export const SENTINEL = 'SENTINEL-PROMPT-TEXT-xq7r2 never to be logged or reported'

export const sha256 = (text: string) => createHash('sha256').update(text).digest('hex')

export function row(name: string, version = 1, content = `${SENTINEL} (${name})`) {
  return { name, version, sha256: sha256(content), content }
}

export function craftProfile() {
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
      screenshot: false,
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
    budget: { perReelUsd: 1 },
  }
}

const card = (id: string, baseUrl: string | null, vision: boolean) => ({
  id,
  provider: 'anthropic',
  apiModel: id,
  baseUrl,
  keyEnv: id === 'deepseek-flash' ? 'DEEPSEEK_API_KEY' : 'CLAUDE_API_KEY',
  price: { input: 1, output: 2, cacheRead: 0.1, cacheWrite: 1 },
  vision,
  maxOutput: 64000,
})

const slotNames: Record<string, string> = {
  reelContext: 'craft.reelContext',
  planFeedbackInvalid: 'craft.planFeedback.invalid',
  planFeedbackNotJson: 'craft.planFeedback.notJson',
}

/** A raw `POST /render` body that passes the box's schema. Pass overrides to break one part. */
export function makeJob(over: Record<string, unknown> = {}): Record<string, any> {
  const prompts = Object.fromEntries(
    [...PROMPT_SLOTS, ...OPTIONAL_PROMPT_SLOTS].map((slot) => [
      slot,
      row(slotNames[slot] ?? `craft.${slot}`),
    ]),
  )
  const scriptPrompts = Object.fromEntries(
    Object.keys(PROMPT_CATALOG).map((name) => [name, row(name)]),
  )
  return {
    jobId: 'job-1',
    itemId: 'item-1',
    canonicalUrl: 'https://example.com/post',
    title: 'A post about post-quantum keys',
    source: 'news',
    evidence: 'The agency says move to post-quantum cryptography now.',
    images: [],
    broll: [],
    profile: craftProfile(),
    models: {
      'deepseek-flash': card('deepseek-flash', 'https://api.deepseek.com/anthropic', false),
      'claude-haiku-5-5': card('claude-haiku-5-5', null, true),
    },
    prompts,
    promptSet: sha256('prompt-set'),
    profileRef: 'craft-ds@1',
    scriptPrompts,
    ...over,
  }
}
