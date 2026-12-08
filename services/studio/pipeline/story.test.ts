import pino from 'pino'
import { describe, expect, it } from 'vitest'
import { fakePromptSet } from '../test/fake-prompts'
import type { LlmRequest, StageDeps } from './deps'
import {
  STORY_LIMITS,
  buildLedger,
  parseDraft,
  runComplex,
  runSimple,
  explainQueries,
  storyDocuments,
  withBackground,
  type StoryDoc,
} from './story'

const log = pino({ level: 'silent' })

const QUOTES = {
  f1: 'getting sued for this is not worth it, the developer wrote',
  f2: 'the port nearly stalled a week earlier after the limit ran out',
  f3: 'a stranger gifted him a subscription and he promised to keep working',
}

const DOCS: StoryDoc[] = [
  { n: 1, url: 'https://example.com/repo', title: 'the repo', text: 'a compatibility layer.' },
  {
    n: 2,
    url: 'https://example.com/news',
    title: 'the news',
    text: `Some intro. ${QUOTES.f1}. Then ${QUOTES.f2}. Later ${QUOTES.f3}.`,
  },
]

const SCENE =
  'the port runs on one *person,* / and that person works on it alone. / @think the notices keep coming, / so the work could stop any day now. / @point it still runs today, / and people keep asking for more.'

function draft(over: Record<string, unknown> = {}) {
  const ids = ['open', 'alone', 'notices', 'stall', 'gift', 'close']
  return {
    title: 'the port that would not stop',
    chapters: ['PORT', 'NOTICES'],
    scenes: ids.map((id, i) => ({
      id,
      theme: i % 2 ? 'dark' : 'light',
      chapter: i === 0 || i === ids.length - 1 ? -1 : i < 3 ? 0 : 1,
      text: `@present ${SCENE}`,
      facts: [i % 2 ? 'f1' : 'f2'],
    })),
    caption: 'one person kept a port alive.\n#port #dev #news',
    facts: [
      { id: 'f1', source: 2, quote: QUOTES.f1 },
      { id: 'f2', source: 2, quote: QUOTES.f2 },
      { id: 'f3', source: 2, quote: QUOTES.f3 },
    ],
    ...over,
  }
}

function deps(answer: (req: LlmRequest) => string): { deps: StageDeps; calls: LlmRequest[] } {
  const calls: LlmRequest[] = []
  return {
    calls,
    deps: {
      prompts: fakePromptSet(),
      log,
      llm: async (req) => {
        calls.push(req)
        return { text: answer(req), costUsd: 0.001 }
      },
    },
  }
}

describe('storyDocuments', () => {
  it('puts the item text first and numbers every scraped page', () => {
    const docs = storyDocuments(
      {
        promptChunkIds: [],
        chunks: [
          { id: 'item-1:story', source: 'github', text: 'saved readme text' },
          {
            id: 'c1',
            source: 'news',
            label: 'article',
            sourceUrl: 'https://news.example/a',
            text: '[article, news.example] A story (source: https://news.example/a)\nbody one',
          },
        ],
      },
      { title: 'owner/repo', canonicalUrl: 'https://github.com/owner/repo' },
    )
    expect(docs).toEqual([
      {
        n: 1,
        url: 'https://github.com/owner/repo',
        title: 'owner/repo',
        text: 'saved readme text',
      },
      { n: 2, url: 'https://news.example/a', title: 'A story', text: 'body one' },
    ])
  })
})

