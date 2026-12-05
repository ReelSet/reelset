import { describe, expect, it } from 'vitest'
import { LlmCallError } from '../llm'
import { fixCompile, fixFlagged, fixRuntime } from './fix'
import { createState, putScene, type AuthorState } from './state'
import {
  COMPILE_BAD,
  PROFILE,
  REEL,
  RUNTIME_BAD,
  makeCtx,
  planOf,
  sceneCode,
  tsx,
  type FakeWorkspace,
} from './test/harness'
import type { AuthorCtx } from './types'

const plan = planOf({ n: 6 })
const byId = (id: string) => plan.find((s) => s.id === id)!
const code = (id: string, extra = '') => sceneCode(byId(id), extra)

async function seed(ctx: AuthorCtx, bad: Record<string, string> = {}): Promise<AuthorState> {
  const st = createState(plan, REEL)
  for (const s of plan) await putScene(ctx, st, s.id, bad[s.id] ?? code(s.id))
  return st
}

describe('fixCompile', () => {
  it('sends only the failing scene to the fixer, with the compiler lines', async () => {
    const { ctx, calls, workspace } = makeCtx((c) => tsx(code(String(c.vars.id))))
    const st = await seed(ctx, { s1: code('s1', COMPILE_BAD) })
    const out = await fixCompile(ctx, st)
    expect(calls).toHaveLength(1)
    expect(calls[0]!.role).toBe('fixer')
    expect(calls[0]!.slot).toBe('fixTask')
    expect(calls[0]!.vars.id).toBe('s1')
    expect(String(calls[0]!.vars.code)).toContain(COMPILE_BAD)
    expect(String(calls[0]!.vars.problems)).toMatch(/TS2304/)
    expect(st.fallbacks.size).toBe(0)
    expect(st.codes.get('s1')).not.toContain(COMPILE_BAD)
    expect((workspace as FakeWorkspace).files.get('s1')).not.toContain(COMPILE_BAD)
    expect(out.rounds).toBe(1)
  })

  it('stops at the profile fix rounds, then falls back', async () => {
    const { ctx, calls, workspace } = makeCtx((c) => tsx(code(String(c.vars.id), COMPILE_BAD)))
    const st = await seed(ctx, { s1: code('s1', COMPILE_BAD) })
    await fixCompile(ctx, st)
    expect(calls).toHaveLength(PROFILE.stages.fixRounds)
    expect(st.fallbacks.get('s1')).toBe('compile')
    expect((workspace as FakeWorkspace).files.get('s1')).not.toContain(COMPILE_BAD)
    expect((workspace as FakeWorkspace).compileRuns).toBe(PROFILE.stages.fixRounds + 1)
  })

  it('goes straight to the fallback with no fix rounds', async () => {
    const { ctx, calls } = makeCtx(() => '', {
      profile: { stages: { ...PROFILE.stages, fixRounds: 0 } },
    })
    const st = await seed(ctx, { s2: code('s2', COMPILE_BAD) })
    await fixCompile(ctx, st)
    expect(calls).toHaveLength(0)
    expect(st.fallbacks.get('s2')).toBe('compile')
  })

  it('keeps the current file when the reply has no scene, and counts the round', async () => {
    const { ctx, calls } = makeCtx(() => 'I could not fix it')
    const st = await seed(ctx, { s1: code('s1', COMPILE_BAD) })
    await fixCompile(ctx, st)
    expect(calls).toHaveLength(2)
    expect(st.fallbacks.get('s1')).toBe('compile')
  })

  it('does not stop on a failed call', async () => {
    let n = 0
    const { ctx } = makeCtx((c) =>
      ++n === 1 ? new LlmCallError('busy', 529) : tsx(code(String(c.vars.id))),
    )
    const st = await seed(ctx, { s1: code('s1', COMPILE_BAD) })
    await fixCompile(ctx, st)
    expect(st.fallbacks.size).toBe(0)
  })

  it('ignores scenes that already fell back', async () => {
    const { ctx, calls } = makeCtx(() => tsx(code('s1')))
    const st = await seed(ctx, { s1: code('s1', COMPILE_BAD) })
    st.fallbacks.set('s1', 'write')
    await fixCompile(ctx, st)
    expect(calls).toHaveLength(0)
  })

  it('caps the compiler lines it sends', async () => {
    const { ctx, calls, workspace } = makeCtx((c) => tsx(code(String(c.vars.id))))
    const many = Array.from({ length: 30 }, (_, i) => `s1.tsx(${i},1): error TS1: e${i}`)
    ;(workspace as FakeWorkspace).compile = async () =>
      new Map(calls.length === 0 ? [['s1', many]] : [])
    const st = await seed(ctx)
    await fixCompile(ctx, st)
    expect(String(calls[0]!.vars.problems).split('\n')).toHaveLength(12)
  })
})

