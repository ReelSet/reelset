import { describe, expect, it } from 'vitest'
import {
  DEFAULT_REEL_PIPELINE,
  REEL_PIPELINES,
  REEL_PIPELINE_IDS,
  isClassicPipeline,
  parseReelPipeline,
  reelPipelineSchema,
} from './reel-pipeline'

describe('REEL_PIPELINES', () => {
  it('holds the classic and studio-craft versions, each with a label and an engine', () => {
    expect(REEL_PIPELINE_IDS).toEqual(['classic', 'studio-craft'])
    expect(REEL_PIPELINES.classic.engine).toBe('skia')
    expect(REEL_PIPELINES['studio-craft'].engine).toBe('craft')
    for (const id of REEL_PIPELINE_IDS) expect(REEL_PIPELINES[id].label.length).toBeGreaterThan(0)
  })

  it('defaults to classic so deploying changes nothing', () => {
    expect(DEFAULT_REEL_PIPELINE).toBe('classic')
    expect(isClassicPipeline('classic')).toBe(true)
    expect(isClassicPipeline('studio-craft')).toBe(false)
  })
})

describe('parseReelPipeline', () => {
  it('accepts the registered ids', () => {
    expect(parseReelPipeline('classic')).toBe('classic')
    expect(parseReelPipeline('studio-craft')).toBe('studio-craft')
    expect(reelPipelineSchema.parse('classic')).toBe('classic')
  })

  it('rejects unknown ids, casing variants and non-strings', () => {
    for (const bad of ['', 'Classic', 'studio', 'studio-educational', null, undefined, 7]) {
      expect(() => parseReelPipeline(bad)).toThrow(/reel pipeline/i)
    }
  })
})
