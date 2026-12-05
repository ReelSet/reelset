import { describe, expect, it } from 'vitest'
import { citedSourcesBeyond, toCreditsDto } from './credits'

const ann = {
  kind: 'stock',
  provider: 'pexels',
  creator: 'Ann Lee',
  creatorUrl: 'https://www.pexels.com/@ann',
  url: 'https://www.pexels.com/video/code-on-screen-123/',
}

describe('toCreditsDto', () => {
  it('returns null when there is nothing to credit', () => {
    expect(toCreditsDto(null)).toBeNull()
    expect(toCreditsDto(undefined)).toBeNull()
    expect(toCreditsDto([])).toBeNull()
    expect(toCreditsDto({ kind: 'stock' })).toBeNull()
    expect(toCreditsDto('not json')).toBeNull()
  })

  it('maps stock clips and the demo from the render jsonb', () => {
    expect(
      toCreditsDto([
        ann,
        { kind: 'demo', repo: 'acme/widget', url: 'https://github.com/acme/widget' },
      ]),
    ).toEqual({
      stock: [{ creator: 'Ann Lee', url: 'https://www.pexels.com/video/code-on-screen-123/' }],
      demo: { repo: 'acme/widget', url: 'https://github.com/acme/widget' },
      sources: [],
    })
  })

  it('accepts the jsonb as a JSON string', () => {
    expect(toCreditsDto(JSON.stringify([ann]))?.stock).toHaveLength(1)
  })

  it('falls back to the creator page and tolerates a missing creator', () => {
    expect(
      toCreditsDto([
        { kind: 'stock', provider: 'pexels', creator: null, creatorUrl: ann.creatorUrl },
      ]),
    ).toEqual({
      stock: [{ creator: null, url: 'https://www.pexels.com/@ann' }],
      demo: null,
      sources: [],
    })
  })

  it('dedupes clips and drops unsafe or unknown entries', () => {
    const dto = toCreditsDto([
      ann,
      ann,
      { kind: 'stock', provider: 'pexels', creator: 'Eve', url: 'javascript:alert(1)' },
      { kind: 'stock', provider: 'other', creator: 'Bob', url: 'https://example.com/v' },
      { kind: 'music', url: 'https://example.com' },
      42,
    ])
    expect(dto).toEqual({ stock: [{ creator: 'Ann Lee', url: ann.url }], demo: null, sources: [] })
  })

  it('builds the demo link from a valid repo only', () => {
    expect(toCreditsDto([{ kind: 'demo', repo: 'evil.com/../x y' }])).toBeNull()
    expect(
      toCreditsDto([{ kind: 'demo', repo: 'octo/hello.js', url: 'https://evil.com' }]),
    ).toEqual({
      stock: [],
      demo: { repo: 'octo/hello.js', url: 'https://github.com/octo/hello.js' },
      sources: [],
    })
  })

  describe('cited sources', () => {
    const cited = {
      kind: 'source',
      title: 'Widget 2.0 ships',
      url: 'https://news.example/widget',
      host: 'news.example',
      sourceKind: 'news',
    }

    it('returns a dto for sources alone, with no stock or demo credit', () => {
      expect(toCreditsDto([cited])).toEqual({
        stock: [],
        demo: null,
        sources: [
          { title: 'Widget 2.0 ships', url: 'https://news.example/widget', host: 'news.example' },
        ],
      })
    })

    it('lists them after stock credits in the same dto and dedupes by URL', () => {
      const dto = toCreditsDto([ann, cited, { ...cited, title: 'again' }])
      expect(dto?.stock).toHaveLength(1)
      expect(dto?.sources).toHaveLength(1)
    })

    it('drops unsafe URLs and fills a missing host and title from the link', () => {
      const dto = toCreditsDto([
        { ...cited, url: 'javascript:alert(1)' },
        { kind: 'source', url: 'https://www.blog.example/post' },
        { kind: 'source' },
      ])
      expect(dto?.sources).toEqual([
        { title: 'blog.example', url: 'https://www.blog.example/post', host: 'blog.example' },
      ])
    })

    it('keeps at most six', () => {
      const many = Array.from({ length: 9 }, (_, i) => ({
        ...cited,
        url: `https://n.example/${i}`,
      }))
      expect(toCreditsDto(many)?.sources).toHaveLength(6)
    })
  })
})

describe('citedSourcesBeyond', () => {
  const credits = {
    stock: [],
    demo: null,
    sources: [
      { title: 'A', url: 'https://a.example/x', host: 'a.example' },
      { title: 'B', url: 'https://b.example/', host: 'b.example' },
    ],
  }

  it('returns nothing without credits or sources', () => {
    expect(citedSourcesBeyond(null, [])).toEqual([])
    expect(citedSourcesBeyond({ ...credits, sources: [] }, [])).toEqual([])
  })

  it('leaves out a source whose URL is already a mention, ignoring URL spelling', () => {
    expect(citedSourcesBeyond(credits, ['https://a.example/x', 'https://B.example'])).toEqual([])
    expect(citedSourcesBeyond(credits, ['https://a.example/x'])).toEqual([credits.sources[1]])
  })
})
