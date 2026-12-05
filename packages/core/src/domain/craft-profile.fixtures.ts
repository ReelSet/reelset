import type { CraftProfileConfig } from './craft-profile'

export function craftProfileFixture(): CraftProfileConfig {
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
    encode: { maxBytes: 40000000, crf: 23 },
    budget: { perReelUsd: 0.8 },
  }
}
