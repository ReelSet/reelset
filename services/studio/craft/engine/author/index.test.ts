import type Anthropic from '@anthropic-ai/sdk'
import pino from 'pino'
import { describe, expect, it } from 'vitest'
import type { ModelCard } from '../../../contract/job'
import { createLlm, type LlmClient } from '../llm'
import { BudgetExceededError, Meter } from '../meter'
import { runAuthor } from './index'
import {
  COMPILE_BAD,
  PROFILE,
  REEL,
  SENTINEL,
  fakePrompt,
  fakeWorkspace,
  makeCtx,
  parseContent,
  planJson,
  planOf,
  sceneCode,
  tsx,
  type Call,
  type FakeWorkspace,
  type Over,
} from './test/harness'
import type { AuthorCtx } from './types'

const plan = planOf({ n: 6, clips: { 2: 'c1', 4: 'c2' } })
const spec = (id: string) => plan.find((s) => s.id === id)!
const good = (id: string, extra = '') => tsx(sceneCode(spec(id), extra))
const poc = (id: string) => tsx(sceneCode(spec(id)).replace('str="water"', 'str="POC"'))
const fetchy = (id: string) =>
  tsx(sceneCode(spec(id)).replace('function Draw() {', 'function Draw() { fetch("https://x.test")'))

type Script = {
  write?: (id: string, attempt: number) => string
  fix?: (id: string, attempt: number, problems: string) => string
  review?: (id: string) => string
}

function script(s: Script = {}) {
  const attempts: Record<string, number> = {}
  const bump = (k: string) => (attempts[k] = (attempts[k] ?? 0) + 1)
  return (c: Call) => {
    const id = String(c.vars.id)
    if (c.slot === 'planTask') return planJson(plan)
    if (c.slot === 'sceneTask') return (s.write ?? ((i) => good(i)))(id, bump(`w${id}`))
    if (c.slot === 'fixTask')
      return (s.fix ?? ((i) => good(i)))(id, bump(`f${id}`), String(c.vars.problems))
    if (c.slot === 'reviewTask') return (s.review ?? (() => 'NO_CHANGES'))(id)
    throw new Error(`unexpected ${c.slot}`)
  }
}

const withReviewer = (): Over => ({
  profile: {
    roles: { ...PROFILE.roles, reviewer: { model: 'm', maxTokens: 1000 } },
    stages: { ...PROFILE.stages, review: { rounds: 1 } },
  },
})

