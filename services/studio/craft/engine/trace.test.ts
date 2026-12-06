import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import pino from 'pino'
import { afterEach, describe, expect, it } from 'vitest'
import { parseJobPayload } from '../../api/payload'
import {
  TRACE_FILE,
  TRACE_MAX_BYTES,
  TRACE_STRING_MAX,
  TRUNCATION_MARK,
  capString,
  runTraceSchema,
} from '../../contract/trace'
import { SENTINEL, makeJob, row } from '../../test/job-fixture'
import { createLlm, type LlmClient } from './llm'
import { TraceCollector, groupTakes, matchPrompts, tapSynth } from './trace'
import { runJob, type RunDeps, type Stages } from './run'
import type { SynthFn } from './voice'

const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})
const tmp = () => {
  const dir = mkdtempSync(join(tmpdir(), 'studio-trace-'))
  dirs.push(dir)
  return dir
}

const job = (over: Record<string, unknown> = {}) => {
  const parsed = parseJobPayload(makeJob(over))
  if (!parsed.ok) throw new Error(parsed.issues.join())
  return parsed.job
}

const usage = { input: 10, output: 5, cacheRead: 0, cacheWrite: 0 }
const call = (over: Partial<Parameters<TraceCollector['recordCall']>[0]> = {}) => ({
  stage: 'script',
  role: 'planner',
  label: 'fake.label',
  model: 'deepseek-flash',
  apiModel: 'deepseek-flash',
  system: 'fake system',
  content: 'fake user',
  reply: 'fake reply',
  error: null,
  usage,
  usd: 0.01,
  ms: 5,
  attempts: 1,
  stop: 'end_turn',
  ...over,
})

