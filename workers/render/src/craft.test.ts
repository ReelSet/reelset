import { describe, expect, it } from 'vitest'
import {
  assertJobComplete,
  jobStateSchema,
  reportSchema,
  studioCraftJobSchema,
} from '../../../services/studio/contract/job'
import { parseJobPayload } from '../../../services/studio/api/payload'
import { PROMPT_CATALOG } from '../../../services/studio/pipeline/prompts'
import {
  attemptsOf,
  buildStudioJob,
  craftCredits,
  craftSpendRows,
  craftVoiceSpendRow,
  evidenceText,
  jobBroll,
  jobImages,
  jobAngle,
  jobEvidence,
  jobMentions,
  missingPrompt,
  pipelineMeta,
  storyText,
  studioReportSchema,
  studioStateSchema,
} from './craft'
import {
  PROMPT_SENTINEL,
  doneState,
  fixtureWorld,
  makeReport,
  makeResolved,
  resolveFromWorld,
} from './craft-testing'
import { makeItem } from './testing'

const brollPick = (id: number, over: object = {}) => ({
  url: `https://videos.pexels.com/video-files/${id}/a.mp4`,
  id,
  beat: 0,
  seconds: 6,
  creator: 'Ana Lee',
  creatorUrl: 'https://www.pexels.com/@ana',
  pageUrl: `https://www.pexels.com/video/clip-${id}/`,
  ...over,
})

describe('the worker payload matches the box contract', () => {
  const item = makeItem({
    images: [
      { url: 'https://img.example/og.png', kind: 'og', alt: 'Cover', width: 1200, height: 630 },
      { url: 'https://img.example/fig.png', kind: 'figure', caption: 'Fig 1', role: 'figure' },
    ],
    facts: {
      repo: {
        owner: 'acme',
        name: 'widget',
        description: 'A cache',
        stars: 1200,
        topics: ['rust'],
      },
      hn: { points: 300, comments: 80, topComment: 'Nice.' },
    },
  })

  it('parses with the strict job schema, models complete', () => {
    const job = buildStudioJob({
      jobId: 'r' + 'a'.repeat(40),
      item: { ...item, source: 'github' },
      resolved: makeResolved(),
      broll: [brollPick(1), brollPick(2)],
    })
    const parsed = studioCraftJobSchema.parse(job)
    assertJobComplete(parsed)
    expect(parsed.broll.map((b) => b.id)).toEqual(['1', '2'])
    expect(parsed.images).toHaveLength(2)
    expect(parsed.promptSet).toBe('b'.repeat(64))
  })

  it('sends itemKind from the item, and the box accepts it', () => {
    const job = buildStudioJob({
      jobId: 'rabc',
      item: { ...item, kind: 'repo', source: 'github' },
      resolved: makeResolved(),
      broll: [],
    })
    expect(studioCraftJobSchema.parse(job).itemKind).toBe('repo')
    const none = buildStudioJob({
      jobId: 'rabc',
      item: { ...item, kind: null, source: 'github' },
      resolved: makeResolved(),
      broll: [],
    })
    expect('itemKind' in none).toBe(false)
  })

  it('sends the ingest hook and TLDR as the angle, and the box accepts it', () => {
    const job = buildStudioJob({
      jobId: 'rabc',
      item: { ...item, tldr: '  Limits drain\n out of sight.  ', source: 'github' },
      resolved: makeResolved(),
      broll: [],
    })
    expect(studioCraftJobSchema.parse(job).angle).toEqual({
      hook: (item.script as { hook: string }).hook,
      summary: 'Limits drain out of sight.',
    })
  })

  it('parses with optional prompt slots pinned and no evidence or images', () => {
    const resolved = makeResolved()
    resolved.profile.prompts.reelContext = 'craft.reelContext@1'
    resolved.prompts.reelContext = { ...resolved.prompts.system, name: 'craft.reelContext' }
    const bare = makeItem({ images: [], facts: {} })
    const job = buildStudioJob({
      jobId: 'rabc',
      item: { ...bare, source: 'news' },
      resolved,
      broll: [],
    })
    expect('evidence' in job).toBe(false)
    expect(studioCraftJobSchema.parse(job).prompts.reelContext?.name).toBe('craft.reelContext')
  })

  it('parses a sample done report and state with both the contract and the worker schemas', () => {
    const report = makeReport()
    const full = { jobId: 'rabc', itemId: 'i', pipeline: 'studio-craft' as const, ...report }
    expect(reportSchema.safeParse(full).success).toBe(true)
    expect(studioReportSchema.safeParse(full).success).toBe(true)
    for (const state of [
      { state: 'running' },
      { state: 'absent' },
      { state: 'done', report: full },
      { state: 'gated', reasons: ['claims-match-facts'], report: full },
      { state: 'failed', reasons: ['budget'] },
    ]) {
      expect(jobStateSchema.safeParse(state).success).toBe(true)
      expect(studioStateSchema.safeParse(state).success).toBe(true)
    }
    expect(jobStateSchema.safeParse({ state: 'done', report: { ...full, extra: 1 } }).success).toBe(
      false,
    )
  })

  it('drops report fields the worker does not read, so none can reach the database', () => {
    const parsed = studioStateSchema.parse({
      state: 'done',
      report: { ...makeReport(), scriptText: PROMPT_SENTINEL },
    })
    expect(JSON.stringify(parsed)).not.toContain(PROMPT_SENTINEL)
    expect(JSON.stringify(pipelineMeta(parsed.report))).not.toContain(PROMPT_SENTINEL)
  })

  it('carries the trace pointer as a key and nothing else', () => {
    const meta = pipelineMeta(makeReport(), { traceKey: 'traces/i/k.json' })
    expect(meta.traceKey).toBe('traces/i/k.json')
    expect(pipelineMeta(makeReport())).not.toHaveProperty('traceKey')
  })
})

