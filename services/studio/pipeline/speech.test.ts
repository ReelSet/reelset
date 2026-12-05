import { describe, expect, it } from 'vitest'
import {
  narrateWithQwen,
  referenceLinksFor,
  referencesFor,
  parseQwenResponse,
  qwenEndpoint,
  qwenRequest,
  sceneSpeech,
  speechProblems,
  speechSegments,
  spellAcronyms,
} from './speech'

const env = (vars: Record<string, string>) => ({ get: (name: string) => vars[name] })

describe('spellAcronyms', () => {
  it('spells letter acronyms and keeps the ones said as words', () => {
    expect(spellAcronyms('The NSA and NIST told the U.S. about RSA, AI and ML-KEM.')).toBe(
      'The N-S-A and NIST told the U-S. about R-S-A, A-I and M-L-K-E-M.',
    )
  })

  it('keeps edge punctuation and ordinary words', () => {
    expect(spellAcronyms('(NSA) says Shor\'s algorithm, PQC!')).toBe("(N-S-A) says Shor's algorithm, P-Q-C!")
  })
})

describe('sceneSpeech', () => {
  it('drops markup, takes the spoken half and spells acronyms', () => {
    const text = '@point The NSA says / the {PostgREST|postgress-rest} *key* / @think is hard.'
    expect(sceneSpeech(text)).toBe('The N-S-A says the postgress-rest key is hard.')
  })
})

describe('speechSegments', () => {
  it('gives one segment per scene and flags too many or too long ones', () => {
    const script = { scenes: [{ text: '@point One.' }, { text: '@think Two.' }] } as never
    expect(speechSegments(script)).toEqual(['One.', 'Two.'])
    expect(speechProblems(['a'.repeat(601)])).toEqual(['segment 1 has 601 characters (limit 600)'])
    expect(speechProblems(Array(25).fill('a'))[0]).toMatch(/25 segments/)
    expect(speechProblems(['ok'])).toEqual([])
  })
})

describe('qwenRequest', () => {
  it('sends the prod take settings', () => {
    const body = qwenRequest(['a', 'b', 'c', 'd', 'e', 'f', 'g'])
    expect(body).toMatchObject({ voice: 'genz', chunks: 4, natural: true })
    expect((body.stitch as { tailBuffer: string }).tailBuffer).toBe('okay.')
    expect(qwenRequest(['a']).chunks).toBe(1)
  })
})

describe('qwenEndpoint', () => {
  it('prefers QWEN_TTS_URL and otherwise drops the dev suffix', () => {
    expect(qwenEndpoint(env({ QWEN_TTS_URL: 'https://x.test/synthesize' }))).toBe('https://x.test/synthesize')
    expect(qwenEndpoint(env({ QWEN_DEV_URL: 'https://a--app-qwennarrator-web-dev.us-east.modal.run' }))).toBe(
      'https://a--app-qwennarrator-web.us-east.modal.run/synthesize',
    )
    expect(qwenEndpoint(env({}))).toBeNull()
  })
})

describe('parseQwenResponse', () => {
  it('decodes the audio and keeps the rest as metadata', () => {
    const r = parseQwenResponse({
      audioBase64: Buffer.from('mp3').toString('base64'),
      words: [{ text: 'hi', start: 0, end: 0.2 }],
      audioSeconds: 1.5,
      gpuUsd: 0.01,
      takes: 4,
    })
    expect(Buffer.from(r.audio).toString()).toBe('mp3')
    expect(r).toMatchObject({ seconds: 1.5, costUsd: 0.01, meta: { takes: 4 } })
    expect(r.words).toHaveLength(1)
    expect(() => parseQwenResponse({})).toThrow(/no audio/)
  })
})

describe('referenceLinksFor', () => {
  it('adds the url and kind of each page, resolved by url when titles collide', () => {
    const ledger = {
      facts: [
        { id: 'n1', kind: 'news', sourceUrl: 'https://a.com/1' },
        { id: 'c1', kind: 'concept', sourceUrl: 'https://b.com/2' },
        { id: 'c2', kind: 'concept', sourceUrl: 'https://c.com/3' },
      ],
      documents: [
        { url: 'https://a.com/1', title: 'Same', kind: 'news' },
        { url: 'https://b.com/2', title: 'Same', kind: 'concept' },
      ],
    } as never
    const script = { scenes: [{ facts: ['n1', 'c1', 'c2'] }] } as never
    expect(referenceLinksFor(script, ledger)).toEqual([
      { host: 'a.com', title: 'Same', url: 'https://a.com/1', kind: 'news' },
      { host: 'b.com', title: 'Same', url: 'https://b.com/2', kind: 'concept' },
      { host: 'c.com', title: 'c.com', url: 'https://c.com/3', kind: 'concept' },
    ])
  })
})

describe('referencesFor', () => {
  const ledger = {
    facts: [
      { id: 'n1', sourceUrl: 'https://www.nsa.gov/a' },
      { id: 'n2', sourceUrl: 'https://www.nsa.gov/a' },
      { id: 'c1', sourceUrl: 'https://en.wikipedia.org/wiki/X' },
      { id: 'c2', sourceUrl: 'not a url' },
      { id: 'c3', sourceUrl: 'https://example.com/untitled' },
    ],
    documents: [
      { url: 'https://www.nsa.gov/a', title: 'NSA advises transition', kind: 'news' },
      { url: 'https://en.wikipedia.org/wiki/X', title: 'Public-key cryptography', kind: 'concept' },
    ],
  } as never

  it('lists each cited page once, in citation order, with its host and title', () => {
    const script = {
      scenes: [{ facts: ['c1', 'n1'] }, { facts: ['n2', 'c2', 'c3', 'zzz'] }],
    } as never
    expect(referencesFor(script, ledger)).toEqual([
      { host: 'en.wikipedia.org', title: 'Public-key cryptography' },
      { host: 'nsa.gov', title: 'NSA advises transition' },
      { host: 'example.com', title: 'example.com' },
    ])
  })

  it('caps the list at six', () => {
    const facts = Array.from({ length: 9 }, (_, i) => ({ id: `f${i}`, sourceUrl: `https://h${i}.com/p` }))
    const script = { scenes: [{ facts: facts.map((f) => f.id) }] } as never
    expect(referencesFor(script, { facts, documents: [] } as never)).toHaveLength(6)
  })
})

describe('narrateWithQwen', () => {
  it('posts the segments with the bearer token and decodes the answer', async () => {
    let seen: { url: string; init: RequestInit } | null = null
    const fetchImpl = (async (url: string, init: RequestInit) => {
      seen = { url, init }
      return new Response(
        JSON.stringify({ audioBase64: Buffer.from('mp3').toString('base64'), words: [], audioSeconds: 2, gpuUsd: 0.01 }),
      )
    }) as unknown as typeof fetch
    const out = await narrateWithQwen({ url: 'https://x.test/synthesize', token: 'tok', segments: ['a', 'b'], fetchImpl })
    expect(out).toMatchObject({ seconds: 2, costUsd: 0.01 })
    expect((seen!.init.headers as Record<string, string>).authorization).toBe('Bearer tok')
    expect(JSON.parse(String(seen!.init.body))).toMatchObject({ segments: ['a', 'b'], voice: 'genz' })
  })

  it('throws on a bad status without echoing the token', async () => {
    const fetchImpl = (async () => new Response('no', { status: 401 })) as unknown as typeof fetch
    await expect(
      narrateWithQwen({ url: 'https://x.test/synthesize', token: 'secret-tok', segments: ['a'], fetchImpl }),
    ).rejects.toThrow(/answered 401/)
  })
})
