import { describe, expect, it } from 'vitest'
import {
  chunksOf,
  craftData,
  MAX_PAGE_WORDS,
  pagesOf,
  referenceUrlsFromText,
  type CraftInputs,
  type Timeline,
} from './job-data'

const flat = (spec: [string, number][]) =>
  spec.flatMap(([scene, count]) => Array.from({ length: count }, () => ({ scene, chunk: 0 })))

describe('chunksOf and pagesOf', () => {
  it('groups consecutive words by scene and chunk', () => {
    const words = [
      { scene: 'a', chunk: 0 },
      { scene: 'a', chunk: 0 },
      { scene: 'a', chunk: 1 },
      { scene: 'b', chunk: 1 },
      { scene: 'b', chunk: 1 },
    ]
    expect(chunksOf(words)).toEqual([[0, 1], [2], [3, 4]])
    expect(pagesOf(words)).toEqual([[0, 1], [2], [3, 4]])
  })

  it('halves chunks longer than the page limit, the first half taking the extra word', () => {
    const words = flat([['a', MAX_PAGE_WORDS + 2]])
    expect(chunksOf(words)).toEqual([[0, 1, 2, 3, 4, 5, 6, 7, 8]])
    expect(pagesOf(words)).toEqual([
      [0, 1, 2, 3, 4],
      [5, 6, 7, 8],
    ])
  })

  it('keeps a chunk of exactly the limit whole', () => {
    expect(pagesOf(flat([['a', MAX_PAGE_WORDS]]))).toHaveLength(1)
  })

  it('is empty for no words', () => {
    expect(chunksOf([])).toEqual([])
    expect(pagesOf([])).toEqual([])
  })
})

const timeline: Timeline = {
  fps: 30,
  durationInFrames: 300,
  referencesFrom: 270,
  references: [
    { host: 'nsa.gov', title: 'NSA advisory' },
    { host: 'example.org', title: 'Unmapped' },
  ],
  scenes: [
    {
      id: 'hook',
      from: 0,
      durationInFrames: 120,
      words: [
        { text: 'Hello', box: true, chunk: 0, start: 3, end: 15 },
        { text: 'there', chunk: 0, start: 15, end: 30 },
        { text: 'again', chunk: 1, start: 45, end: 60 },
      ],
    },
    {
      id: 'close',
      from: 120,
      durationInFrames: 150,
      words: [{ text: 'Bye', chunk: 0, start: 6, end: 24 }],
    },
  ],
}

const inputs: CraftInputs = {
  images: { og: { src: 'media/og.jpg', w: 1200, h: 630, kind: 'og' } },
  broll: {
    hook: { src: 'broll/1-lime.mp4', seconds: 6, grade: 'lime', about: 'city' },
  },
  end: { name: 'NSA: move now', subtitle: 'Why it matters' },
  sourceLabel: 'nsa.gov',
}

describe('craftData', () => {
  const data = craftData(timeline, inputs, true)

  it('flattens words to absolute seconds', () => {
    expect(data.words).toEqual([
      ['Hello', 0.1, 0.5, true],
      ['there', 0.5, 1, false],
      ['again', 1.5, 2, false],
      ['Bye', 4.2, 4.8, false],
    ])
  })

  it('builds pages and chunks from the same grouping', () => {
    expect(data.pages).toEqual([[0, 1], [2], [3]])
    expect(data.chunks).toEqual([[0, 1], [2], [3]])
  })

  it('splits long chunks into pages but not into chunks', () => {
    const long: Timeline = {
      ...timeline,
      scenes: [
        {
          id: 'a',
          from: 0,
          durationInFrames: 300,
          words: Array.from({ length: 10 }, (_, i) => ({
            text: `w${i}`,
            chunk: 0,
            start: i * 3,
            end: i * 3 + 3,
          })),
        },
      ],
    }
    const d = craftData(long, inputs, true)
    expect(d.chunks).toHaveLength(1)
    expect(d.pages).toEqual([
      [0, 1, 2, 3, 4],
      [5, 6, 7, 8, 9],
    ])
  })

  it('gives each scene its audio file and start', () => {
    expect(data.audio).toEqual([
      { src: 'audio/hook.mp3', at: 0 },
      { src: 'audio/close.mp3', at: 4 },
    ])
  })

  it('makes segments contiguous, the last one ending at the end card', () => {
    expect(data.segments).toEqual([
      [0, 4],
      [4, 9],
    ])
    expect(data.endCardAt).toBe(9)
    expect(data.duration).toBe(10)
  })

  it('falls back to the full duration when there is no end card time', () => {
    const d = craftData({ ...timeline, referencesFrom: undefined }, inputs, true)
    expect(d.endCardAt).toBe(10)
    expect(d.segments[1]).toEqual([4, 10])
  })

  it('names the reel and the source chip from the inputs', () => {
    expect(data.title).toBe('NSA: move now')
    expect(data.source).toEqual({ label: 'nsa.gov', kind: 'news' })
    expect(data.end).toEqual({
      name: 'NSA: move now',
      subtitle: 'Why it matters',
      sources: ['nsa.gov', 'example.org'],
    })
  })

  it('lists sources by full url when the reference title is known, else by host', () => {
    const urls = new Map([['NSA advisory', 'https://www.nsa.gov/a/b.pdf']])
    const d = craftData(timeline, inputs, true, urls)
    expect(d.end.sources).toEqual(['https://www.nsa.gov/a/b.pdf', 'example.org'])
  })

  it('passes images through and drops b-roll when disabled', () => {
    expect(data.images).toEqual(inputs.images)
    expect(data.broll).toEqual(inputs.broll)
    expect(craftData(timeline, inputs, false).broll).toEqual({})
  })

  it('carries the look switches into the data', () => {
    expect(data.style).toEqual({})
    const style = { captions: 'studio', progress: false, sources: 'truncate' } as const
    expect(craftData(timeline, inputs, true, new Map(), style).style).toEqual(style)
  })
})

describe('referenceUrlsFromText', () => {
  it('maps titles to urls from the source note lines', () => {
    const text = [
      'Sources',
      '- [news] NSA advisory (https://www.nsa.gov/a/b.pdf)',
      '- [paper] A (b) title (https://arxiv.org/abs/1234/)',
      'not a line',
    ].join('\n')
    const map = referenceUrlsFromText(text)
    expect(map.get('NSA advisory')).toBe('https://www.nsa.gov/a/b.pdf')
    expect(map.get('A (b) title')).toBe('https://arxiv.org/abs/1234/')
    expect(map.size).toBe(2)
  })

  it('is empty for empty text', () => {
    expect(referenceUrlsFromText('').size).toBe(0)
  })
})
