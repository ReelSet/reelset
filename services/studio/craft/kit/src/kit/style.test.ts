import { describe, expect, it } from 'vitest'
import { DEFAULT_STYLE, resolveStyle, styleFromProfile } from './types'

describe('resolveStyle', () => {
  it('defaults to the production look', () => {
    expect(resolveStyle()).toEqual({ captions: 'prod', progress: true, sources: 'full' })
    expect(resolveStyle({})).toEqual(DEFAULT_STYLE)
  })

  it('overrides only the switches given', () => {
    expect(resolveStyle({ captions: 'studio' })).toEqual({
      captions: 'studio',
      progress: true,
      sources: 'full',
    })
    expect(resolveStyle({ progress: false })).toMatchObject({ progress: false, captions: 'prod' })
    expect(resolveStyle({ sources: 'truncate' })).toMatchObject({ sources: 'truncate' })
  })

  it('treats an explicit false progress as set, not missing', () => {
    expect(resolveStyle({ progress: false }).progress).toBe(false)
  })
})

describe('styleFromProfile', () => {
  it('takes the three switches from the profile kit block and ignores the version', () => {
    expect(
      styleFromProfile({ version: 1, captions: 'studio', progress: false, sources: 'truncate' }),
    ).toEqual({ captions: 'studio', progress: false, sources: 'truncate' })
  })
})