describe('buildLedger', () => {
  it('keeps quotes found word for word and drops the rest with a reason', () => {
    const { ledger, dropped } = buildLedger(
      [
        { id: 'f1', source: 2, quote: QUOTES.f1 },
        { id: 'f2', source: 1, quote: QUOTES.f2 },
        { id: 'f3', source: 2, quote: 'a quote the sources never say anywhere at all' },
      ],
      DOCS,
    )
    expect(ledger.facts.map((f) => [f.id, f.sourceUrl])).toEqual([
      ['f1', 'https://example.com/news'],
      ['f2', 'https://example.com/news'],
    ])
    expect(ledger.facts[0]).toMatchObject({ claim: QUOTES.f1, quote: QUOTES.f1, kind: 'news' })
    expect([...dropped.keys()]).toEqual(['f3'])
    expect(ledger.documents.map((d) => d.url)).toEqual([
      'https://example.com/repo',
      'https://example.com/news',
    ])
  })
})

describe('parseDraft', () => {
  it('needs a facts array next to the script', () => {
    const { facts: _facts, ...noFacts } = draft()
    expect(parseDraft(noFacts).problems[0]).toMatch(/"facts" array/)
    expect(parseDraft(draft()).script?.scenes).toHaveLength(6)
  })
})

describe('runSimple', () => {
  it('writes the story in one call from every source', async () => {
    const { deps: d, calls } = deps(() => JSON.stringify(draft()))
    const run = await runSimple(d, { title: 'owner/repo', docs: DOCS })
    expect(calls.map((c) => c.label)).toEqual(['studio.simple'])
    expect(calls[0]!.system).toContain('[fake studio.simple.system]')
    expect(calls[0]!.system).toContain('[fake studio.story.format]')
    expect(calls[0]!.user).toContain('https://example.com/news')
    expect(run.script.title).toBe('the port that would not stop')
    expect(run.ledger.facts).toHaveLength(3)
    expect(run.attempts).toBe(1)
    expect(run.hook).toBe('the port runs on one person, and that person works on it alone.')
    expect(run.warnings).toEqual([])
  })

  it('asks for a repair when a cited quote is not in the sources', async () => {
    const bad = draft({
      facts: [
        { id: 'f1', source: 2, quote: 'this sentence is not in any of the sources' },
        { id: 'f2', source: 2, quote: QUOTES.f2 },
        { id: 'f3', source: 2, quote: QUOTES.f3 },
      ],
    })
    let n = 0
    const { deps: d, calls } = deps(() => JSON.stringify(n++ === 0 ? bad : draft()))
    const run = await runSimple(d, { title: 'owner/repo', docs: DOCS })
    expect(calls.map((c) => c.label)).toEqual(['studio.simple', 'studio.story.repair'])
    expect(calls[1]!.user).toContain('fact f1: the quote is not word for word in source 2')
    expect(run.attempts).toBe(2)
  })

  it('asks for a repair when a caption break cuts a sentence with a period', async () => {
    const broken = draft({
      scenes: draft().scenes.map((s, i) =>
        i === 2
          ? {
              ...s,
              text: `@present the port went *quiet.* / after that the notices came. / ${SCENE}`,
            }
          : s,
      ),
    })
    let n = 0
    const { deps: d, calls } = deps(() => JSON.stringify(n++ === 0 ? broken : draft()))
    await runSimple(d, { title: 'owner/repo', docs: DOCS })
    expect(calls.map((c) => c.label)).toEqual(['studio.simple', 'studio.story.repair'])
    expect(calls[1]!.user).toContain(
      'scene notices: a sentence goes on after a period ("quiet. after")',
    )
  })

  it('fails after three answers that never pass', async () => {
    const { deps: d, calls } = deps(() => 'not json')
    await expect(runSimple(d, { title: 'owner/repo', docs: DOCS })).rejects.toThrow(
      /failed its checks after 3 attempts/,
    )
    expect(calls).toHaveLength(3)
  })

  it('accepts a length miss on the last attempt and reports it as a warning', async () => {
    const short = draft({
      scenes: draft()
        .scenes.slice(0, STORY_LIMITS.minScenes)
        .map((s) => ({
          ...s,
          text: '@present the port and the notices run on one *person.*',
        })),
    })
    const { deps: d, calls } = deps(() => JSON.stringify(short))
    const run = await runSimple(d, { title: 'owner/repo', docs: DOCS })
    expect(calls).toHaveLength(3)
    expect(run.warnings).toEqual(['story-length'])
  })
})