describe('fixRuntime', () => {
  it('fixes a scene that throws while rendering', async () => {
    const { ctx, calls, workspace } = makeCtx((c) => tsx(code(String(c.vars.id))))
    const st = await seed(ctx, { s2: code('s2', RUNTIME_BAD) })
    const out = await fixRuntime(ctx, st)
    expect(calls).toHaveLength(1)
    expect(calls[0]!.role).toBe('fixer')
    expect(String(calls[0]!.vars.problems)).toMatch(/while rendering.*TypeError: boom/s)
    expect(st.fallbacks.size).toBe(0)
    expect(out.rounds).toBe(1)
    expect((workspace as FakeWorkspace).renders.filter((id) => id === 's2')).toHaveLength(2)
  })

  it('falls back after the profile fix rounds', async () => {
    const { ctx, calls } = makeCtx((c) => tsx(code(String(c.vars.id), RUNTIME_BAD)))
    const st = await seed(ctx, { s2: code('s2', RUNTIME_BAD) })
    await fixRuntime(ctx, st)
    expect(calls).toHaveLength(PROFILE.stages.fixRounds)
    expect(st.fallbacks.get('s2')).toBe('runtime')
  })

  it('falls back at once when a runtime fix breaks the compile', async () => {
    const { ctx, calls } = makeCtx((c) => tsx(code(String(c.vars.id), COMPILE_BAD)))
    const st = await seed(ctx, { s2: code('s2', RUNTIME_BAD) })
    await fixRuntime(ctx, st)
    expect(calls).toHaveLength(1)
    expect(st.fallbacks.get('s2')).toBe('compile')
  })

  it('never renders a runtime fix the safety lint rejects, and falls back', async () => {
    const fetchy = (id: string) =>
      tsx(code(id).replace('function Draw() {', 'function Draw() { fetch("https://x.test")'))
    const { ctx, calls, workspace } = makeCtx((c) => fetchy(String(c.vars.id)))
    const st = await seed(ctx, { s2: code('s2', RUNTIME_BAD) })
    await fixRuntime(ctx, st)
    expect(calls).toHaveLength(1)
    expect(st.fallbacks.get('s2')).toBe('gate')
    expect((workspace as FakeWorkspace).files.get('s2')).not.toContain('fetch')
    expect((workspace as FakeWorkspace).renders.filter((id) => id === 's2')).toHaveLength(1)
  })

  it('never renders a runtime fix that invents an all-caps token, and falls back', async () => {
    const invented = (id: string) => tsx(code(id).replace('str="water"', 'str="POC"'))
    const { ctx, workspace } = makeCtx((c) => invented(String(c.vars.id)))
    const st = await seed(ctx, { s2: code('s2', RUNTIME_BAD) })
    await fixRuntime(ctx, st)
    expect(st.fallbacks.get('s2')).toBe('gate')
    expect((workspace as FakeWorkspace).renders.filter((id) => id === 's2')).toHaveLength(1)
  })

  it('does not render scenes that fell back', async () => {
    const { ctx, workspace } = makeCtx(() => '')
    const st = await seed(ctx)
    st.fallbacks.set('s3', 'compile')
    await fixRuntime(ctx, st)
    expect((workspace as FakeWorkspace).renders).not.toContain('s3')
  })
})

describe('fixFlagged', () => {
  it('sends the flagged tokens to the fixer once', async () => {
    const { ctx, calls } = makeCtx((c) => tsx(code(String(c.vars.id))))
    const st = await seed(ctx)
    await fixFlagged(ctx, st, new Map([['s1', ['POC', 'fetch']]]))
    expect(calls).toHaveLength(1)
    expect(calls[0]!.role).toBe('fixer')
    expect(calls[0]!.vars.id).toBe('s1')
    expect(String(calls[0]!.vars.problems)).toContain('POC')
    expect(String(calls[0]!.vars.problems)).toContain('fetch')
  })

  it('falls back when the fixed file no longer compiles', async () => {
    const { ctx } = makeCtx((c) => tsx(code(String(c.vars.id), COMPILE_BAD)))
    const st = await seed(ctx)
    await fixFlagged(ctx, st, new Map([['s1', ['POC']]]))
    expect(st.fallbacks.get('s1')).toBe('gate')
  })

  it('falls back when the reply has no scene', async () => {
    const { ctx } = makeCtx(() => 'no')
    const st = await seed(ctx)
    await fixFlagged(ctx, st, new Map([['s1', ['POC']]]))
    expect(st.fallbacks.get('s1')).toBe('gate')
  })
})