describe('the box accepts what the worker builds', () => {
  const buildFrom = async (
    mutate: (rows: Awaited<ReturnType<typeof fixtureWorld>>) => void = () => {},
  ) => {
    const world = await fixtureWorld()
    mutate(world)
    const resolved = await resolveFromWorld(world)
    const item = makeItem({
      images: [
        { url: 'https://img.example/og.png', kind: 'og', alt: 'Cover', width: 1200, height: 630 },
      ],
      facts: { repo: { owner: 'acme', name: 'widget', description: 'A cache', stars: 1200 } },
    })
    const job = buildStudioJob({
      jobId: 'r' + 'a'.repeat(40),
      item: { ...item, source: 'github' },
      resolved,
      broll: [brollPick(1), brollPick(2)],
    })
    return { job, resolved }
  }

  it('passes the full box validator when built from database rows, as sent over the wire', async () => {
    const { job, resolved } = await buildFrom()
    const out = parseJobPayload(JSON.parse(JSON.stringify(job)))
    expect(out.ok ? [] : out.issues).toEqual([])
    expect(job.profileRef).toBe('craft-ds@1')
    expect(job.promptSet).toBe(resolved.promptSetHash)
    expect(Object.keys(job.scriptPrompts).sort()).toEqual(Object.keys(PROMPT_CATALOG).sort())
    expect(job.scriptPrompts['studio.plan.tail']).toMatchObject({ version: 2 })
  })

  it('moves the prompt-set hash when a script row gets a new version', async () => {
    const before = await buildFrom()
    const after = await buildFrom(async (world) => {
      const row = world.scriptPrompts[0]!
      const content = 'a newer text'
      const { sha256Hex } = await import('@reelset/core')
      Object.assign(row, { version: 3, content, sha256: await sha256Hex(content) })
    })
    expect(after.job.promptSet).not.toBe(before.job.promptSet)
  })

  it('stays valid with an alt text past the box limit and with a hostile title', async () => {
    const world = await fixtureWorld()
    const resolved = await resolveFromWorld(world)
    const item = makeItem({
      title: 'T'.repeat(900),
      images: [{ url: 'https://img.example/og.png', kind: 'og', alt: 'x'.repeat(2000) }],
    })
    const job = buildStudioJob({
      jobId: 'rabc',
      item: { ...item, source: 'news' },
      resolved,
      broll: [],
    })
    const out = parseJobPayload(JSON.parse(JSON.stringify(job)))
    expect(out.ok ? [] : out.issues).toEqual([])
  })

  it('is rejected by the box when a script row is missing, and by the worker before that', async () => {
    const { job, resolved } = await buildFrom((world) => {
      world.scriptPrompts = world.scriptPrompts.filter((r) => r['name'] !== 'studio.plan.task')
    })
    const out = parseJobPayload(JSON.parse(JSON.stringify(job)))
    expect(out.ok ? [] : out.issues).toContain('scriptPrompts: studio.plan.task is missing')
    expect(missingPrompt(resolved)).toBe('studio.plan.task')
  })
})