describe('runComplex', () => {
  const answers =
    (over: Record<string, string> = {}) =>
    (req: LlmRequest) => {
      if (over[req.label] !== undefined) return over[req.label]!
      switch (req.label) {
        case 'studio.complex.angles':
          return JSON.stringify({
            angles: [{ name: 'b' }, { name: 'a', stakes: 'x' }],
            winner: 'a',
          })
        case 'studio.complex.hooks':
          return JSON.stringify({ hooks: [], pick: 'one person kept it alive.' })
        case 'studio.complex.write':
          return JSON.stringify(draft({ title: 'the draft' }))
        case 'studio.complex.retention':
          return JSON.stringify({
            scores: [{ scene: 1, score: 6 }],
            script: draft({ title: 'the tense one' }),
          })
        case 'studio.complex.factcheck':
          return JSON.stringify({ checks: [], script: draft({ title: 'the checked one' }) })
        default:
          return JSON.stringify(draft())
      }
    }

  it('mines angles, picks a hook, writes, then rewrites for retention and facts', async () => {
    const { deps: d, calls } = deps(answers())
    const run = await runComplex(d, { title: 'owner/repo', docs: DOCS })
    expect(calls.map((c) => c.label)).toEqual([
      'studio.complex.angles',
      'studio.complex.hooks',
      'studio.complex.write',
      'studio.complex.retention',
      'studio.complex.factcheck',
    ])
    expect(calls[1]!.user).toContain('"stakes": "x"')
    expect(calls[2]!.user).toContain('"one person kept it alive."')
    expect(calls[4]!.user).toContain('the tense one')
    expect(run.script.title).toBe('the checked one')
    expect(run.notes).toMatchObject({ angle: { name: 'a' }, retention: [{ scene: 1, score: 6 }] })
  })

  it('keeps the draft when a rewrite pass answers something unreadable', async () => {
    const { deps: d } = deps(
      answers({ 'studio.complex.retention': 'oops', 'studio.complex.factcheck': '{"checks":[]}' }),
    )
    const run = await runComplex(d, { title: 'owner/repo', docs: DOCS })
    expect(run.script.title).toBe('the draft')
  })

  const EXPLAINER = {
    url: 'https://docs.example/compiler',
    title: 'what a compiler does',
    text: 'a compiler turns source code into a program before it ever runs.',
  }

  it('researches the terms the angle asks to explain and adds them as background sources', async () => {
    const { deps: d, calls } = deps(
      answers({
        'studio.complex.angles': JSON.stringify({
          angles: [{ name: 'a' }],
          winner: 'a',
          explain: ['what is a compiler', 'what is a compiler', ''],
        }),
      }),
    )
    const asked: string[][] = []
    const run = await runComplex(d, {
      title: 'owner/repo',
      docs: DOCS,
      explain: async (queries) => {
        asked.push(queries)
        return [EXPLAINER]
      },
    })
    expect(asked).toEqual([['what is a compiler']])
    expect(calls[0]!.user).not.toContain('background explainer')
    expect(calls[2]!.user).toContain('3 "what a compiler does" [background explainer]')
    expect(run.ledger.documents.at(-1)).toMatchObject({ url: EXPLAINER.url, kind: 'concept' })
    expect(run.notes.explain).toEqual({ queries: ['what is a compiler'], added: 1 })
  })

  it('writes from the news alone when the explain step fails', async () => {
    const { deps: d, calls } = deps(
      answers({
        'studio.complex.angles': JSON.stringify({ angles: [], explain: ['what is rust'] }),
      }),
    )
    const run = await runComplex(d, {
      title: 'owner/repo',
      docs: DOCS,
      explain: async () => {
        throw new Error('research is down')
      },
    })
    expect(calls[2]!.user).not.toContain('background explainer')
    expect(run.notes.explain).toEqual({ queries: ['what is rust'], added: 0 })
  })

  it('goes on without an angle or a hook when those steps fail', async () => {
    const { deps: d, calls } = deps(
      answers({ 'studio.complex.angles': 'nope', 'studio.complex.hooks': 'nope' }),
    )
    const run = await runComplex(d, { title: 'owner/repo', docs: DOCS })
    expect(calls[2]!.user).toContain('none')
    expect(run.script.title).toBe('the checked one')
  })
})

