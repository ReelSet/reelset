import { join } from 'node:path'
import pino from 'pino'
import { describe, expect, it } from 'vitest'
import { jobStateSchema, reportSchema } from '../../contract/job'
import { parseJobPayload } from '../../api/payload'
import { SENTINEL, makeJob } from '../../test/job-fixture'
import type { AuthorResult } from './author/types'
import { BudgetExceededError } from './meter'
import { runJob, type EncodeOutput, type RunDeps, type ScriptResult, type Stages } from './run'
import { VoiceError } from './voice'

const job = () => {
  const parsed = parseJobPayload(makeJob())
  if (!parsed.ok) throw new Error(parsed.issues.join())
  return parsed.job
}

const gate = (over: Record<string, unknown> = {}) => ({
  ok: true,
  scenes: [],
  failing: [],
  fallbacks: [] as string[],
  fallbackCount: 0,
  fallbackBudgetExceeded: false,
  reasons: [] as string[],
  ...over,
})

const authored = (over: Partial<AuthorResult> = {}): AuthorResult => ({
  plan: [],
  scenes: [{ id: 'hook', code: 'x', fallback: false }],
  clipOf: {},
  gate: gate(),
  report: {
    stages: {},
    totalUsd: 0,
    calls: 0,
    scenes: 1,
    fallbacks: [],
    planAttempts: 1,
    compileRounds: 0,
    runtimeRounds: 0,
    gateFixed: [],
    reviewed: [],
    reverted: [],
    gateReasons: [],
    prompts: [],
  },
  ...over,
})

const scriptResult = (over: Partial<ScriptResult> = {}): ScriptResult => ({
  script: { title: 'T', chapters: [], scenes: [], caption: '' },
  references: [],
  referenceLinks: [],
  urls: new Map(),
  facts: '- [f1] fact',
  end: { name: 'T', subtitle: 'S' },
  gate: { ok: true, reasons: [], warnings: [] },
  ...over,
})

const encoded: EncodeOutput = {
  bytes: 20_000_000,
  durationSec: 97.2,
  width: 1080,
  height: 1920,
  crf: 24,
  posterBytes: 90_000,
}

function fakeStages(calls: string[], over: Partial<Stages> = {}): Stages {
  const mark = <T>(name: string, value: T) => {
    return async () => {
      calls.push(name)
      return value
    }
  }
  return {
    script: mark('script', scriptResult()),
    voice: mark('voice', {
      timeline: { fps: 30, durationInFrames: 300, scenes: [] },
      engine: 'edge' as const,
      fallbackUsed: false,
      seconds: 10,
      audioSeconds: 10,
      gpuUsd: 0,
    }),
    images: mark('images', { images: [], skipped: [], screenshot: 'off' as const, captioned: 0 }),
    broll: mark('broll', { clips: [], skipped: [] }),
    assemble: mark('assemble', {
      reel: {
        title: 'T',
        sourceLabel: 's',
        endCardAt: 9,
        words: [],
        facts: '',
        images: [],
        clips: [],
      },
      writeData: async () => {},
      clips: {},
      warnings: [],
    }),
    author: mark('author', authored()),
    finalize: mark('finalize', { scenes: 1, usedClips: [] }),
    render: mark('render', undefined),
    encode: mark('encode', encoded),
    ...over,
  }
}

function setup(stagesOver: Partial<Stages> = {}, deps: Partial<RunDeps> = {}) {
  const calls: string[] = []
  const lines: string[] = []
  const logger = pino({ level: 'debug' }, { write: (chunk: string) => void lines.push(chunk) })
  const stages = fakeStages(calls, stagesOver)
  const controller = new AbortController()
  const run = (j = job()) =>
    runJob(
      { job: j, jobDir: '/srv/studio/jobs/job-1', signal: controller.signal },
      { stages, logger, now: () => 0, ...deps },
    )
  return { calls, lines, run, controller }
}