describe('missingPrompt', () => {
  it('is null for a complete profile', () => {
    expect(missingPrompt(makeResolved())).toBeNull()
  })

  it('names the first script row the catalog needs and the resolved set lacks', () => {
    const resolved = makeResolved()
    delete resolved.scriptPrompts['studio.hook.task']
    expect(missingPrompt(resolved)).toBe('studio.hook.task')
  })

  it('names an author slot the profile did not pin, which the box refuses', () => {
    const resolved = makeResolved()
    delete resolved.prompts.reelContext
    expect(missingPrompt(resolved)).toBe('reelContext')
  })
})

describe('payload parts', () => {
  it('keeps Pexels picks once each, https only, at most 20, with their credits', () => {
    const picks = [
      brollPick(1),
      brollPick(1),
      brollPick(2, { url: 'http://videos.pexels.com/x.mp4' }),
      brollPick(3, { creatorUrl: '' }),
      ...Array.from({ length: 30 }, (_, i) => brollPick(100 + i)),
    ]
    const out = jobBroll(picks)
    expect(out.map((b) => b.id).slice(0, 2)).toEqual(['1', '100'])
    expect(out).toHaveLength(20)
    expect(out[0]).toEqual({
      id: '1',
      url: 'https://videos.pexels.com/video-files/1/a.mp4',
      creator: 'Ana Lee',
      creatorUrl: 'https://www.pexels.com/@ana',
      pageUrl: 'https://www.pexels.com/video/clip-1/',
      duration: 6,
    })
  })

  it('sends item images without the classic-only fields and drops junk and http', () => {
    const out = jobImages({
      images: [
        {
          url: 'https://a.example/1.png',
          kind: 'og',
          caption: 'x',
          text: 'y',
          focus: { x: 0, y: 0 },
        },
        { url: 'https://a.example/2.png', kind: 'thumbnail', role: 'junk' },
        { url: 'http://a.example/3.png', kind: 'og' },
      ],
    })
    expect(out).toEqual([{ url: 'https://a.example/1.png' }])
  })

  it('writes evidence as plain lines and nothing for an item without facts', () => {
    expect(evidenceText({})).toBeUndefined()
    const text = evidenceText({
      paper: { authors: ['A', 'B'], abstract: 'We show X.' },
      youtube: { channel: 'Chan', views: 10, duration: '12:00' },
    })!
    expect(text).toContain('Paper authors: A, B')
    expect(text).toContain('Abstract: We show X.')
    expect(text).toContain('YouTube video by Chan, 10 views, 12:00')
  })
})

describe('report references and voice', () => {
  const base = { ...makeReport(), jobId: 'rabc', itemId: 'i', pipeline: 'studio-craft' }
  const ref = (n: number, over: object = {}) => ({
    title: `Story ${n}`,
    url: `https://news.example/${n}`,
    host: 'news.example',
    kind: 'news',
    ...over,
  })

  it('defaults to no references and no voice for a report from an older box', () => {
    const { references: _r, ...old } = base
    const parsed = studioReportSchema.parse(old)
    expect(parsed.references).toEqual([])
    expect(parsed.voice).toBeUndefined()
  })

  it('drops a bad reference on its own and keeps at most six', () => {
    const references = [
      ref(1),
      ref(2, { url: 'not a url' }),
      ref(3, { url: 'javascript:alert(1)' }),
      ref(4, { kind: 'ad' }),
      ref(5, { title: 'x'.repeat(301) }),
      ...Array.from({ length: 8 }, (_, i) => ref(10 + i)),
    ]
    const parsed = studioReportSchema.parse({ ...base, references })
    expect(parsed.references.map((r) => r.url)).toEqual([
      'https://news.example/1',
      ...Array.from({ length: 5 }, (_, i) => `https://news.example/${10 + i}`),
    ])
  })

  it('ignores a malformed voice instead of failing the report', () => {
    const voice = { engine: 'qwen', fallbackUsed: false, gpuUsd: -1, seconds: 3 }
    const parsed = studioReportSchema.parse({ ...base, voice })
    expect(parsed.voice).toBeUndefined()
  })

  it('writes one source credit per distinct reference URL after the stock credits', () => {
    const report = makeReport({
      references: [ref(1), ref(1), { ...ref(2), kind: 'concept' }] as never,
    })
    const credits = craftCredits(report)
    expect(credits.map((c) => c.kind)).toEqual(['stock', 'stock', 'source', 'source'])
    expect(credits[3]).toEqual({
      kind: 'source',
      title: 'Story 2',
      url: 'https://news.example/2',
      host: 'news.example',
      sourceKind: 'concept',
    })
  })

  it('makes a tts row only when the voice cost something', () => {
    const qwen = { engine: 'qwen' as const, fallbackUsed: false, gpuUsd: 0.02, seconds: 30 }
    expect(craftVoiceSpendRow(makeReport({ voice: qwen }), 'k')).toEqual({
      category: 'tts',
      units: 30,
      costUsd: 0.02,
      meta: {
        renderKey: 'k',
        provider: 'qwen-genz',
        pipeline: 'studio-craft',
        unit: 'seconds',
        fallbackUsed: false,
      },
    })
    expect(craftVoiceSpendRow(makeReport({ voice: { ...qwen, gpuUsd: 0 } }), 'k')).toBeNull()
    expect(craftVoiceSpendRow(makeReport(), 'k')).toBeNull()
  })
})