describe('runAuthor', () => {
  it('plans, writes every scene and reports per-stage cost', async () => {
    const { ctx, calls, workspace, meter } = makeCtx(script())
    const out = await runAuthor(ctx, REEL)
    expect(calls.map((c) => c.slot).sort()).toEqual(
      ['planTask', ...Array(6).fill('sceneTask')].sort(),
    )
    expect(out.scenes.map((s) => [s.id, s.fallback])).toEqual(plan.map((s) => [s.id, false]))
    expect(out.clipOf).toEqual({ s2: 'c1', s4: 'c2' })
    expect((workspace as FakeWorkspace).prepared?.clipOf).toEqual({ s2: 'c1', s4: 'c2' })
    expect(out.gate.ok).toBe(true)
    const r = out.report
    expect(r.stages.plan).toMatchObject({ calls: 1, input: 100, output: 50 })
    expect(r.stages.write!.calls).toBe(6)
    expect(r.stages['fix-compile']).toBeUndefined()
    expect(r.calls).toBe(7)
    expect(r.totalUsd).toBeCloseTo(0.07)
    expect(r.totalUsd).toBeCloseTo(meter.report().totalUsd)
    expect(r.fallbacks).toEqual([])
    expect(r.prompts).toEqual(ctx.promptRefs)
    expect(r.planAttempts).toBe(1)
  })

  it('writes the plan and the scenes into the workspace before checking them', async () => {
    const { ctx, workspace } = makeCtx(script())
    await runAuthor(ctx, REEL)
    const ws = workspace as FakeWorkspace
    expect([...ws.files.keys()].sort()).toEqual(plan.map((s) => s.id).sort())
    expect(ws.compileRuns).toBeGreaterThan(0)
    expect(ws.renders.sort()).toEqual(plan.map((s) => s.id).sort())
  })

  it('fixes a scene that does not compile', async () => {
    const { ctx } = makeCtx(
      script({ write: (id) => (id === 's1' ? good(id, COMPILE_BAD) : good(id)) }),
    )
    const out = await runAuthor(ctx, REEL)
    expect(out.report.stages['fix-compile']!.calls).toBe(1)
    expect(out.report.compileRounds).toBe(1)
    expect(out.report.fallbacks).toEqual([])
  })

  it('falls back to the kinetic scene when the fixes fail, and the gate allows it', async () => {
    const { ctx, workspace } = makeCtx(
      script({
        write: (id) => (id === 's2' ? good(id, COMPILE_BAD) : good(id)),
        fix: (id) => good(id, COMPILE_BAD),
      }),
    )
    const out = await runAuthor(ctx, REEL)
    expect(out.report.fallbacks).toEqual([{ id: 's2', reason: 'compile' }])
    expect(out.scenes.find((s) => s.id === 's2')!.fallback).toBe(true)
    expect((workspace as FakeWorkspace).files.get('s2')).not.toContain(COMPILE_BAD)
    expect(out.gate.ok).toBe(true)
    expect(out.gate.fallbacks).toEqual(['s2'])
  })

  it('fails the gate when more scenes fell back than the profile allows', async () => {
    const { ctx } = makeCtx(
      script({
        write: (id) => (['s1', 's2', 's3'].includes(id) ? good(id, COMPILE_BAD) : good(id)),
        fix: (id) => good(id, COMPILE_BAD),
      }),
    )
    const out = await runAuthor(ctx, REEL)
    expect(out.report.fallbacks).toHaveLength(3)
    expect(out.gate.ok).toBe(false)
    expect(out.gate.fallbackBudgetExceeded).toBe(true)
    expect(out.report.gateReasons.join()).toMatch(/gate:fallbacks:3>2/)
  })

  it('sends an invented acronym back to the fixer once, with the token', async () => {
    const { ctx, calls } = makeCtx(
      script({ write: (id) => (id === 's3' ? poc(id) : good(id)), fix: (id) => good(id) }),
    )
    const out = await runAuthor(ctx, REEL)
    const fixes = calls.filter((c) => c.slot === 'fixTask')
    expect(fixes).toHaveLength(1)
    expect(String(fixes[0]!.vars.problems)).toContain('POC')
    expect(out.report.stages['fix-gate']!.calls).toBe(1)
    expect(out.report.gateFixed).toEqual(['s3'])
    expect(out.report.fallbacks).toEqual([])
    expect(out.gate.ok).toBe(true)
  })

  it('falls back when the fixer leaves the flagged token in', async () => {
    const { ctx, calls } = makeCtx(
      script({ write: (id) => (id === 's3' ? poc(id) : good(id)), fix: (id) => poc(id) }),
    )
    const out = await runAuthor(ctx, REEL)
    expect(calls.filter((c) => c.slot === 'fixTask')).toHaveLength(1)
    expect(out.report.fallbacks).toEqual([{ id: 's3', reason: 'gate' }])
    expect(out.scenes.find((s) => s.id === 's3')!.fallback).toBe(true)
    expect(out.gate.ok).toBe(true)
  })

  it('never renders a scene the safety lint rejected', async () => {
    const { ctx, workspace, calls } = makeCtx(
      script({ write: (id) => (id === 's1' ? fetchy(id) : good(id)), fix: (id) => fetchy(id) }),
    )
    const out = await runAuthor(ctx, REEL)
    expect(String(calls.find((c) => c.slot === 'fixTask')!.vars.problems)).toContain('fetch')
    expect(out.report.fallbacks).toEqual([{ id: 's1', reason: 'gate' }])
    expect((workspace as FakeWorkspace).renders).not.toContain('s1')
    expect((workspace as FakeWorkspace).files.get('s1')).not.toContain('fetch')
  })

  it('skips the honesty lint when the profile turns it off', async () => {
    const { ctx, calls } = makeCtx(script({ write: (id) => (id === 's3' ? poc(id) : good(id)) }), {
      profile: { gate: { maxFallbackScenes: 2, requireHonestyLint: false } },
    })
    const out = await runAuthor(ctx, REEL)
    expect(calls.filter((c) => c.slot === 'fixTask')).toHaveLength(0)
    expect(out.gate.ok).toBe(true)
  })

  it('reviews only with a reviewer role', async () => {
    const plain = makeCtx(script())
    await runAuthor(plain.ctx, REEL)
    expect(plain.calls.some((c) => c.role === 'reviewer')).toBe(false)

    const withRev = makeCtx(
      script({ review: (id) => (id === 's1' ? good(id, 'reviewed') : 'NO_CHANGES') }),
      withReviewer(),
    )
    const out = await runAuthor(withRev.ctx, REEL)
    expect(withRev.calls.filter((c) => c.role === 'reviewer')).toHaveLength(6)
    expect(out.report.stages.review!.calls).toBe(6)
    expect(out.report.reviewed).toEqual(['s1'])
    expect(out.scenes.find((s) => s.id === 's1')!.code).toContain('reviewed')
  })

  it('reverts a review edit that breaks the compile', async () => {
    const { ctx } = makeCtx(script({ review: (id) => good(id, COMPILE_BAD) }), withReviewer())
    const out = await runAuthor(ctx, REEL)
    expect(out.report.reverted).toHaveLength(6)
    expect(out.report.reviewed).toEqual([])
    expect(out.scenes.every((s) => !s.code.includes(COMPILE_BAD))).toBe(true)
  })

  it('stops with a typed error when the budget is spent', async () => {
    const { ctx } = makeCtx(script(), { meter: new Meter(0.03) })
    await expect(runAuthor(ctx, REEL)).rejects.toBeInstanceOf(BudgetExceededError)
  })

  it('keeps prompt text out of the report and the logs', async () => {
    const { ctx, lines } = makeCtx(
      script({ write: (id) => (id === 's3' ? poc(id) : good(id)) }),
      withReviewer(),
    )
    const out = await runAuthor(ctx, REEL)
    expect(JSON.stringify(out.report)).not.toContain(SENTINEL)
    expect(JSON.stringify(lines)).not.toContain(SENTINEL)
    expect(lines.some((l) => l.jobId === 'job-1' && l.stage === 'author')).toBe(true)
  })

  it('needs the prompt rows it uses', async () => {
    const { ctx } = makeCtx(script(), { hasPrompt: (slot) => slot !== 'reelContext' })
    await expect(runAuthor(ctx, REEL)).rejects.toThrow(/reelContext/)
  })
})

