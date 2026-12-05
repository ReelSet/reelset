import { describe, expect, it } from 'vitest'
import { captionWord, chunkAt, pageAt } from './captions'
import type { Word } from './types'

const w = (text: string, start: number, end: number, box = false): Word => ({
  text,
  start,
  end,
  box,
})

describe('chunkAt', () => {
  const chunks = [
    [w('One', 1, 1.3), w('two', 1.4, 1.7), w('three', 1.8, 2.2)],
    [w('Four', 5, 5.4), w('five', 5.5, 5.9)],
  ]

  it('is null before the first word, allowing the two frame lead', () => {
    expect(chunkAt(chunks, 0.5)).toBeNull()
    expect(chunkAt(chunks, 1 - 1 / 30)).not.toBeNull()
  })

  it('reveals words one at a time as they are spoken', () => {
    expect(chunkAt(chunks, 1.0)?.active).toBe(0)
    expect(chunkAt(chunks, 1.45)?.active).toBe(1)
    expect(chunkAt(chunks, 2.0)?.active).toBe(2)
  })

  it('lingers 0.6 s after the last word, then clears', () => {
    expect(chunkAt(chunks, 2.2 + 0.5)).not.toBeNull()
    expect(chunkAt(chunks, 2.2 + 0.7)).toBeNull()
  })

  it('switches to the next chunk when it starts', () => {
    const hit = chunkAt(chunks, 5.1)
    expect(hit?.words[0]?.text).toBe('Four')
    expect(hit?.active).toBe(0)
  })

  it('is null for no chunks', () => {
    expect(chunkAt([], 3)).toBeNull()
  })
})

describe('pageAt', () => {
  const pages = [
    [w('A', 1, 1.2), w('b', 1.3, 1.5)],
    [w('C', 1.6, 1.8), w('d', 1.9, 2.1)],
    [w('E', 6, 6.2), w('f', 6.3, 9)],
  ]

  it('opens 0.16 s before the first word', () => {
    expect(pageAt(pages, 0.8)).toBe(-1)
    expect(pageAt(pages, 0.85)).toBe(0)
  })

  it('hands over to the next page 0.16 s before it starts', () => {
    expect(pageAt(pages, 1.4)).toBe(0)
    expect(pageAt(pages, 1.45)).toBe(1)
  })

  it('lingers 0.25 s after the last word', () => {
    expect(pageAt(pages, 2.1 + 0.2)).toBe(1)
    expect(pageAt(pages, 2.1 + 0.3)).toBe(-1)
  })

  it('caps a very long last word at 0.8 s before the linger', () => {
    expect(pageAt(pages, 6.3 + 0.8 + 0.2)).toBe(2)
    expect(pageAt(pages, 6.3 + 0.8 + 0.3)).toBe(-1)
  })

  it('skips empty pages', () => {
    expect(pageAt([[], pages[0]!], 1.1)).toBe(1)
  })
})

describe('captionWord', () => {
  it('drops trailing punctuation', () => {
    expect(captionWord('broken.')).toBe('broken')
    expect(captionWord('now,')).toBe('now')
    expect(captionWord('wait;:')).toBe('wait')
  })

  it('keeps dotted abbreviations', () => {
    expect(captionWord('U.S.')).toBe('U.S.')
    expect(captionWord('e.g.')).toBe('e.g.')
  })

  it('keeps a word that is only punctuation', () => {
    expect(captionWord('...')).toBe('...')
  })
})