describe('explainQueries', () => {
  it('keeps up to four distinct non-empty queries and ignores a missing list', () => {
    expect(explainQueries({ explain: ['a', 'A', ' b ', 'c', 'd', 'e'] })).toEqual([
      'a',
      'b',
      'c',
      'd',
    ])
    expect(explainQueries({ explain: 'a' })).toEqual([])
    expect(explainQueries(null)).toEqual([])
  })
})

describe('withBackground', () => {
  it('numbers explainers after the news, skips repeats and empties, and caps their size', () => {
    const big = { url: 'https://x.example/big', title: 'big', text: 'x'.repeat(9_000) }
    const out = withBackground(DOCS, [
      { url: DOCS[0]!.url, title: 'dup', text: 'same page' },
      { url: 'https://x.example/empty', title: 'empty', text: '  ' },
      big,
      { ...big, url: 'https://x.example/big2' },
      { ...big, url: 'https://x.example/big3' },
      { ...big, url: 'https://x.example/big4' },
      { ...big, url: 'https://x.example/big5' },
    ])
    const added = out.slice(DOCS.length)
    expect(added.map((d) => d.n)).toEqual([3, 4, 5, 6])
    expect(added.every((d) => d.background && d.text.length === 4_000)).toBe(true)
  })
})

describe('kind guidance block', () => {
  const kindPrompts = fakePromptSet({ 'studio.kind.repo': '[KIND-REPO]\n' })

  it('complex write system includes the kind block for the item kind', async () => {
    const { deps: d, calls } = deps((req) => {
      if (req.label === 'studio.complex.angles') return JSON.stringify({ angles: [], winner: '' })
      if (req.label === 'studio.complex.hooks') return JSON.stringify({ hooks: [], pick: '' })
      if (req.label === 'studio.complex.retention')
        return JSON.stringify({ scores: [], script: draft() })
      if (req.label === 'studio.complex.factcheck')
        return JSON.stringify({ checks: [], script: draft() })
      return JSON.stringify(draft())
    })
    await runComplex({ ...d, prompts: kindPrompts }, { title: 't', docs: DOCS, kind: 'repo' })
    const write = calls.find((c) => c.label === 'studio.complex.write')!
    expect(write.system).toContain('[KIND-REPO]')
    expect(write.system.indexOf('[KIND-REPO]')).toBeGreaterThan(
      write.system.indexOf('[fake studio.complex.write.system]'),
    )
    expect(write.system.indexOf('[KIND-REPO]')).toBeLessThan(
      write.system.indexOf('[fake studio.story.format]'),
    )
    for (const other of calls.filter((c) => c.label !== 'studio.complex.write')) {
      expect(other.system).not.toContain('[KIND-REPO]')
    }
  })

  it('simple system includes the kind block', async () => {
    const { deps: d, calls } = deps(() => JSON.stringify(draft()))
    await runSimple({ ...d, prompts: kindPrompts }, { title: 't', docs: DOCS, kind: 'repo' })
    expect(calls[0]!.system).toContain('[KIND-REPO]')
  })

  it('missing kind block writes without it', async () => {
    const { deps: d, calls } = deps(() => JSON.stringify(draft()))
    const run = await runSimple(
      { ...d, prompts: kindPrompts },
      { title: 't', docs: DOCS, kind: 'video' },
    )
    expect(run.script.title).toBe('the port that would not stop')
    expect(calls[0]!.system).not.toContain('KIND')
  })
})

