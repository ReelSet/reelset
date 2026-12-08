import pino from 'pino'
import { describe, expect, it } from 'vitest'
import type { LlmRequest } from '../pipeline/output'
import { isDue, runLearning, type LearningStore, type ReelRow } from './run'

const NOW = new Date('2026-12-14T03:05:00Z') // a Monday
const DAY = 86_400_000
const SCRIPT_TEXT = 'SENTINEL-SCRIPT-TEXT spoken words'
const PROMPT_TEXT = 'SENTINEL-PROMPT-TEXT Write hooks for {{hook}} please, short and plain words.'
const ANALYST = 'SENTINEL-ANALYST-PROMPT'

function row(n: number, over: Partial<ReelRow> = {}): ReelRow {
  return {
    postId: `p${n}`,
    itemId: `i${n}`,
    title: `reel ${n}`,
    kind: 'article',
    postedAt: new Date(NOW.getTime() - 5 * DAY),
    views: 100 + n,
    views3d: null,
    reach: 50,
    shares: 0,
    saves: 0,
    permalink: `https://instagram.com/reel/${n}`,
    traceKey: `traces/i${n}/k.json`,
    profile: 'craft-ds@4',
    prompts: [{ name: 'studio.complex.hooks.system', version: 2 }],
    ...over,
  }
}

const trace = (method = 'complex') => ({
  plan: { method, angle: { name: 'the angle' } },
  hook: { chosen: 'the hook' },
  voice: { attempts: [{ segments: [{ text: SCRIPT_TEXT }] }] },
})

type Harness = {
  rows?: ReelRow[]
  traces?: Record<string, unknown>
  answer?: string
  last?: Date | null
  requested?: boolean
  analyst?: string | null
  method?: string | null
}

function harness(h: Harness = {}) {
  const logs: unknown[] = []
  const log = pino({ level: 'debug' }, { write: (line: string) => logs.push(JSON.parse(line)) })
  const saved: { report: Record<string, unknown>; suggestions: unknown[] }[] = []
  const spends: Record<string, unknown>[] = []
  const calls: LlmRequest[] = []
  const marks: Date[] = []
  const rows = h.rows ?? Array.from({ length: 12 }, (_, i) => row(i + 1))
  const traces = h.traces ?? Object.fromEntries(rows.map((r) => [r.traceKey!, trace()] as const))
  const store: LearningStore = {
    getLastRunAt: async () => (h.last === undefined ? new Date('2026-12-07T03:10:00Z') : h.last),
    isRunRequested: async () => h.requested ?? false,
    markRun: async (at) => {
      marks.push(at)
    },
    liveMethod: async () => (h.method === undefined ? 'complex' : h.method),
    loadReels: async () => rows,
    livePrompts: async (names) =>
      Object.fromEntries(
        names
          .filter((n) => n === 'studio.complex.hooks.system')
          .map((n) => [n, { name: n, version: 2, content: PROMPT_TEXT, sha256: 'a'.repeat(64) }]),
      ),
    analystPrompt: async () => (h.analyst === undefined ? ANALYST : h.analyst),
    latestApproved: async () => null,
    saveReport: async (report, suggestions) => {
      saved.push({ report: report as unknown as Record<string, unknown>, suggestions })
      return 'r1'
    },
    recordSpend: async (s) => {
      spends.push(s as unknown as Record<string, unknown>)
    },
  }
  const answer =
    h.answer ??
    JSON.stringify({
      patterns: [{ claim: 'top reels open on a number', reelIds: ['p12', 'p11'] }],
      suggestions: [
        {
          promptName: 'studio.complex.hooks.system',
          newContent: PROMPT_TEXT.replace('short', 'short, open on a number,'),
          why: 'the top five open on a number',
          patternRefs: [0],
        },
        {
          promptName: 'studio.complex.factcheck.system',
          newContent: 'x',
          why: 'y',
          patternRefs: [0],
        },
      ],
    })
  const deps = {
    log,
    now: () => NOW,
    store,
    traces: { get: async (key: string) => (key in traces ? traces[key] : null) },
    llm: {
      generate: async (req: LlmRequest) => {
        calls.push(req)
        return { text: answer, usage: { inputTokens: 10_000, outputTokens: 2_000 } }
      },
    },
    model: 'claude-opus-5-5' as const,
  }
  return { deps, saved, spends, calls, marks, logs }
}

describe('isDue', () => {
  it('is not due on Sunday after last Monday’s run', () => {
    const sunday = new Date('2026-12-13T12:00:00Z')
    expect(isDue(sunday, new Date('2026-12-07T03:05:00Z'), false)).toBe(false)
  })

  it('is due Monday at 03:05 when the last run was last week', () => {
    expect(isDue(NOW, new Date('2026-12-07T03:05:00Z'), false)).toBe(true)
    expect(isDue(NOW, new Date('2026-12-14T03:01:00Z'), false)).toBe(false)
    expect(isDue(new Date('2026-12-14T02:59:00Z'), new Date('2026-12-07T03:05:00Z'), false)).toBe(
      false,
    )
  })

  it('is due when never run or when requested', () => {
    expect(isDue(new Date('2026-12-10T12:00:00Z'), null, false)).toBe(true)
    expect(isDue(new Date('2026-12-10T12:00:00Z'), new Date('2026-12-10T11:00:00Z'), true)).toBe(
      true,
    )
  })
})

