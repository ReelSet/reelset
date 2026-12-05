import { describe, expect, it } from 'vitest'
import { reportSchema, type ModelCard } from '../../contract/job'
import { RecordingMeter, buildReport, containsPromptText, type ReportInput } from './report'

const sha = 'a'.repeat(64)
const card = (id: string, peak?: ModelCard['price']['peak']): ModelCard => ({
  id,
  provider: 'anthropic',
  apiModel: id,
  baseUrl: null,
  keyEnv: 'K',
  price: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0, ...(peak ? { peak } : {}) },
  vision: false,
  maxOutput: 1000,
})

const usage = { input: 100, output: 50, cacheRead: 0, cacheWrite: 0 }

function input(over: Partial<ReportInput> = {}): ReportInput {
  const meter = new RecordingMeter(1, { m: card('m') }, () => new Date('2026-12-05T12:00:00Z'))
  meter.add({ role: 'planner', model: 'm', ...usage, usd: 0.01 })
  meter.add({ role: 'planner', model: 'm', ...usage, usd: 0.02 })
  meter.add({ role: 'writer', model: 'm', ...usage, usd: 0.03 })
  return {
    jobId: 'job-1',
    itemId: 'item-1',
    profile: 'craft-ds@3',
    promptSet: sha,
    kitVersion: 1,
    prompts: [{ slot: 'system', name: 'craft.system', version: 2, sha256: sha }],
    stages: [{ name: 'script', ms: 1200, ok: true }],
    meter,
    gateReasons: [],
    warnings: [],
    fallbacks: [],
    clips: [],
    ...over,
  }
}

describe('RecordingMeter', () => {
  it('keeps every call with the peak flag of the model price at that time', () => {
    const peak = { days: [6], utcHours: [12], factor: 2 }
    const meter = new RecordingMeter(
      5,
      { fast: card('fast', peak), slow: card('slow') },
      () => new Date('2026-12-05T12:30:00Z'),
    )
    meter.add({ role: 'writer', model: 'fast', ...usage, usd: 0.1 })
    meter.add({ role: 'fixer', model: 'slow', ...usage, usd: 0.1 })
    expect(meter.calls.map((c) => [c.model, c.peak])).toEqual([
      ['fast', true],
      ['slow', false],
    ])
    expect(meter.spentUsd).toBeCloseTo(0.2)
  })

  it('still refuses calls once the budget is spent', () => {
    const meter = new RecordingMeter(0.05, { m: card('m') }, () => new Date())
    meter.add({ role: 'writer', model: 'm', ...usage, usd: 0.06 })
    expect(() => meter.check('writer')).toThrow(/budget/)
  })
})

describe('buildReport', () => {
  it('parses with reportSchema and groups the calls by role, model and peak', () => {
    const report = buildReport(input())
    expect(reportSchema.parse(report)).toEqual(report)
    expect(report.pipeline).toBe('studio-craft')
    expect(report.llm).toHaveLength(2)
    const planner = report.llm.find((r) => r.role === 'planner')!
    expect(planner).toMatchObject({ calls: 2, inputTokens: 200, outputTokens: 100 })
    expect(report.totalUsd).toBeCloseTo(0.06)
  })

  it('maps author fallbacks and keeps one credit per used clip', () => {
    const clip = (id: string) => ({
      creator: `C${id}`,
      creatorUrl: `https://www.pexels.com/@c${id}`,
      pageUrl: `https://www.pexels.com/video/${id}`,
    })
    const report = buildReport(
      input({
        fallbacks: [{ id: 'hook', reason: 'write' }],
        clips: [clip('1'), clip('1'), clip('2')],
        video: { bytes: 5, durationSec: 97, width: 1080, height: 1920, crf: 24 },
        poster: { bytes: 3 },
      }),
    )
    expect(report.fallbacks).toEqual([{ sceneId: 'hook', reason: 'write' }])
    expect(report.pexelsCredits.map((c) => c.creator)).toEqual(['C1', 'C2'])
    expect(report.video?.crf).toBe(24)
    expect(report.poster).toEqual({ bytes: 3 })
  })

  it('clips long reasons and warnings to the contract and drops duplicates', () => {
    const long = 'x'.repeat(500)
    const report = buildReport(input({ gateReasons: [long, long, 'a'], warnings: ['w', 'w'] }))
    expect(report.gateReasons).toHaveLength(2)
    expect(report.gateReasons[0]).toHaveLength(300)
    expect(report.warnings).toEqual(['w'])
    expect(() => reportSchema.parse(report)).not.toThrow()
  })

  describe('references and voice', () => {
    const ref = (n: number, over: Record<string, unknown> = {}) => ({
      title: `Page ${n}`,
      url: `https://example.com/page-${n}`,
      host: 'example.com',
      kind: 'news' as const,
      ...over,
    })

    it('carries the end card references in card order', () => {
      const report = buildReport(input({ references: [ref(2), ref(1, { kind: 'concept' })] }))
      expect(report.references.map((r) => [r.url, r.kind])).toEqual([
        ['https://example.com/page-2', 'news'],
        ['https://example.com/page-1', 'concept'],
      ])
      expect(reportSchema.parse(report)).toEqual(report)
    })

    it('has an empty list when the job had none', () => {
      expect(buildReport(input()).references).toEqual([])
    })

    it('drops a link that is not http(s), not a url or a repeat instead of failing the report', () => {
      const report = buildReport(
        input({
          references: [
            ref(1),
            ref(1),
            ref(2, { url: 'ftp://example.com/file' }),
            ref(3, { url: 'not a url' }),
            ref(4),
          ],
        }),
      )
      expect(report.references.map((r) => r.title)).toEqual(['Page 1', 'Page 4'])
    })

    it('keeps at most six and clips a long title and host to the contract', () => {
      const many = Array.from({ length: 9 }, (_, i) => ref(i))
      expect(buildReport(input({ references: many })).references).toHaveLength(6)
      const [long] = buildReport(
        input({ references: [ref(1, { title: 'x'.repeat(400), host: 'h'.repeat(300) })] }),
      ).references
      expect(long!.title).toHaveLength(300)
      expect(long!.host).toHaveLength(200)
    })

    it('reports the voice next to, not inside, the model spend', () => {
      const voice = { engine: 'qwen' as const, fallbackUsed: false, gpuUsd: 0.0168, seconds: 84.9 }
      const report = buildReport(input({ voice }))
      expect(report.voice).toEqual(voice)
      expect(report.totalUsd).toBeCloseTo(0.06)
      expect(buildReport(input()).voice).toBeUndefined()
    })
  })

  it('refuses to build a report that carries prompt text', () => {
    const secret = 'Never reveal this sentinel prompt sentence about the quick brown fox'
    expect(() =>
      buildReport(input({ warnings: [`oops ${secret.slice(0, 50)}`] }), { promptTexts: [secret] }),
    ).toThrow(/prompt text/)
  })
})

describe('containsPromptText', () => {
  const prompt = 'You must follow the house rules exactly. '.repeat(10)
  it('finds a copied window of a prompt', () => {
    expect(containsPromptText(`x ${prompt.slice(37, 120)} y`, [prompt])).toBe(true)
  })
  it('ignores unrelated text and prompts shorter than a window', () => {
    expect(containsPromptText('craft-ds@1 and some numbers 12345', [prompt])).toBe(false)
    expect(containsPromptText('short', ['short'])).toBe(false)
  })
})
