import { describe, expect, it, vi } from 'vitest'
import pino from 'pino'
import { canonicalSource, createResearchClient, ResearchFailure, splitDocument } from './research'

const log = pino({ level: 'silent' })

type Call = { url: string; init: RequestInit }

function fakeService(
  jobs: unknown[],
  opts: { submitStatus?: number } = {},
): { fetch: typeof fetch; calls: Call[] } {
  const calls: Call[] = []
  let polled = 0
  const impl = async (url: string | URL | Request, init: RequestInit = {}) => {
    const href = String(url)
    calls.push({ url: href, init })
    if (init.method === 'POST') {
      return new Response(JSON.stringify({ jobId: 'r-1' }), { status: opts.submitStatus ?? 202 })
    }
    const body = jobs[Math.min(polled++, jobs.length - 1)]
    return new Response(JSON.stringify(body), { status: 200 })
  }
  return { fetch: impl as unknown as typeof fetch, calls }
}

const done = (documents: unknown[], extra: Record<string, unknown> = {}) => ({
  jobId: 'r-1',
  status: 'done',
  costUsd: 0.004,
  warnings: [],
  dossier: { documents },
  ...extra,
})

const client = (svc: ReturnType<typeof fakeService>, token = 'rt') =>
  createResearchClient({
    baseUrl: 'http://127.0.0.1:8088',
    token,
    fetch: svc.fetch,
    sleep: async () => {},
    logger: log,
  })

describe('research client: queries', () => {
  it('submits dump mode with the queries and the token, polls, and maps the documents', async () => {
    const svc = fakeService([
      { jobId: 'r-1', status: 'running' },
      done([
        { url: 'https://nist.gov/x', title: 'NIST', kind: 'page', via: 'search', text: 'body' },
      ]),
    ])
    const reply = await client(svc).research({
      itemId: 'item-1',
      title: 'post quantum',
      canonicalUrl: 'https://example.com/a',
      queries: ['what is pqc'],
      budget: { maxUsd: 0.05, maxSearches: 1, maxPages: 8, targetChars: 120000 },
    })
    expect(reply).toEqual({
      documents: [{ url: 'https://nist.gov/x', title: 'NIST', text: 'body' }],
      warnings: [],
      costUsd: 0.004,
      jobId: 'r-1',
    })
    const submit = svc.calls[0]!
    expect(submit.url).toBe('http://127.0.0.1:8088/v1/dossier')
    expect(new Headers(submit.init.headers).get('authorization')).toBe('Bearer rt')
    expect(JSON.parse(String(submit.init.body))).toMatchObject({
      itemId: 'item-1',
      mode: 'dump',
      mentions: [],
      queries: ['what is pqc'],
      kind: 'article',
    })
    expect(svc.calls[1]!.url).toBe('http://127.0.0.1:8088/v1/jobs/r-1')
  })

  it('sends no authorization header when there is no token', async () => {
    const svc = fakeService([done([])])
    await client(svc, '').research({
      itemId: 'i',
      title: 't',
      canonicalUrl: 'https://example.com/a',
      queries: ['q'],
      budget: { maxUsd: 0.05, maxSearches: 1, maxPages: 1, targetChars: 10000 },
    })
    expect(new Headers(svc.calls[0]!.init.headers).has('authorization')).toBe(false)
  })

  it('fails with a typed error when the service is busy, the job fails or times out', async () => {
    const req = {
      itemId: 'i',
      title: 't',
      canonicalUrl: 'https://example.com/a',
      queries: ['q'],
      budget: { maxUsd: 0.05, maxSearches: 1, maxPages: 1, targetChars: 10000 },
    }
    await expect(
      client(fakeService([], { submitStatus: 429 })).research(req),
    ).rejects.toMatchObject({
      reason: 'busy',
    })
    const failed = fakeService([
      { jobId: 'r-1', status: 'failed', error: 'timeout', costUsd: 0.01 },
    ])
    await expect(client(failed).research(req)).rejects.toBeInstanceOf(ResearchFailure)
    const slow = createResearchClient({
      baseUrl: 'http://127.0.0.1:8088',
      token: 't',
      fetch: fakeService([{ jobId: 'r-1', status: 'running' }]).fetch,
      sleep: async () => {},
      timeoutMs: -1,
      logger: log,
    })
    await expect(slow.research(req)).rejects.toMatchObject({ reason: 'timeout' })
  })

  it('does not follow a redirect', async () => {
    const impl = vi.fn(
      async (_url: string, _init?: RequestInit) =>
        new Response(null, { status: 302, headers: { location: 'http://evil' } }),
    )
    const c = createResearchClient({
      baseUrl: 'http://127.0.0.1:8088',
      token: 't',
      fetch: impl as unknown as typeof fetch,
      sleep: async () => {},
      logger: log,
    })
    await expect(
      c.research({
        itemId: 'i',
        title: 't',
        canonicalUrl: 'https://example.com/a',
        queries: ['q'],
        budget: { maxUsd: 0.05, maxSearches: 1, maxPages: 1, targetChars: 10000 },
      }),
    ).rejects.toBeInstanceOf(ResearchFailure)
    expect(impl.mock.calls[0]![1]).toMatchObject({ redirect: 'manual' })
  })
})