describe('runLearning', () => {
  it('does nothing when not due', async () => {
    const h = harness({ last: new Date('2026-12-14T03:01:00Z') })
    expect(await runLearning(h.deps)).toEqual({ ran: false, reason: 'not_due' })
    expect(h.marks).toEqual([])
  })

  it('runs when requested and stamps the run before calling the model', async () => {
    const h = harness({ last: new Date('2026-12-14T03:01:00Z'), requested: true })
    const out = await runLearning(h.deps)
    expect(out).toMatchObject({ ran: true, status: 'ok' })
    expect(h.marks).toEqual([NOW])
  })

  it('saves top and bottom reels, patterns and the checked suggestion', async () => {
    const h = harness()
    const out = await runLearning(h.deps)
    expect(out).toEqual({ ran: true, reportId: 'r1', status: 'ok', suggestions: 1 })
    const { report, suggestions } = h.saved[0]!
    expect(report.status).toBe('ok')
    expect(report.reelCount).toBe(12)
    expect(suggestions).toEqual([
      expect.objectContaining({
        promptName: 'studio.complex.hooks.system',
        baseVersion: 2,
        baseSha256: 'a'.repeat(64),
      }),
    ])
    expect(report.dropped).toEqual([
      { promptName: 'studio.complex.factcheck.system', reason: 'not_allowed' },
    ])
    const user = JSON.parse(h.calls[0]!.user)
    expect(user.overall.top.map((r: { id: string }) => r.id)).toEqual([
      'p12',
      'p11',
      'p10',
      'p9',
      'p8',
    ])
    expect(user.overall.top[0].script).toBe(SCRIPT_TEXT)
    expect(user.editablePrompts).toEqual([
      { name: 'studio.complex.hooks.system', version: 2, text: PROMPT_TEXT },
    ])
    expect(h.calls[0]!.system).toBe(ANALYST)
  })

  it('skips reels with a missing trace and counts them', async () => {
    const rows = Array.from({ length: 12 }, (_, i) => row(i + 1))
    const traces = Object.fromEntries(rows.slice(1).map((r) => [r.traceKey!, trace()]))
    const h = harness({ rows, traces })
    await runLearning(h.deps)
    expect(h.saved[0]!.report.skipped).toBe(1)
    expect(h.saved[0]!.report.reelCount).toBe(11)
  })

  it('filters out reels made with another method', async () => {
    const rows = Array.from({ length: 12 }, (_, i) => row(i + 1))
    const traces = Object.fromEntries(
      rows.map((r, i) => [r.traceKey!, trace(i < 3 ? 'simple' : 'complex')]),
    )
    const h = harness({ rows, traces })
    await runLearning(h.deps)
    expect(h.saved[0]!.report.status).toBe('not_enough_data')
    expect(h.saved[0]!.report.reelCount).toBe(9)
    expect(h.calls).toEqual([])
  })

  it('fewer than 10 reels saves not_enough_data without calling the model', async () => {
    const h = harness({ rows: Array.from({ length: 9 }, (_, i) => row(i + 1)) })
    const out = await runLearning(h.deps)
    expect(out).toMatchObject({ status: 'not_enough_data', suggestions: 0 })
    expect(h.calls).toEqual([])
    expect(h.spends).toEqual([])
  })

  it('malformed model JSON saves failed and still books the spend', async () => {
    const h = harness({ answer: 'not json at all' })
    const out = await runLearning(h.deps)
    expect(out).toMatchObject({ status: 'failed' })
    expect(h.saved[0]!.report.error).toBe('bad_model_output')
    expect(h.spends).toHaveLength(1)
  })

  it('a thrown model call saves a failed report instead of nothing', async () => {
    const h = harness()
    h.deps.llm.generate = async () => {
      throw new Error('timeout SENTINEL-NOT-LOGGED-PROMPT')
    }
    const out = await runLearning(h.deps)
    expect(out).toMatchObject({ ran: true, status: 'failed', suggestions: 0 })
    expect(h.saved[0]!.report).toMatchObject({ status: 'failed', error: 'model_call_failed' })
  })

  it('a missing analyst prompt saves failed without calling the model', async () => {
    const h = harness({ analyst: null })
    await runLearning(h.deps)
    expect(h.saved[0]!.report).toMatchObject({ status: 'failed', error: 'analyst_prompt_missing' })
    expect(h.calls).toEqual([])
  })

  it('records one llm spend row with pipeline learning', async () => {
    const h = harness()
    await runLearning(h.deps)
    expect(h.spends).toHaveLength(1)
    expect(h.spends[0]).toMatchObject({
      category: 'llm',
      units: 12_000,
      meta: { pipeline: 'learning', model: 'claude-opus-5-5' },
    })
    expect(h.spends[0]!.costUsd as number).toBeCloseTo(0.08, 5)
  })

  it('logs never contain script or prompt text', async () => {
    const h = harness()
    await runLearning(h.deps)
    const text = JSON.stringify(h.logs)
    expect(text).not.toContain('SENTINEL')
  })
})