describe('jobMentions', () => {
  const mention = (url: string | null, over: object = {}) => ({
    source: 'hn' as const,
    url,
    title: 'T',
    ...over,
  })
  const canonicalUrl = 'https://github.com/acme/widget'

  it('keeps valid http(s) links once, never the canonical URL, with the title when there is one', () => {
    const out = jobMentions({
      canonicalUrl,
      mentions: [
        mention(canonicalUrl),
        mention(null),
        mention('not a url'),
        mention('ftp://x.example/a'),
        mention('https://news.ycombinator.com/item?id=1', { title: null }),
        mention('https://news.ycombinator.com/item?id=1'),
        mention('https://reddit.com/r/x/1', { source: 'reddit', title: 'y'.repeat(600) }),
      ],
    })
    expect(out).toEqual([
      { source: 'hn', url: 'https://news.ycombinator.com/item?id=1' },
      { source: 'reddit', url: 'https://reddit.com/r/x/1', title: 'y'.repeat(500) },
    ])
  })

  it('sends at most ten and drops a source the box does not know', () => {
    const mentions = [
      mention('https://a.example/x', { source: 'mastodon' }),
      ...Array.from({ length: 15 }, (_, i) => mention(`https://a.example/${i}`)),
    ]
    const out = jobMentions({ canonicalUrl, mentions: mentions as never })
    expect(out).toHaveLength(10)
    expect(out[0]!.url).toBe('https://a.example/0')
  })

  it('parses with the strict box job schema', async () => {
    const world = await fixtureWorld()
    const job = buildStudioJob({
      jobId: 'rabc',
      item: {
        ...makeItem({ mentions: [mention('https://news.ycombinator.com/item?id=1')] }),
        source: 'github',
      },
      resolved: await resolveFromWorld(world),
      broll: [],
    })
    expect(studioCraftJobSchema.parse(job).mentions).toHaveLength(1)
  })
})

