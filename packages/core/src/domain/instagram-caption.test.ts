import { describe, expect, it } from 'vitest'
import { buildCaption, parseCaptionCredits, topicHashtags } from './instagram-caption'
import { INSTAGRAM_CAPTION_MAX_CHARS } from './instagram-post'

const base = {
  title: 'Widget 2.0 released',
  hook: 'This repo just made builds 10x faster.',
  tldr: 'Widget 2.0 ships a cache.',
  canonicalUrl: 'https://github.com/acme/widget',
  topics: ['Rust', 'build tools', 'rust', 'x'],
  credits: [],
}

describe('buildCaption', () => {
  it('leads with the hook, then source, credits and hashtags', () => {
    const caption = buildCaption({
      ...base,
      credits: [
        { kind: 'stock', creator: 'Ana Lee' },
        { kind: 'stock', creator: 'Ana Lee' },
        { kind: 'demo', repo: 'acme/widget' },
      ],
    })
    expect(caption.split('\n\n')).toEqual([
      'This repo just made builds 10x faster.',
      'Source: https://github.com/acme/widget',
      'Stock video by Ana Lee on Pexels (pexels.com)\nDemo footage: github.com/acme/widget',
      '#rust #buildtools #reelset #developers',
    ])
  })

  it('credits craft reel clips as "Video: <creator> / Pexels" and keeps classic wording', () => {
    const craft = buildCaption({
      ...base,
      credits: [
        { kind: 'stock', creator: 'Ana Lee', craft: true },
        { kind: 'stock', creator: 'Bo Chen', craft: true },
        { kind: 'stock', creator: 'Ana Lee', craft: true },
      ],
    })
    expect(craft.split('\n\n')[2]).toBe('Video: Ana Lee / Pexels\nVideo: Bo Chen / Pexels')
    expect(craft).not.toMatch(/Stock video/)

    const classic = buildCaption({ ...base, credits: [{ kind: 'stock', creator: 'Ana Lee' }] })
    expect(classic.split('\n\n')[2]).toBe('Stock video by Ana Lee on Pexels (pexels.com)')
  })

  it('limits craft credit lines and ignores unnamed creators', () => {
    const credits = [
      ...Array.from({ length: 8 }, (_, i) => ({
        kind: 'stock' as const,
        creator: `C${i}`,
        craft: true,
      })),
      { kind: 'stock' as const, creator: null, craft: true },
    ]
    const lines = buildCaption({ ...base, credits })
      .split('\n')
      .filter((l) => l.startsWith('Video: '))
    expect(lines).toEqual([
      'Video: C0 / Pexels',
      'Video: C1 / Pexels',
      'Video: C2 / Pexels',
      'Video: C3 / Pexels',
      'Video: C4 / Pexels',
    ])
  })

  it('falls back to tldr then title and omits empty credit blocks', () => {
    expect(buildCaption({ ...base, hook: null }).startsWith('Widget 2.0 ships a cache.')).toBe(true)
    expect(
      buildCaption({ ...base, hook: null, tldr: null }).startsWith('Widget 2.0 released'),
    ).toBe(true)
    expect(buildCaption(base)).not.toMatch(/Pexels/)
  })

  it('never exceeds the Instagram limit', () => {
    const caption = buildCaption({ ...base, hook: 'a'.repeat(3000) })
    expect(caption.length).toBeLessThanOrEqual(INSTAGRAM_CAPTION_MAX_CHARS)
  })

  it('keeps Source when the caption is too long', () => {
    const input = {
      ...base,
      canonicalUrl: 'https://x.com/a',
      credits: [{ kind: 'stock' as const, creator: 'Ana' }],
    }
    for (const size of [2150, 2190, 3000]) {
      const caption = buildCaption({ ...input, hook: 'a'.repeat(size) })
      expect(caption).toContain('Source: https://x.com/a')
      expect(caption.length).toBeLessThanOrEqual(INSTAGRAM_CAPTION_MAX_CHARS)
    }
    expect(buildCaption({ ...input, hook: 'a'.repeat(2150) })).toContain('#reelset')
  })
})

describe('topicHashtags', () => {
  it('sanitizes, dedupes and limits topics', () => {
    expect(
      topicHashtags(['AI/ML', 'ai ml', 'c++', 'a', 'one', 'two', 'three', 'four', 'five']),
    ).toEqual(['#aiml', '#one', '#two', '#three', '#four'])
  })
})

describe('parseCaptionCredits', () => {
  it('keeps valid credits and reads malformed JSON as none', () => {
    expect(parseCaptionCredits([{ kind: 'stock', creator: 'A' }, { kind: 'demo' }])).toEqual([
      { kind: 'stock', creator: 'A' },
      { kind: 'demo' },
    ])
    expect(parseCaptionCredits([{ kind: 'other' }])).toEqual([])
    expect(parseCaptionCredits(null)).toEqual([])
  })

  it('skips cited-source entries instead of dropping every credit', () => {
    const source = {
      kind: 'source',
      title: 'Widget 2.0',
      url: 'https://news.example/w',
      host: 'news.example',
      sourceKind: 'news',
    }
    const stock = { kind: 'stock' as const, creator: 'Ana', craft: true }
    expect(parseCaptionCredits([stock, source, { kind: 'demo', repo: 'a/b' }])).toEqual([
      stock,
      { kind: 'demo', repo: 'a/b' },
    ])
    expect(parseCaptionCredits([source])).toEqual([])
    expect(parseCaptionCredits([stock, { kind: 'stock', creator: 5 }, source])).toEqual([])
    expect(buildCaption({ ...base, credits: parseCaptionCredits([stock, source]) })).toBe(
      buildCaption({ ...base, credits: [stock] }),
    )
  })

  it('keeps the craft flag of a stored craft credit', () => {
    expect(
      parseCaptionCredits([
        {
          kind: 'stock',
          provider: 'pexels',
          creator: 'A',
          creatorUrl: 'https://www.pexels.com/@a',
          url: 'https://www.pexels.com/video/x-1/',
          craft: true,
        },
      ]),
    ).toEqual([{ kind: 'stock', creator: 'A', craft: true }])
  })
})