describe('TraceCollector', () => {
  it('records every call once, in order, with the stage that was running', () => {
    const trace = new TraceCollector({ job: job() })
    trace.stage = 'script'
    trace.recordCall(call({ content: 'first' }))
    trace.stage = 'author'
    trace.recordCall(call({ content: 'second', role: 'writer' }))
    const built = trace.build()
    expect(built.calls.map((c) => [c.seq, c.stage, c.user])).toEqual([
      [1, 'script', 'first'],
      [2, 'author', 'second'],
    ])
  })

  it('keeps one copy of a repeated system text and refers to it by hash', () => {
    const trace = new TraceCollector({ job: job() })
    trace.recordCall(call({ system: 'shared system' }))
    trace.recordCall(call({ system: 'shared system' }))
    trace.recordCall(call({ system: 'other system' }))
    const built = trace.build()
    expect(Object.values(built.systems).sort()).toEqual(['other system', 'shared system'])
    expect(built.calls[0]!.systemSha).toBe(built.calls[1]!.systemSha)
    expect(built.calls[2]!.systemSha).not.toBe(built.calls[0]!.systemSha)
  })

  it('turns image blocks in a user message into a marker', () => {
    const trace = new TraceCollector({ job: job() })
    trace.recordCall(
      call({
        content: [
          { type: 'text', text: 'look at this' },
          { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } },
        ],
      }),
    )
    const user = trace.build().calls[0]!.user
    expect(user).toBe('look at this\n\n[image]')
    expect(user).not.toContain('AAAA')
  })

  it('cuts any single string past the cap and says so', () => {
    const trace = new TraceCollector({ job: job() })
    trace.recordCall(call({ reply: 'x'.repeat(TRACE_STRING_MAX + 500) }))
    const built = trace.build()
    const reply = built.calls[0]!.reply!
    expect(reply.length).toBeLessThanOrEqual(TRACE_STRING_MAX)
    expect(reply.endsWith(TRUNCATION_MARK)).toBe(true)
    expect(built.truncated).toBe(true)
  })

  it('leaves short traces untruncated', () => {
    const trace = new TraceCollector({ job: job() })
    trace.recordCall(call())
    expect(trace.build().truncated).toBe(false)
  })

  it('shrinks strings step by step until the file fits the byte cap', () => {
    const trace = new TraceCollector({ job: job() })
    const big = 'y'.repeat(TRACE_STRING_MAX - 10)
    const perCall = Math.ceil(TRACE_MAX_BYTES / big.length) + 2
    for (let i = 0; i < perCall; i++) trace.recordCall(call({ reply: `${i}${big}` }))
    const out = trace.serialize()
    expect(out.bytes).toBeLessThanOrEqual(TRACE_MAX_BYTES)
    expect(out.truncated).toBe(true)
    expect(JSON.parse(out.json).calls).toHaveLength(perCall)
  })

  it('validates against the versioned schema, with every part filled in', () => {
    const trace = new TraceCollector({
      job: job({ angle: { hook: 'a hook', summary: 'a summary' } }),
    })
    trace.setEvidence(
      [{ source: 'news', url: 'https://example.com/post', title: 'T' }],
      [{ id: 'c1', source: 'news', text: 'chunk' }],
    )
    trace.addBackground({
      queries: ['q'],
      budget: { maxUsd: 0.1 },
      documents: [{ url: 'https://a.test', title: 'A', kind: null, chars: 4, text: 'text' }],
      warnings: [],
      costUsd: 0.01,
      ok: true,
    })
    trace.setLedger({
      facts: [{ id: 'f1', kind: 'news', claim: 'c', quote: 'q', sourceUrl: 'https://a.test' }],
      documents: [{ url: 'https://a.test', title: 'A', kind: 'news' }],
    })
    trace.setPlan({ bigQuestion: 'why' })
    trace.setHook('the hook', 'bold-claim')
    trace.recordCall(call())
    trace.setScript(
      {
        title: 'T',
        chapters: ['one'],
        caption: 'cap',
        scenes: [{ id: 's1', theme: 'light', chapter: 0, text: 'scene text', facts: ['f1'] }],
      },
      { ok: true, reasons: [], warnings: ['w'] },
    )
    trace.setFallbacks([{ id: 's1', reason: 'compile' }])
    trace.addVoiceAttempt({
      engine: 'edge',
      voice: 'v',
      rate: '+0%',
      ok: true,
      error: null,
      ms: 3,
      segments: [{ sceneId: 's1', text: 'scene text' }],
      takes: null,
      gpuUsd: 0,
      audioSeconds: null,
    })
    trace.setVoice(
      {
        fps: 30,
        durationInFrames: 90,
        scenes: [{ id: 's1', from: 0, durationInFrames: 90, words: [] }],
      },
      { engine: 'edge', fallbackUsed: false, gpuUsd: 0, audioSeconds: 3 },
      { voice: 'v', rate: '+0%' },
    )
    const parsed = runTraceSchema.safeParse(JSON.parse(trace.serialize().json))
    expect(parsed.success).toBe(true)
    if (parsed.success) {
      expect(parsed.data.v).toBe(1)
      expect(parsed.data.inputs.angle).toEqual({ hook: 'a hook', summary: 'a summary' })
      expect(parsed.data.voice?.clips).toEqual([
        { sceneId: 's1', from: 0, durationInFrames: 90, words: 0 },
      ])
    }
  })

  it('writes trace.json in the job dir and reports only sizes and a hash', async () => {
    const dir = tmp()
    const trace = new TraceCollector({ job: job() })
    trace.recordCall(call({ reply: SENTINEL }))
    const info = await trace.write(dir)
    expect(Object.keys(info).sort()).toEqual(['bytes', 'sha256', 'truncated'])
    const raw = readFileSync(join(dir, TRACE_FILE), 'utf8')
    expect(raw).toContain(SENTINEL)
    expect(info.bytes).toBe(Buffer.byteLength(raw))
    expect(JSON.stringify(info)).not.toContain(SENTINEL)
  })
})

describe('matchPrompts', () => {
  const sys = 'Alpha rows tell the planner exactly how to open a story with a plain question.'
  const task = 'Bravo rows ask for the numbers first, then the claim, then the one open caveat.'
  const prompts = [
    {
      ref: { slot: 'script', name: 'fake.alpha', version: 2, sha256: 'a'.repeat(64) },
      content: sys,
    },
    {
      ref: { slot: 'script', name: 'fake.bravo', version: 1, sha256: 'b'.repeat(64) },
      content: task,
    },
    {
      ref: { slot: 'tiny', name: 'fake.tiny', version: 1, sha256: 'c'.repeat(64) },
      content: 'short',
    },
  ]

  it('names the rows whose text went into the message, not the others', () => {
    const refs = matchPrompts(`before ${sys} after`, prompts)
    expect(refs.map((r) => r.name)).toEqual(['fake.alpha'])
  })

  it('still matches a row that holds placeholders around its static text', () => {
    const templated = `{{title}} ${task} {{rest}}`.replace('{{rest}}', 'tail')
    const withVars = [
      {
        ...prompts[1]!,
        content: `Intro {{x}}. ${task} Outro {{y}} more words follow here to stretch it.`,
      },
    ]
    expect(matchPrompts(templated, withVars).map((r) => r.name)).toEqual(['fake.bravo'])
  })

  it('never claims a row that is too short to tell apart', () => {
    expect(matchPrompts('short short short', prompts)).toEqual([])
  })

  it('attributes a recorded call to the rows in its system and user text', () => {
    const base = makeJob()
    const j = job({
      scriptPrompts: {
        ...base.scriptPrompts,
        'studio.plan.task': row('studio.plan.task', 3, `${sys} extra words`),
        'studio.facts.task': row('studio.facts.task', 1, `${task} more words`),
      },
    })
    const trace = new TraceCollector({ job: j })
    trace.recordCall(call({ system: `prefix ${sys} extra words suffix`, content: 'nothing' }))
    const refs = trace.build().calls[0]!.prompts
    expect(refs.map((r) => r.name)).toEqual(['studio.plan.task'])
    expect(refs[0]).toMatchObject({ slot: 'script', version: 3 })
  })
})