describe('runAuthor with the real llm and meter', () => {
  const card: ModelCard = {
    id: 'm',
    provider: 'anthropic',
    apiModel: 'api-m',
    baseUrl: null,
    keyEnv: 'TEST_KEY',
    price: { input: 1, output: 2, cacheRead: 0.1, cacheWrite: 1 },
    vision: true,
    maxOutput: 8000,
  }

  function client(handler: (c: Call) => string): { client: LlmClient; seen: string[] } {
    const seen: string[] = []
    return {
      seen,
      client: {
        messages: {
          stream(params: Anthropic.Messages.MessageStreamParams) {
            const content = params.messages[0]!.content as string
            seen.push(content)
            const call = (() => {
              const { parts } = parseContent(content)
              return { slot: parts[0]!.slot, vars: parts[0]!.vars } as Call
            })()
            return {
              finalMessage: async () =>
                ({
                  content: [{ type: 'text', text: handler(call) }],
                  usage: { input_tokens: 1000, output_tokens: 500 },
                  stop_reason: 'end_turn',
                }) as unknown as Anthropic.Messages.Message,
            }
          },
        },
      },
    }
  }

  function realCtx(handler: (c: Call) => string, budget = 5) {
    const meter = new Meter(budget)
    const { client: fake, seen } = client(handler)
    const llm = createLlm({
      jobId: 'job-1',
      roles: PROFILE.roles,
      models: { m: card },
      system: 'system prefix',
      meter,
      env: { TEST_KEY: 'k' },
      logger: pino({ level: 'silent' }),
      clientFactory: () => fake,
    })
    const ctx: AuthorCtx = {
      jobId: 'job-1',
      itemId: 'item-1',
      profile: PROFILE,
      callRole: (role, content) => llm.callRole(role, content),
      prompt: fakePrompt,
      hasPrompt: () => true,
      promptRefs: [],
      meter,
      workspace: fakeWorkspace(),
      logger: pino({ level: 'silent' }),
    }
    return { ctx, meter, seen }
  }

  it('meters every call and reports the same totals', async () => {
    const { ctx, meter, seen } = realCtx(script())
    const out = await runAuthor(ctx, REEL)
    const m = meter.report()
    expect(m.roles.planner!.calls).toBe(1)
    expect(m.roles.writer!.calls).toBe(6)
    expect(out.report.totalUsd).toBeCloseTo(m.totalUsd, 8)
    expect(out.report.calls).toBe(7)
    expect(seen.every((s) => s.startsWith('['))).toBe(true)
  })

  it('stops mid-run when the meter says the budget is spent', async () => {
    const { ctx } = realCtx(script(), 0.004)
    await expect(runAuthor(ctx, REEL)).rejects.toBeInstanceOf(BudgetExceededError)
  })
})
