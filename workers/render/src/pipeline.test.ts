import { describe, expect, it } from 'vitest'
import {
  capWaitSeconds,
  craftGate,
  isFreshCraftMessage,
  requestedPipeline,
  studioWaitDelaySeconds,
  type PipelineSettings,
} from './pipeline'
import { QUEUE_MAX_DELAY_SECONDS } from './constants'

const settings = (over: Partial<PipelineSettings> = {}): PipelineSettings => ({
  reelPipeline: 'studio-craft',
  craftProfileName: 'craft-ds',
  studioDailySpendCapUsd: 2,
  studioConfigured: true,
  perReelUsd: 0.8,
  profileError: null,
  promptMissing: null,
  ...over,
})

describe('requestedPipeline order', () => {
  it('takes the message first', () => {
    expect(
      requestedPipeline({ pipeline: 'classic' }, { pipeline: 'studio-craft' }, settings()),
    ).toEqual({ pipeline: 'classic', reason: 'message' })
    expect(requestedPipeline({ pipeline: 'studio-craft' }, null, settings())).toEqual({
      pipeline: 'studio-craft',
      reason: 'message',
    })
  })

  it('then the latest done render, where null means classic', () => {
    expect(requestedPipeline({}, { pipeline: null }, settings())).toEqual({
      pipeline: 'classic',
      reason: 'latest_render',
    })
    expect(
      requestedPipeline({}, { pipeline: 'studio-craft' }, settings({ reelPipeline: 'classic' })),
    ).toEqual({ pipeline: 'studio-craft', reason: 'latest_render' })
  })

  it('reads an unknown stored pipeline as classic', () => {
    expect(requestedPipeline({}, { pipeline: 'mystery' }, settings()).pipeline).toBe('classic')
  })

  it('then the reel_pipeline setting', () => {
    expect(requestedPipeline({}, null, settings({ reelPipeline: 'classic' }))).toEqual({
      pipeline: 'classic',
      reason: 'setting',
    })
    expect(requestedPipeline({}, null, settings())).toEqual({
      pipeline: 'studio-craft',
      reason: 'setting',
    })
  })
})

describe('craftGate: a craft job waits, it never turns into classic', () => {
  it('goes when everything is in place and the cap has room', () => {
    expect(craftGate(settings(), 0)).toEqual({ go: true })
    expect(craftGate(settings(), 1.2)).toEqual({ go: true })
  })

  it('waits on config when STUDIO_BOX_URL is unset', () => {
    expect(craftGate(settings({ studioConfigured: false }), 0)).toEqual({
      go: false,
      kind: 'config',
      reason: 'studio_unconfigured',
    })
  })

  it('waits on config when the profile does not resolve, with the core reason', () => {
    expect(craftGate(settings({ perReelUsd: null, profileError: 'model_missing' }), 0)).toEqual({
      go: false,
      kind: 'config',
      reason: 'profile_unresolved:model_missing',
    })
  })

  it('waits on config with the name of a prompt the box would refuse', () => {
    expect(craftGate(settings({ promptMissing: 'studio.plan.task' }), 0)).toEqual({
      go: false,
      kind: 'config',
      reason: 'prompt_missing:studio.plan.task',
    })
  })

  it('waits for the cap when the daily cap would be exceeded by the per-reel budget', () => {
    expect(craftGate(settings(), 1.8)).toEqual({
      go: false,
      kind: 'cap',
      reason: 'waiting_for_cap',
    })
    expect(craftGate(settings(), 1.2).go).toBe(true)
  })

  it('treats a cap below one reel budget as a config problem, not a wait for tomorrow', () => {
    expect(craftGate(settings({ studioDailySpendCapUsd: 0.5 }), 0)).toEqual({
      go: false,
      kind: 'config',
      reason: 'cap_below_budget',
    })
  })
})

describe('isFreshCraftMessage', () => {
  it('is true only for a message that starts a craft sequence', () => {
    expect(isFreshCraftMessage({})).toBe(true)
    expect(isFreshCraftMessage({ pipeline: 'studio-craft' })).toBe(true)
    expect(isFreshCraftMessage({ deferrals: 2 })).toBe(false)
    expect(isFreshCraftMessage({ accepted: true })).toBe(false)
    expect(isFreshCraftMessage({ craftAttempt: 2 })).toBe(false)
    expect(isFreshCraftMessage({ craftAttempt: 1 })).toBe(false)
  })
})

describe('studioWaitDelaySeconds', () => {
  it('starts at 45 s (10 s for a requested reel) and backs off to 10 minutes, with no end', () => {
    expect(studioWaitDelaySeconds(1, false)).toBe(45)
    expect(studioWaitDelaySeconds(20, false)).toBe(45)
    expect(studioWaitDelaySeconds(21, false)).toBe(90)
    expect(studioWaitDelaySeconds(30, false)).toBe(90)
    expect(studioWaitDelaySeconds(1, true)).toBe(10)
    expect(studioWaitDelaySeconds(21, true)).toBe(20)
    for (const priority of [false, true]) {
      expect(studioWaitDelaySeconds(100_000, priority)).toBe(600)
    }
  })
})

describe('capWaitSeconds', () => {
  const at = (iso: string) => Date.parse(iso)

  it('waits the whole way to 00:05 UTC when that fits in one queue delay', () => {
    expect(capWaitSeconds(at('2026-12-05T20:00:00Z'), true)).toBe(4 * 3600 + 5 * 60)
  })

  it('chains 12 h hops when 00:05 UTC is further away than a queue can delay', () => {
    const first = capWaitSeconds(at('2026-12-05T01:00:00Z'), true)
    expect(first).toBe(QUEUE_MAX_DELAY_SECONDS)
    const second = capWaitSeconds(at('2026-12-05T01:00:00Z') + first * 1000, true)
    expect(second).toBe(11 * 3600 + 5 * 60 + 0)
  })

  it('wakes a normal job ten minutes after a requested reel', () => {
    const now = at('2026-12-05T22:00:00Z')
    expect(capWaitSeconds(now, false) - capWaitSeconds(now, true)).toBe(10 * 60)
  })

  it('never returns a delay above the queue limit or below a minute', () => {
    for (const hour of [0, 1, 6, 12, 18, 23]) {
      for (const priority of [false, true]) {
        const s = capWaitSeconds(at(`2026-12-05T${String(hour).padStart(2, '0')}:30:00Z`), priority)
        expect(s).toBeLessThanOrEqual(QUEUE_MAX_DELAY_SECONDS)
        expect(s).toBeGreaterThanOrEqual(60)
      }
    }
  })
})