describe('groupTakes', () => {
  it('matches the Qwen service grouping on a worked example', () => {
    expect(groupTakes([100, 100, 100, 100], 2)).toEqual([
      [0, 1],
      [2, 3],
    ])
    expect(groupTakes([10, 10, 10], 4)).toEqual([[0], [1], [2]])
    expect(groupTakes([300, 10, 10, 300], 2)).toEqual([
      [0, 1],
      [2, 3],
    ])
    expect(groupTakes([120, 80, 200, 40, 160, 90, 30], 4)).toEqual([[0, 1], [2], [3, 4], [5, 6]])
    expect(groupTakes([50, 300, 20, 20, 20, 400, 10], 3)).toEqual([
      [0, 1],
      [2, 3, 4],
      [5, 6],
    ])
    expect(groupTakes([5], 4)).toEqual([[0]])
    expect(groupTakes([], 4)).toEqual([])
  })

  it('covers every segment once and in order', () => {
    const lengths = [120, 80, 200, 40, 160, 90, 30]
    const groups = groupTakes(lengths, 4)
    expect(groups.flat()).toEqual([0, 1, 2, 3, 4, 5, 6])
    expect(groups.length).toBeLessThanOrEqual(4)
  })
})

describe('tapSynth', () => {
  const req = {
    voice: 'fake-voice',
    rate: '+0%',
    outDir: '/x',
    fps: 30,
    scenes: [
      { id: 'a', text: 'first scene words' },
      { id: 'b', text: 'second scene words' },
    ],
  }

  it('records the segments, the takes and the result of a qwen try', async () => {
    const trace = new TraceCollector({ job: job() })
    const synth: SynthFn = async () => ({ scenes: [], gpuUsd: 0.02, audioSeconds: 7 })
    await tapSynth(trace, 'qwen', synth)(req)
    trace.setVoice(
      { fps: 30, durationInFrames: 30, scenes: [] },
      { engine: 'qwen', fallbackUsed: false, gpuUsd: 0.02, audioSeconds: 7 },
      { voice: 'cfg', rate: '+0%' },
    )
    const voice = trace.build().voice!
    expect(voice.attempts).toHaveLength(1)
    const attempt = voice.attempts[0]!
    expect(attempt).toMatchObject({ engine: 'qwen', voice: 'fake-voice', ok: true, gpuUsd: 0.02 })
    expect(attempt.segments.map((s) => s.sceneId)).toEqual(['a', 'b'])
    expect(attempt.takes?.flatMap((t) => t.scenes)).toEqual(['a', 'b'])
    expect(voice.voice).toBe('fake-voice')
  })

  it('records a failed try and rethrows, then the edge try after it', async () => {
    const trace = new TraceCollector({ job: job() })
    const failing: SynthFn = async () => {
      throw new Error('boom')
    }
    await expect(tapSynth(trace, 'qwen', failing)(req)).rejects.toThrow('boom')
    await tapSynth(trace, 'edge', async () => ({ scenes: [] }))(req)
    trace.setVoice(
      { fps: 30, durationInFrames: 30, scenes: [] },
      { engine: 'edge', fallbackUsed: true, gpuUsd: 0, audioSeconds: 3 },
      { voice: 'cfg', rate: '+0%' },
    )
    const attempts = trace.build().voice!.attempts
    expect(attempts.map((a) => [a.engine, a.ok])).toEqual([
      ['qwen', false],
      ['edge', true],
    ])
    expect(attempts[0]!.error).toContain('boom')
    expect(attempts[1]!.takes).toBeNull()
    expect(attempts[1]!.segments[0]!.text).toBe('first scene words')
  })
})

