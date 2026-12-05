import pino from 'pino'
import { describe, expect, it } from 'vitest'
import { SETTINGS, parseSetting, settingEnumOptions } from './settings.repo'

const log = pino({ level: 'silent' })

describe('craft settings', () => {
  it('store under their own keys', () => {
    expect(SETTINGS.reelPipeline.key).toBe('reel_pipeline')
    expect(SETTINGS.craftProfileName.key).toBe('craft_profile_name')
    expect(SETTINGS.studioDailySpendCapUsd.key).toBe('studio_daily_spend_cap_usd')
  })

  it('default to classic, craft-ds and a $2 cap', () => {
    expect(parseSetting(SETTINGS.reelPipeline, undefined, log)).toBe('classic')
    expect(parseSetting(SETTINGS.craftProfileName, undefined, log)).toBe('craft-ds')
    expect(parseSetting(SETTINGS.studioDailySpendCapUsd, undefined, log)).toBe(2)
  })

  it('fall back to the default for an unknown pipeline id', () => {
    expect(parseSetting(SETTINGS.reelPipeline, 'studio-educational', log)).toBe('classic')
    expect(parseSetting(SETTINGS.reelPipeline, 'studio-craft', log)).toBe('studio-craft')
  })

  it('offers the registry ids as the pipeline options', () => {
    expect(settingEnumOptions(SETTINGS.reelPipeline)).toEqual(['classic', 'studio-craft'])
  })

  it('reject a profile name that is not a slug and a non-positive cap', () => {
    expect(SETTINGS.craftProfileName.schema.safeParse('Craft DS').success).toBe(false)
    expect(SETTINGS.craftProfileName.schema.safeParse('craft-ds').success).toBe(true)
    expect(SETTINGS.studioDailySpendCapUsd.schema.safeParse(0).success).toBe(false)
  })
})
