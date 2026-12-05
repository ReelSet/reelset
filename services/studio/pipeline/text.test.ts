import { describe, expect, it } from 'vitest'
import { extractJson } from './json'
import { clip, hostOf, lines, plainNarration, round } from './text'

describe('text helpers', () => {
  it('strips script markup from narration', () => {
    expect(plainNarration('@point *Hello* / {there|thair}  friend.')).toBe('Hello there friend.')
  })

  it('ends every line of a list, so an empty list is empty', () => {
    expect(lines(['a', 'b'])).toBe('a\nb\n')
    expect(lines([])).toBe('')
  })

  it('clips on one line with an ellipsis, rounds and reads hosts', () => {
    expect(clip('a  b\nc', 20)).toBe('a b c')
    expect(clip('abcdefghij', 5)).toBe('abcd…')
    expect(round(1.23456, 2)).toBe(1.23)
    expect(hostOf('https://x.example.com/p')).toBe('x.example.com')
    expect(hostOf('nope')).toBe('invalid-url')
  })

  it('finds the JSON object in prose or a code fence', () => {
    expect(extractJson('```json\n{"a":1}\n```')).toEqual({ a: 1 })
    expect(extractJson('Sure: {"a":{"b":2}} done')).toEqual({ a: { b: 2 } })
    expect(() => extractJson('no object')).toThrow('no JSON object found')
  })
})
