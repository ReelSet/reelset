import { describe, expect, it } from 'vitest'
import { checkSuggestion, modelOutputSchema } from './suggestions'

const ALLOWED = ['studio.complex.hooks.system', 'studio.complex.write.task']
const LIVE = {
  name: 'studio.complex.hooks.system',
  version: 2,
  content: 'Write the hook for {{hook}} in plain words. Keep it short and specific to the item.',
}
const sug = (newContent: string, promptName = LIVE.name) => ({
  promptName,
  newContent,
  why: 'top reels open on a number',
  patternRefs: [0],
})

describe('checkSuggestion', () => {
  it('accepts a small edit that keeps every placeholder', () => {
    const edit = LIVE.content.replace('short', 'short, open on a number,')
    expect(checkSuggestion(sug(edit), LIVE, ALLOWED)).toEqual({ ok: true })
  })

  it('rejects a removed placeholder', () => {
    const edit = LIVE.content.replace('{{hook}}', 'the item')
    expect(checkSuggestion(sug(edit), LIVE, ALLOWED)).toEqual({ ok: false, reason: 'placeholders' })
  })

  it('rejects a placeholder the live text does not have', () => {
    const edit = LIVE.content.replace('plain words', 'plain words for {{seconds}}')
    expect(checkSuggestion(sug(edit), LIVE, ALLOWED)).toEqual({ ok: false, reason: 'placeholders' })
  })

  it('rejects a text more than 30% longer or shorter', () => {
    const longer = LIVE.content + ' x'.repeat(Math.ceil(LIVE.content.length * 0.16))
    expect(checkSuggestion(sug(longer), LIVE, ALLOWED)).toEqual({ ok: false, reason: 'length' })
    const shorter = LIVE.content.slice(0, Math.floor(LIVE.content.length * 0.5)) + ' {{hook}}'
    expect(checkSuggestion(sug(shorter), LIVE, ALLOWED)).toEqual({ ok: false, reason: 'length' })
  })

  it('rejects identical text', () => {
    expect(checkSuggestion(sug(LIVE.content), LIVE, ALLOWED)).toEqual({
      ok: false,
      reason: 'unchanged',
    })
  })

  it('rejects a prompt that is not on the allowed list or has no live row', () => {
    expect(checkSuggestion(sug('x', 'studio.complex.factcheck.system'), LIVE, ALLOWED)).toEqual({
      ok: false,
      reason: 'not_allowed',
    })
    expect(checkSuggestion(sug('x'), undefined, ALLOWED)).toEqual({
      ok: false,
      reason: 'not_allowed',
    })
  })
})

describe('modelOutputSchema', () => {
  it('caps patterns at five and suggestions at two', () => {
    const p = { claim: 'c', reelIds: ['p1'] }
    const s = sug('x')
    expect(modelOutputSchema.safeParse({ patterns: [p], suggestions: [s] }).success).toBe(true)
    expect(
      modelOutputSchema.safeParse({ patterns: Array(6).fill(p), suggestions: [] }).success,
    ).toBe(false)
    expect(modelOutputSchema.safeParse({ patterns: [], suggestions: [s, s, s] }).success).toBe(
      false,
    )
  })
})