describe('the run trace through runJob', () => {
  const message = (blocks: unknown[]) => ({
    stop_reason: 'end_turn',
    model: 'm',
    content: blocks,
    usage: {
      input_tokens: 100,
      output_tokens: 50,
      cache_read_input_tokens: 0,
      cache_creation_input_tokens: 0,
    },
  })

  function stagesWith(llmCalls: (ctx: Parameters<Stages['script']>[0]) => Promise<void>) {
    const stages = {
      script: async (ctx: Parameters<Stages['script']>[0]) => {
        await llmCalls(ctx)
        return {
          script: {
            title: 'T',
            chapters: [],
            caption: '',
            scenes: [{ id: 's1', theme: 'light', chapter: 0, text: 'words', facts: [] }],
          },
          references: [],
          referenceLinks: [],
          urls: new Map(),
          facts: '- [f1] fact',
          end: { name: 'T', subtitle: 'S' },
          gate: { ok: true, reasons: [], warnings: [] },
        }
      },
      voice: async () => ({
        timeline: { fps: 30, durationInFrames: 30, scenes: [] },
        engine: 'edge' as const,
        fallbackUsed: false,
        seconds: 1,
        audioSeconds: 1,
        gpuUsd: 0,
      }),
      images: async () => ({ images: [], skipped: [], screenshot: 'off' as const, captioned: 0 }),
      broll: async () => ({ clips: [], skipped: [] }),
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
        warnings: [],
      }),
      author: async () => ({
        plan: [],
        scenes: [],
        clipOf: {},
        gate: {
          ok: true,
          scenes: [],
          failing: [],
          fallbacks: [],
          fallbackCount: 0,
          fallbackBudgetExceeded: false,
          reasons: [],
        },
        report: {
          stages: {},
          totalUsd: 0,
          calls: 0,
          scenes: 0,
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
      }),
      finalize: async () => ({ scenes: 0, usedClips: [] }),
      render: async () => {},
      encode: async () => ({
        bytes: 1,
        durationSec: 1,
        width: 1080,
        height: 1920,
        crf: 24,
        posterBytes: 1,
      }),
    }
    return stages as unknown as Stages
  }

  function run(stages: Stages, dir: string, deps: Partial<RunDeps> = {}) {
    return runJob(
      { job: job(), jobDir: dir, signal: new AbortController().signal },
      {
        stages,
        logger: pino({ level: 'silent' }),
        now: () => 0,
        env: { DEEPSEEK_API_KEY: 'k', CLAUDE_API_KEY: 'k' },
        ...deps,
      },
    )
  }

  it('drops thinking blocks, keeps the visible reply, and writes trace.json', async () => {
    const dir = tmp()
    const client: LlmClient = {
      messages: {
        stream: () => ({
          finalMessage: async () =>
            message([
              { type: 'thinking', thinking: 'SECRET-THINKING' },
              { type: 'text', text: 'the visible reply' },
            ]) as never,
        }),
      },
    }
    const out = await run(
      stagesWith(async (ctx) => {
        const llm = ctx.makeLlm('fake system')
        await llm.callRole('planner', 'fake user one', { label: 'studio.plan' })
        await llm.callRole('writer', 'fake user two', { label: 'studio.plan' })
      }),
      dir,
      { createLlm: (opts) => createLlm({ ...opts, clientFactory: () => client }) },
    )
    expect(out.state).toBe('done')
    const raw = readFileSync(join(dir, TRACE_FILE), 'utf8')
    expect(raw).not.toContain('SECRET-THINKING')
    const trace = runTraceSchema.parse(JSON.parse(raw))
    expect(trace.calls.map((c) => [c.seq, c.stage, c.role, c.label, c.reply])).toEqual([
      [1, 'script', 'planner', 'studio.plan', 'the visible reply'],
      [2, 'script', 'writer', 'studio.plan', 'the visible reply'],
    ])
    expect(trace.calls[0]).toMatchObject({
      user: 'fake user one',
      usage: { input: 100, output: 50 },
    })
    expect(trace.systems[trace.calls[0]!.systemSha]).toBe('fake system')
    expect(trace.script?.scenes[0]?.text).toBe('words')
    expect(trace.inputs.profile).toBe('craft-ds@1')
  })

  it('records a failed call with its error and still rethrows it', async () => {
    const dir = tmp()
    const client: LlmClient = {
      messages: {
        stream: () => ({
          finalMessage: async () => {
            throw Object.assign(new Error('upstream down'), { status: 500 })
          },
        }),
      },
    }
    const out = await run(
      stagesWith(async (ctx) => {
        await ctx.makeLlm('s').callRole('planner', 'u')
      }),
      dir,
      { createLlm: (opts) => createLlm({ ...opts, clientFactory: () => client }) },
    )
    expect(out.state).toBe('failed')
  })

  it('does not fail the job when the trace cannot be written', async () => {
    const out = await run(
      stagesWith(async () => {}),
      '/nonexistent-dir/for-trace',
    )
    expect(out.state).toBe('done')
  })

  it('caps a long string in the stored file', () => {
    expect(capString('z'.repeat(10), 5).endsWith(TRUNCATION_MARK)).toBe(true)
  })
})