describe('research client: only inside a job', () => {
  it('refuses every call, unsent, while no job holds the lock', async () => {
    const svc = fakeService([done([])])
    let inJob = false
    const c = createResearchClient({
      baseUrl: 'http://127.0.0.1:8088',
      token: 't',
      fetch: svc.fetch,
      sleep: async () => {},
      logger: log,
      inJob: () => inJob,
    })
    const req = {
      itemId: 'i',
      title: 't',
      canonicalUrl: 'https://example.com/a',
      queries: ['q'],
      budget: { maxUsd: 0.05, maxSearches: 1, maxPages: 1, targetChars: 10000 },
    }
    await expect(c.research(req)).rejects.toMatchObject({ reason: 'outside_job' })
    expect(svc.calls).toHaveLength(0)
    inJob = true
    await expect(c.research(req)).resolves.toMatchObject({ jobId: 'r-1' })
  })
})

describe('research client: evidence', () => {
  const job = {
    itemId: 'item-1',
    title: 'A post',
    canonicalUrl: 'https://www.example.com/post',
    source: 'news' as const,
    evidence: 'The story as the item carried it.',
  }

  it('turns the dump into chunks in the header format the facts stage reads', async () => {
    const svc = fakeService([
      done([
        {
          url: 'https://www.example.com/post',
          title: 'A post',
          kind: 'article',
          via: 'linked',
          text: 'Page text.',
        },
        {
          url: 'https://other.org/a',
          title: 'Other',
          kind: 'weird-kind',
          via: 'search',
          text: 'More text.',
        },
      ]),
    ])
    const evidence = await client(svc).evidence(job)
    expect(evidence).not.toBeNull()
    const chunks = evidence!.chunks
    expect(chunks[0]).toMatchObject({ source: 'news', text: 'The story as the item carried it.' })
    expect(chunks[0]!.sourceUrl).toBeUndefined()
    expect(chunks[1]).toMatchObject({
      label: 'article',
      sourceUrl: 'https://www.example.com/post',
      text: '[article, example.com] A post (source: https://www.example.com/post)\nPage text.',
    })
    expect(
      chunks[2]!.text.startsWith('[page, other.org] Other (source: https://other.org/a)\n'),
    ).toBe(true)
    expect(evidence!.promptChunkIds).toEqual(chunks.map((c) => c.id))
    const body = JSON.parse(String(svc.calls[0]!.init.body))
    expect(body.mentions[0]).toMatchObject({
      id: 'item-1',
      source: 'news',
      url: 'https://www.example.com/post',
      body: 'The story as the item carried it.',
    })
    expect(body.queries).toEqual([])
    expect(body.mentions).toHaveLength(1)
    expect(body.budget).toEqual({
      maxUsd: 0.15,
      maxSearches: 4,
      maxPages: 12,
      targetChars: 100_000,
    })
  })

  it('sends every other mention after the canonical one, without a body', async () => {
    const svc = fakeService([done([])])
    await client(svc).evidence({
      ...job,
      mentions: [
        { source: 'hn', url: 'https://news.ycombinator.com/item?id=7', title: 'HN thread' },
        { source: 'reddit', url: 'https://www.example.com/post' },
        { source: 'reddit', url: 'https://www.reddit.com/r/x/comments/1' },
        { source: 'hn', url: 'https://news.ycombinator.com/item?id=7' },
      ],
    })
    const { mentions } = JSON.parse(String(svc.calls[0]!.init.body))
    expect(mentions).toEqual([
      {
        id: 'item-1',
        source: 'news',
        url: 'https://www.example.com/post',
        linkedUrl: 'https://www.example.com/post',
        title: 'A post',
        body: 'The story as the item carried it.',
      },
      {
        id: 'item-1:m1',
        source: 'hn',
        url: 'https://news.ycombinator.com/item?id=7',
        linkedUrl: 'https://news.ycombinator.com/item?id=7',
        title: 'HN thread',
      },
      {
        id: 'item-1:m3',
        source: 'reddit',
        url: 'https://www.reddit.com/r/x/comments/1',
        linkedUrl: 'https://www.reddit.com/r/x/comments/1',
        title: 'reddit.com',
      },
    ])
  })

  it('asks for the linked article when an HN or Reddit item points at one', async () => {
    const svc = fakeService([done([])])
    await client(svc).evidence({ ...job, source: 'hn' })
    const { mentions } = JSON.parse(String(svc.calls[0]!.init.body))
    expect(mentions[0]).toMatchObject({ source: 'news', url: 'https://www.example.com/post' })
  })

  it('keeps a thread a thread, and every other source as it is', () => {
    const at = (source: 'hn' | 'reddit' | 'youtube', canonicalUrl: string) =>
      canonicalSource({ source, canonicalUrl })
    expect(at('hn', 'https://news.ycombinator.com/item?id=7')).toBe('hn')
    expect(at('reddit', 'https://old.reddit.com/r/x/comments/1')).toBe('reddit')
    expect(at('reddit', 'https://redd.it/abc')).toBe('reddit')
    expect(at('reddit', 'https://www.dexerto.com/story')).toBe('news')
    expect(at('youtube', 'https://www.youtube.com/watch?v=x')).toBe('youtube')
  })

  it('splits long pages into numbered parts', () => {
    const para = 'p'.repeat(2500)
    const parts = splitDocument([para, para, para].join('\n\n'), 6000)
    expect(parts).toHaveLength(2)
    expect(parts.every((p) => p.length <= 6000)).toBe(true)
  })

  it('falls back to the item text when the service fails, and is null with no text', async () => {
    const down = {
      fetch: (async () => {
        throw new Error('refused')
      }) as unknown as typeof fetch,
      calls: [],
    }
    const fromText = await client(down).evidence(job)
    expect(fromText!.chunks).toHaveLength(1)
    expect(fromText!.chunks[0]!.text).toBe('The story as the item carried it.')
    expect(await client(down).evidence({ ...job, evidence: undefined })).toBeNull()
  })
})