describe('report to rows', () => {
  it('turns every llm entry into a spend row and skips entries with no calls', () => {
    const report = makeReport()
    report.llm.push({ ...report.llm[0]!, role: 'reviewer', calls: 0, costUsd: 0 })
    const rows = craftSpendRows(report, 'key1')
    expect(rows).toHaveLength(3)
    expect(rows[0]).toEqual({
      category: 'llm',
      units: 16_000,
      costUsd: 0.0042,
      meta: expect.objectContaining({
        role: 'planner',
        model: 'deepseek-flash',
        profile: 'craft-ds@1',
        promptSet: 'b'.repeat(64),
        pipeline: 'studio-craft',
        renderKey: 'key1',
      }),
    })
  })

  it('keeps the credits of used clips once each and flags them for the craft caption', () => {
    const report = makeReport()
    report.pexelsCredits.push({ ...report.pexelsCredits[0]! })
    const credits = craftCredits(report)
    expect(credits).toHaveLength(2)
    expect(credits.every((c) => c.craft === true && c.kind === 'stock')).toBe(true)
  })

  it('writes meta with names, versions, hashes and numbers only', () => {
    const state = doneState({
      gateReasons: ['x'.repeat(400)],
      fallbacks: [{ sceneId: 's3', reason: 'lint' }],
    })
    const meta = pipelineMeta(state.report, {
      fallback: { reason: 'gated', reasons: ['claims-match-facts'] },
    })
    expect(meta).toMatchObject({
      pipeline: 'studio-craft',
      profile: 'craft-ds@1',
      kitVersion: 1,
      fallbacks: [{ sceneId: 's3', reason: 'lint' }],
      fallback: { reason: 'gated', reasons: ['claims-match-facts'] },
    })
    expect((meta.gateReasons as string[])[0]!.length).toBeLessThanOrEqual(300)
    expect(Object.keys(meta)).not.toContain('prompts_text')
  })

  it('has no report to describe for an attempt that failed before anything ran', () => {
    expect(pipelineMeta(undefined, { fallback: { reason: 'timeout' } })).toEqual({
      pipeline: 'studio-craft',
      fallback: { reason: 'timeout' },
    })
  })

  it('keeps every attempt with its reason, reasons and time, clipped like any other text', () => {
    const attempts = [
      {
        n: 1,
        reason: 'gated' as const,
        reasons: ['claims-match-facts'],
        at: '2026-12-05T10:00:00.000Z',
      },
      {
        n: 2,
        reason: 'timeout' as const,
        reasons: ['x'.repeat(400)],
        at: '2026-12-05T10:50:00.000Z',
      },
    ]
    const meta = pipelineMeta(undefined, { attempts })
    const kept = meta.attempts as { n: number; reason: string; reasons: string[]; at: string }[]
    expect(kept.map((a) => [a.n, a.reason, a.at])).toEqual([
      [1, 'gated', '2026-12-05T10:00:00.000Z'],
      [2, 'timeout', '2026-12-05T10:50:00.000Z'],
    ])
    expect(kept[1]!.reasons[0]!.length).toBeLessThanOrEqual(300)
  })

  it('reads attempts back from a stored meta and drops malformed entries', () => {
    const stored = {
      attempts: [
        { n: 1, reason: 'gated', reasons: ['a'], at: '2026-12-05T10:00:00.000Z' },
        { n: 'x', reason: 'gated' },
        { n: 2, reason: 'spend_cap', reasons: [], at: 'z' },
        null,
      ],
    }
    expect(attemptsOf(stored)).toEqual([
      { n: 1, reason: 'gated', reasons: ['a'], at: '2026-12-05T10:00:00.000Z' },
    ])
    expect(attemptsOf(null)).toEqual([])
    expect(attemptsOf({ attempts: 'no' })).toEqual([])
    expect(attemptsOf({ earlier: stored.attempts }, 'earlier')).toHaveLength(1)
  })
})

describe('jobAngle', () => {
  it('is null when ingest wrote neither a hook nor a TLDR', () => {
    expect(jobAngle({ script: null, tldr: null })).toBeNull()
    expect(jobAngle({ script: { beats: [] }, tldr: '   ' })).toBeNull()
  })

  it('keeps whichever part exists', () => {
    expect(jobAngle({ script: { hook: 'A hook.' }, tldr: null })).toEqual({ hook: 'A hook.' })
    expect(jobAngle({ script: 'not an object', tldr: 'Sum.' })).toEqual({ summary: 'Sum.' })
  })

  it('clips long text to the box limits with an ellipsis', () => {
    const angle = jobAngle({ script: { hook: 'word '.repeat(200) }, tldr: 'x'.repeat(2000) })!
    expect(angle.hook!.length).toBeLessThanOrEqual(300)
    expect(angle.hook!.endsWith('\u2026')).toBe(true)
    expect(angle.summary!.length).toBe(800)
  })
})

describe('the story text the box plans from', () => {
  it('puts the saved article or transcript after the stats, under one heading', () => {
    const text = jobEvidence({
      facts: { youtube: { channel: 'Chan' } },
      storyChunks: ['First part of the transcript.', '  ', 'Second part.'],
    })!
    expect(text.indexOf('YouTube video by Chan')).toBeLessThan(text.indexOf('transcript'))
    expect(text).toContain('First part of the transcript.\n\nSecond part.')
  })

  it('stays undefined with neither stats nor saved text', () => {
    expect(jobEvidence({ facts: {}, storyChunks: [] })).toBeUndefined()
    expect(jobEvidence({ facts: {} })).toBeUndefined()
  })

  it('keeps whole chunks within the cap, and clips a first chunk that alone is too long', () => {
    const kept = storyText(['a'.repeat(60), 'b'.repeat(60), 'c'.repeat(60)], 220)!
    expect(kept.length).toBeLessThanOrEqual(220)
    expect(kept).toContain('a'.repeat(60))
    expect(kept).not.toContain('c'.repeat(60))
    const clipped = storyText(['x'.repeat(5000)], 300)!
    expect(clipped.length).toBeLessThanOrEqual(300)
    expect(clipped).toContain('xxx')
  })

  it('goes into the job as its evidence', () => {
    const job = buildStudioJob({
      jobId: 'rabc',
      item: { ...makeItem({ facts: {}, storyChunks: ['Saved article text.'] }), source: 'news' },
      resolved: makeResolved(),
      broll: [],
    })
    expect(job.evidence).toContain('Saved article text.')
  })
})
