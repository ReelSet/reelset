import { describe, expect, it } from 'vitest'
import { clipTo, sourceBlocks, stripScheme, wrapUrl } from './urls'

const widthOf = (s: string) => s.length * 10

describe('stripScheme', () => {
  it('removes the scheme and a leading www.', () => {
    expect(stripScheme('https://www.nsa.gov/a/b')).toBe('nsa.gov/a/b')
    expect(stripScheme('http://example.com')).toBe('example.com')
    expect(stripScheme('example.com/x')).toBe('example.com/x')
  })
})

describe('clipTo', () => {
  it('returns the string when it fits', () => {
    expect(clipTo('nsa.gov/a', widthOf, 200)).toBe('nsa.gov/a')
  })

  it('cuts with an ellipsis until the result fits', () => {
    const out = clipTo('nsa.gov/a/very/long/path', widthOf, 120)
    expect(out.endsWith('...')).toBe(true)
    expect(widthOf(out)).toBeLessThanOrEqual(120)
    expect('nsa.gov/a/very/long/path'.startsWith(out.slice(0, -3))).toBe(true)
  })

  it('never cuts below four characters', () => {
    expect(clipTo('abcdefghij', widthOf, 10)).toBe('abcd...')
  })
})

describe('wrapUrl', () => {
  const url = 'https://www.example.com/research/2026/post-quantum-migration?ref=feed&id=42'

  it('keeps every character', () => {
    for (const maxW of [120, 200, 340, 1000]) {
      expect(wrapUrl(url, widthOf, maxW).join('')).toBe(url)
    }
  })

  it('keeps every line within the width', () => {
    for (const line of wrapUrl(url, widthOf, 200)) expect(widthOf(line)).toBeLessThanOrEqual(200)
  })

  it('is a single line when it fits', () => {
    expect(wrapUrl('https://a.io/x', widthOf, 500)).toEqual(['https://a.io/x'])
  })

  it('prefers to break after a slash, dash, dot, query or ampersand', () => {
    const lines = wrapUrl(url, widthOf, 200)
    for (const line of lines.slice(0, -1)) expect(line).toMatch(/[/\-_.?&=,]$/)
  })

  it('hard-cuts a run with no break character', () => {
    expect(wrapUrl('a'.repeat(25), widthOf, 100)).toEqual([
      'a'.repeat(10),
      'a'.repeat(10),
      'a'.repeat(5),
    ])
  })

  it('returns no lines for an empty url', () => {
    expect(wrapUrl('', widthOf, 100)).toEqual([])
  })
})

describe('sourceBlocks', () => {
  const urls = ['https://www.nsa.gov/press/long/path/to/the/advisory.pdf', 'https://b.io/x']

  it('full: wraps each url whole', () => {
    const blocks = sourceBlocks(urls, 'full', widthOf, 200)
    expect(blocks.map((b) => b.join(''))).toEqual(urls)
    expect(blocks[0]!.length).toBeGreaterThan(1)
  })

  it('truncate: one clipped line per source, scheme dropped', () => {
    const blocks = sourceBlocks(urls, 'truncate', widthOf, 200)
    expect(blocks.map((b) => b.length)).toEqual([1, 1])
    expect(blocks[0]![0]!.startsWith('nsa.gov/press')).toBe(true)
    expect(blocks[0]![0]!.endsWith('...')).toBe(true)
    expect(blocks[1]).toEqual(['b.io/x'])
  })
})
