import { describe, expect, it } from 'vitest'
import { ALERT_KEYS } from './alerts.repo'

describe('alert keys', () => {
  it('registers the studio rate alerts', () => {
    expect(ALERT_KEYS).toContain('studio_failure_rate_high')
    expect(ALERT_KEYS).toContain('studio_attempt_failure_rate_high')
  })

  it('registers the craft attempt, exhaustion and waiting alerts, and no classic fallback alert', () => {
    for (const key of ['studio_exhausted', 'studio_unreachable', 'studio_config_unusable']) {
      expect(ALERT_KEYS).toContain(key)
    }
    expect(ALERT_KEYS).not.toContain('studio_fallback_rate_high')
  })

  it('has no duplicates', () => {
    expect(new Set(ALERT_KEYS).size).toBe(ALERT_KEYS.length)
  })
})
