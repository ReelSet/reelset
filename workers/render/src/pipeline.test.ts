import { describe, expect, it } from 'vitest'
import { isCheckIn, pipelineFor, requestedPipeline, type PipelineSettings } from './pipeline'

const settings = (over: Partial<PipelineSettings> = {}): PipelineSettings => ({
  reelPipeline: 'classic',
  craftProfileName: 'craft-ds',
  studioDailySpendCapUsd: 2,
  studioConfigured: true,
  perReelUsd: 0.8,
  profileError: null,
  promptMissing: null,
  ...over,
})
const item = { source: 'github' as const }

describe('a prompt the box would refuse', () => {
  it('goes classic with the missing name before anything is submitted', () => {
    expect(
      pipelineFor(
        { pipeline: 'studio-craft' },
        item,
        null,
        settings({ promptMissing: 'studio.plan.task' }),
        0,
      ),
    ).toEqual({
      pipeline: 'classic',
      reason: 'prompt_missing:studio.plan.task',
      fellBackFrom: 'studio-craft',
    })
  })

  it('does not interrupt a check-in on a job the box already has', () => {
    const decision = pipelineFor(
      { pipeline: 'studio-craft', deferrals: 2 },
      item,
      null,
      settings({ promptMissing: 'studio.plan.task' }),
      0,
    )
    expect(decision.pipeline).toBe('studio-craft')
  })
})

describe('pipelineFor order', () => {
  it('takes the message first', () => {
    expect(
      pipelineFor(
        { pipeline: 'classic' },
        item,
        { pipeline: 'studio-craft' },
        settings({ reelPipeline: 'studio-craft' }),
        0,
      ),
    ).toEqual({
      pipeline: 'classic',
      reason: 'message',
    })
    expect(pipelineFor({ pipeline: 'studio-craft' }, item, null, settings(), 0)).toEqual({
      pipeline: 'studio-craft',
      reason: 'message',
    })
  })

  it('then the latest done render, where null means classic', () => {
    const s = settings({ reelPipeline: 'studio-craft' })
    expect(pipelineFor({}, item, { pipeline: null }, s, 0)).toEqual({
      pipeline: 'classic',
      reason: 'latest_render',
    })
    expect(pipelineFor({}, item, { pipeline: 'studio-craft' }, settings(), 0)).toEqual({
      pipeline: 'studio-craft',
      reason: 'latest_render',
    })
  })

  it('reads an unknown stored pipeline as classic', () => {
    expect(pipelineFor({}, item, { pipeline: 'mystery' }, settings(), 0).pipeline).toBe('classic')
  })

  it('then the reel_pipeline setting', () => {
    expect(pipelineFor({}, item, null, settings(), 0)).toEqual({
      pipeline: 'classic',
      reason: 'setting',
    })
    expect(pipelineFor({}, item, null, settings({ reelPipeline: 'studio-craft' }), 0)).toEqual({
      pipeline: 'studio-craft',
      reason: 'setting',
    })
  })

  it('exposes the request before the studio box is consulted', () => {
    expect(requestedPipeline({}, null, settings({ reelPipeline: 'studio-craft' }))).toEqual({
      pipeline: 'studio-craft',
      reason: 'setting',
    })
  })
})

describe('pipelineFor studio-craft fallbacks', () => {
  const craft = settings({ reelPipeline: 'studio-craft' })

  it('goes classic when STUDIO_BOX_URL is unset', () => {
    expect(pipelineFor({}, item, null, { ...craft, studioConfigured: false }, 0)).toEqual({
      pipeline: 'classic',
      reason: 'studio_unconfigured',
      fellBackFrom: 'studio-craft',
    })
  })

  it('goes classic when the profile does not resolve, with the core reason', () => {
    expect(
      pipelineFor({}, item, null, { ...craft, perReelUsd: null, profileError: 'model_missing' }, 0),
    ).toEqual({
      pipeline: 'classic',
      reason: 'profile_unresolved:model_missing',
      fellBackFrom: 'studio-craft',
    })
  })

  it('goes classic when the daily cap would be exceeded by the per-reel budget', () => {
    expect(pipelineFor({}, item, null, craft, 1.8).pipeline).toBe('classic')
    expect(pipelineFor({}, item, null, craft, 1.8).reason).toBe('spend_cap')
    expect(pipelineFor({}, item, null, craft, 1.2).pipeline).toBe('studio-craft')
    expect(pipelineFor({}, item, null, craft, 0).pipeline).toBe('studio-craft')
  })

  it('applies to an explicit message and a past craft render too', () => {
    expect(pipelineFor({ pipeline: 'studio-craft' }, item, null, craft, 1.9).reason).toBe(
      'spend_cap',
    )
    expect(pipelineFor({}, item, { pipeline: 'studio-craft' }, craft, 1.9).reason).toBe('spend_cap')
  })

  it('goes classic for an item with no source the box can take', () => {
    expect(pipelineFor({}, { source: null }, null, craft, 0).reason).toBe('no_source')
  })

  it('never lets a fallback reason touch a classic request', () => {
    const decision = pipelineFor({}, item, null, settings({ studioConfigured: false }), 5)
    expect(decision).toEqual({ pipeline: 'classic', reason: 'setting' })
  })

  it('does not judge a check-in on the cap or the profile again', () => {
    const message = { pipeline: 'studio-craft' as const, deferrals: 3 }
    expect(isCheckIn(message)).toBe(true)
    expect(
      pipelineFor(message, item, null, { ...craft, perReelUsd: null, profileError: 'x' }, 1.99),
    ).toEqual({ pipeline: 'studio-craft', reason: 'message' })
    expect(
      pipelineFor(message, item, null, { ...craft, studioConfigured: false }, 0).pipeline,
    ).toBe('classic')
    expect(isCheckIn({ pipeline: 'studio-craft' })).toBe(false)
    expect(isCheckIn({ pipeline: 'classic', deferrals: 2 })).toBe(false)
  })
})
