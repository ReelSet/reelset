import { describe, expect, it } from 'vitest'
import { VisionUnsupportedError } from '../llm'
import { reviewScenes } from './review'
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
  type Over,
  type Handler,
} from './test/harness'
import type { AuthorCtx } from './types'

const plan = planOf({ n: 6 })
const code = (id: string, extra = '') =>
  sceneCode(
    plan.find((s) => s.id === id)!,
    extra,
  )
const withReviewer = (rounds = 1): Over => ({
  profile: {
    roles: { ...PROFILE.roles, reviewer: { model: 'm', maxTokens: 1000 } },
    stages: { ...PROFILE.stages, review: { rounds } },
  },
})

async function seed(ctx: AuthorCtx): Promise<AuthorState> {
  const st = createState(plan, REEL)
  for (const s of plan) await putScene(ctx, st, s.id, code(s.id))
  return st
}

const edit =
  (extra: string): Handler =>
  (c) =>
    `Fixed.\n${tsx(code(String(c.vars.id), extra))}`

describe('reviewScenes', () => {
  it('does nothing without a reviewer role', async () => {
    const { ctx, calls } = makeCtx(() => 'NO_CHANGES', {
      profile: { stages: { ...PROFILE.stages, review: { rounds: 2 } } },
    })
    const out = await reviewScenes(ctx, await seed(ctx))
    expect(calls).toHaveLength(0)
    expect(out).toEqual({ changed: [], reverted: [] })
  })

  it('does nothing with zero rounds', async () => {
    const { ctx, calls } = makeCtx(() => 'NO_CHANGES', withReviewer(0))
    await reviewScenes(ctx, await seed(ctx))
    expect(calls).toHaveLength(0)
  })

  it('shows each live scene sheet to the reviewer', async () => {
    const { ctx, calls } = makeCtx(() => 'NO_CHANGES', withReviewer())
    const st = await seed(ctx)
    st.fallbacks.set('s3', 'compile')
    const out = await reviewScenes(ctx, st)
    expect(calls).toHaveLength(5)
    expect(calls.every((c) => c.role === 'reviewer' && c.slot === 'reviewTask' && c.hasImage)).toBe(
      true,
    )
    expect(calls.map((c) => c.vars.id)).not.toContain('s3')
    const v = calls.find((c) => c.vars.id === 's1')!.vars
    expect(v).toMatchObject({ id: 's1', t0: '5.00', t1: '10.00' })
    expect(String(v.times).split(', ')).toHaveLength(10)
    expect(String(v.code)).toContain('export const s1')
    expect(out.changed).toEqual([])
  })

  it('keeps an edit that compiles, renders and passes the gate', async () => {
    const { ctx, workspace } = makeCtx(edit('reviewed'), withReviewer())
    const st = await seed(ctx)
    const out = await reviewScenes(ctx, st)
    expect(out.changed).toHaveLength(6)
    expect(out.reverted).toEqual([])
    expect(st.codes.get('s1')).toContain('reviewed')
    expect((workspace as FakeWorkspace).files.get('s1')).toContain('reviewed')
  })

  it('reverts an edit that breaks the compile', async () => {
    const { ctx, workspace } = makeCtx(edit(COMPILE_BAD), withReviewer())
    const st = await seed(ctx)
    const out = await reviewScenes(ctx, st)
    expect(out.reverted).toHaveLength(6)
    expect(out.changed).toEqual([])
    expect(st.codes.get('s1')).toBe(code('s1'))
    expect((workspace as FakeWorkspace).files.get('s1')).toBe(code('s1'))
  })

  it('reverts an edit that breaks the render', async () => {
    const { ctx } = makeCtx(edit(RUNTIME_BAD), withReviewer())
    const st = await seed(ctx)
    const out = await reviewScenes(ctx, st)
    expect(out.reverted).toHaveLength(6)
    expect(st.codes.get('s2')).toBe(code('s2'))
  })

  it('reverts an edit that the gate flags', async () => {
    const bad = (id: string) =>
      code(id).replace('function Draw() {', 'function Draw() { fetch("https://x.test")')
    const { ctx } = makeCtx((c) => tsx(bad(String(c.vars.id))), withReviewer())
    const st = await seed(ctx)
    const out = await reviewScenes(ctx, st)
    expect(out.reverted).toHaveLength(6)
    expect(st.codes.get('s1')).toBe(code('s1'))
  })

  it('ignores a reply that is not a scene of the plan', async () => {
    const { ctx } = makeCtx(() => 'Looks odd, but I have no code.', withReviewer())
    const st = await seed(ctx)
    const out = await reviewScenes(ctx, st)
    expect(out).toEqual({ changed: [], reverted: [] })
  })

  it('skips a scene when the reviewer cannot see images', async () => {
    const { ctx, calls } = makeCtx(
      () => new VisionUnsupportedError('reviewer', 'm'),
      withReviewer(),
    )
    const out = await reviewScenes(ctx, await seed(ctx))
    expect(calls.length).toBeGreaterThan(0)
    expect(out.changed).toEqual([])
  })

  it('runs as many rounds as the profile says', async () => {
    const { ctx, calls } = makeCtx(() => 'NO_CHANGES', withReviewer(2))
    await reviewScenes(ctx, await seed(ctx))
    expect(calls).toHaveLength(12)
  })
})