describe('runJob', () => {
  it('runs the stages in the fixed order and ends done with a valid report', async () => {
    const { calls, run } = setup()
    const out = await run()
    expect(calls).toEqual([
      'script',
      'voice',
      'images',
      'broll',
      'assemble',
      'author',
      'finalize',
      'render',
      'encode',
    ])
    expect(out.state).toBe('done')
    if (out.state !== 'done') return
    expect(reportSchema.parse(out.report)).toEqual(out.report)
    expect(out.report.stages.map((s) => s.name)).toEqual([
      'script',
      'voice',
      'images',
      'broll',
      'assemble',
      'author',
      'render',
      'encode',
    ])
    expect(out.report.stages.every((s) => s.ok)).toBe(true)
    expect(out.report.video).toEqual({
      bytes: 20_000_000,
      durationSec: 97.2,
      width: 1080,
      height: 1920,
      crf: 24,
    })
    expect(out.report.poster).toEqual({ bytes: 90_000 })
    expect(out.report.profile).toBe('craft-ds@1')
    expect(out.video).toBe(join('/srv/studio/jobs/job-1', 'out', 'final.mp4'))
    expect(out.poster).toBe(join('/srv/studio/jobs/job-1', 'out', 'poster.jpg'))
    expect(jobStateSchema.parse({ state: out.state, report: out.report })).toBeTruthy()
  })

  it('lists craft and script prompts in the report by name, version and hash', async () => {
    const { run } = setup()
    const out = await run()
    if (out.state !== 'done') throw new Error('expected done')
    const system = out.report.prompts.find((p) => p.slot === 'system')!
    expect(system).toMatchObject({ name: 'craft.system', version: 1 })
    expect(system.sha256).toMatch(/^[0-9a-f]{64}$/)
    expect(out.report.prompts.some((p) => p.name === 'studio.plan.task')).toBe(true)
  })

  it('stops as gated when the script truth gate fails, with its reasons', async () => {
    const { calls, run } = setup({
      script: async () =>
        scriptResult({
          gate: { ok: false, reasons: ['claims-match-facts', 'citations'], warnings: ['grade-6'] },
        }),
    })
    const out = await run()
    expect(out.state).toBe('gated')
    if (out.state !== 'gated') return
    expect(out.reasons).toEqual(['claims-match-facts', 'citations'])
    expect(out.report.gateReasons).toEqual(['claims-match-facts', 'citations'])
    expect(out.report.warnings).toContain('grade-6')
    expect(calls).toEqual([])
  })

  it('gates on the author gate and does not render', async () => {
    const { calls, run } = setup({
      author: async () =>
        authored({
          gate: gate({ ok: false, reasons: ['hook:honesty:POC'], failing: [{ id: 'hook' }] }),
        }),
    })
    const out = await run()
    expect(out.state).toBe('gated')
    if (out.state !== 'gated') return
    expect(out.reasons).toEqual(['hook:honesty:POC'])
    expect(calls).not.toContain('render')
  })

  it('gates when more scenes fell back than the profile allows', async () => {
    const { run, calls } = setup({
      author: async () =>
        authored({ gate: gate({ ok: true, fallbacks: ['a', 'b', 'c'], fallbackCount: 3 }) }),
    })
    const out = await run()
    expect(out.state).toBe('gated')
    if (out.state !== 'gated') return
    expect(out.reasons).toEqual(['gate:fallbacks:3>2'])
    expect(calls).not.toContain('render')
  })

  it('stops as gated with reason budget when the meter refuses a call', async () => {
    const { run, calls } = setup({
      voice: async () => {
        throw new BudgetExceededError('writer', 1.2, 1)
      },
    })
    const out = await run()
    expect(out.state).toBe('gated')
    if (out.state !== 'gated') return
    expect(out.reasons).toEqual(['budget'])
    expect(calls).toEqual(['script'])
  })

  it('bounds the job by profile.budget.perReelUsd through the meter it hands out', async () => {
    let refused = false
    const { run } = setup({
      script: async (ctx) => {
        ctx.meter.add({
          role: 'writer',
          model: 'deepseek-flash',
          input: 1,
          output: 1,
          cacheRead: 0,
          cacheWrite: 0,
          usd: 1.5,
        })
        try {
          ctx.meter.check('writer')
        } catch {
          refused = true
        }
        return scriptResult()
      },
    })
    const out = await run()
    expect(refused).toBe(true)
    expect(out.state).toBe('done')
    if (out.state === 'done') {
      expect(out.report.totalUsd).toBeCloseTo(1.5)
      expect(out.report.llm[0]).toMatchObject({ role: 'writer', model: 'deepseek-flash', calls: 1 })
    }
  })

  it('fails with the stage and the error name only, and records the stage as not ok', async () => {
    const { run } = setup({
      author: async () => {
        throw new TypeError(`broke: ${SENTINEL} and more text that must not travel`)
      },
    })
    const out = await run()
    expect(out.state).toBe('failed')
    if (out.state !== 'failed') return
    expect(out.reasons).toEqual(['author:TypeError'])
    expect(out.report?.stages.at(-1)).toMatchObject({ name: 'author', ok: false })
    expect(JSON.stringify(out)).not.toContain('SENTINEL')
  })

  it('names the failure code of voice and coded render errors', async () => {
    const voice = setup({
      voice: async () => {
        throw new VoiceError('unsupported', 'qwen')
      },
    })
    const a = await voice.run()
    expect(a.state === 'failed' && a.reasons).toEqual(['voice:unsupported'])

    const coded = setup({
      encode: async () => {
        throw Object.assign(new Error('too big'), { code: 'too_large' })
      },
    })
    const b = await coded.run()
    expect(b.state === 'failed' && b.reasons).toEqual(['encode:too_large'])
  })

  it('stops before the next stage when the job is aborted', async () => {
    const { run, calls, controller } = setup({
      script: async () => {
        calls.push('script')
        controller.abort()
        return scriptResult()
      },
    })
    const out = await run()
    expect(out.state).toBe('failed')
    if (out.state !== 'failed') return
    expect(out.reasons).toEqual(['aborted'])
    expect(calls).toEqual(['script'])
  })

  it('puts the references and the voice summary in the report', async () => {
    const link = {
      host: 'example.com',
      title: 'A page',
      url: 'https://example.com/a',
      kind: 'news' as const,
    }
    const { run } = setup({
      script: async () => scriptResult({ referenceLinks: [link] }),
      voice: async () => ({
        timeline: { fps: 30, durationInFrames: 300, scenes: [] },
        engine: 'qwen' as const,
        fallbackUsed: false,
        seconds: 10,
        audioSeconds: 8.5,
        gpuUsd: 0.0168,
      }),
    })
    const out = await run()
    if (out.state !== 'done') throw new Error('expected done')
    expect(out.report.references).toEqual([link])
    expect(out.report.voice).toEqual({
      engine: 'qwen',
      fallbackUsed: false,
      gpuUsd: 0.0168,
      seconds: 8.5,
    })
    expect(out.report.totalUsd).toBe(0)
  })

  it('leaves the references out of the report of a script the gate stopped', async () => {
    const { run } = setup({
      script: async () =>
        scriptResult({
          gate: { ok: false, reasons: ['citations'], warnings: [] },
          referenceLinks: [
            { host: 'example.com', title: 'A', url: 'https://example.com/a', kind: 'news' },
          ],
        }),
    })
    const out = await run()
    if (out.state !== 'gated') throw new Error('expected gated')
    expect(out.report.references).toEqual([])
    expect(out.report.voice).toBeUndefined()
  })

  it('collects warnings from the stages', async () => {
    const { run } = setup({
      voice: async () => ({
        timeline: { fps: 30, durationInFrames: 300, scenes: [] },
        engine: 'edge' as const,
        fallbackUsed: true,
        seconds: 10,
        audioSeconds: 10,
        gpuUsd: 0,
      }),
      assemble: async () => ({
        reel: {
          title: 'T',
          sourceLabel: 's',
          endCardAt: 9,
          words: [],
          facts: '',
          images: [],
          clips: [],
        },
        writeData: async () => {},
        clips: {},
        warnings: ['no-music-bed'],
      }),
      images: async () => ({
        images: [],
        skipped: [{ index: 0, reason: 'junk' }],
        screenshot: 'off' as const,
        captioned: 0,
      }),
    })
    const out = await run()
    if (out.state !== 'done') throw new Error('expected done')
    expect(out.report.warnings).toEqual(
      expect.arrayContaining(['voice-fallback-edge', 'no-music-bed', 'images-skipped:1']),
    )
  })

  it('never writes prompt text to the logs, even from an error message', async () => {
    const promptWindow = makeJob().prompts.system.content as string
    const { run, lines } = setup({
      images: async () => {
        throw new Error(`failed with ${promptWindow} inside`)
      },
    })
    await run()
    const text = lines.join('\n')
    expect(text).not.toContain('SENTINEL')
    expect(text).toContain('studio-craft')
    expect(text).toContain('job-1')
  })

  it('refuses a prompt whose text does not match its hash', async () => {
    const { run, calls } = setup()
    const j = job()
    j.prompts.system.content = 'changed'
    const out = await run(j)
    expect(out.state).toBe('failed')
    if (out.state !== 'failed') return
    expect(out.reasons).toEqual(['prompts:PromptHashError'])
    expect(calls).toEqual([])
  })

  it('hands every stage a context with the job, the dirs and a bound llm factory', async () => {
    const seen: string[] = []
    const { run } = setup(
      {
        images: async (ctx) => {
          seen.push(ctx.assets.media, ctx.jobDir, ctx.job.itemId, typeof ctx.makeLlm)
          return { images: [], skipped: [], screenshot: 'off' as const, captioned: 0 }
        },
      },
      {
        createLlm: () => ({
          callRole: async () => ({
            text: 'x',
            usd: 0,
            usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            stop: 'end_turn',
            attempts: 1,
          }),
        }),
      },
    )
    await run()
    expect(seen).toEqual([
      join('/srv/studio/jobs/job-1', '.assets', 'media'),
      '/srv/studio/jobs/job-1',
      'item-1',
      'function',
    ])
  })
})
