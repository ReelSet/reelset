import { describe, expect, it } from 'vitest'
import { bearerOk } from './auth'

describe('bearerOk', () => {
  it('accepts exactly the bearer token', () => {
    expect(bearerOk('Bearer s3cret-token', 's3cret-token')).toBe(true)
  })

  it('rejects a missing, wrong, partial or differently shaped header', () => {
    expect(bearerOk(undefined, 's3cret-token')).toBe(false)
    expect(bearerOk('', 's3cret-token')).toBe(false)
    expect(bearerOk('Bearer s3cret-toke', 's3cret-token')).toBe(false)
    expect(bearerOk('Bearer s3cret-token2', 's3cret-token')).toBe(false)
    expect(bearerOk('bearer s3cret-token', 's3cret-token')).toBe(false)
    expect(bearerOk('s3cret-token', 's3cret-token')).toBe(false)
  })

  it('never accepts anything when no token is configured', () => {
    expect(bearerOk('Bearer ', '')).toBe(false)
    expect(bearerOk('', '')).toBe(false)
  })
})
