import { describe, expect, it } from 'vitest'
import { PlanError, planLine, planScenes, repairPlan, validatePlan } from './plan'
import { REEL, makeCtx, planJson, planOf } from './test/harness'

const KEYS = ['c1', 'c2']
const check = (scenes: unknown, endAt = 30) => validatePlan({ scenes }, endAt, KEYS)

describe('validatePlan', () => {
  it('accepts a contiguous plan of 6 to 18 scenes', () => {
    expect(check(planOf({ n: 6 })).errors).toEqual([])
    expect(check(planOf({ n: 18 })).errors).toEqual([])
  })

  it('needs 6 to 18 scenes', () => {
    expect(check(planOf({ n: 5 })).errors.join()).toMatch(/6 to 18 scenes, got 5/)
    expect(check(planOf({ n: 19 })).errors.join()).toMatch(/6 to 18 scenes, got 19/)
  })

  it('sorts scenes by start time', () => {
    const plan = planOf({ n: 6 })
    const out = check([...plan].reverse())
    expect(out.errors).toEqual([])
    expect(out.scenes.map((s) => s.id)).toEqual(plan.map((s) => s.id))
  })

  it('rejects duplicate, reserved and malformed ids', () => {
    const plan = planOf({ n: 6 })
    plan[2]!.id = 'hook'
    plan[3]!.id = 'end'
    plan[4]!.id = 'Bad-Id'
    const errors = check(plan).errors.join('\n')
    expect(errors).toMatch(/duplicate id "hook"/)
    expect(errors).toMatch(/reserved id "end"/)
    expect(errors).toMatch(/malformed id "Bad-Id"/)
  })

  it('rejects unknown clips and a clip used twice', () => {
    const plan = planOf({ n: 6, clips: { 1: 'c1', 2: 'c1', 3: 'c9' } })
    const errors = check(plan).errors.join('\n')
    expect(errors).toMatch(/s2: clip c1 is used twice/)
    expect(errors).toMatch(/s3: unknown clip c9/)
  })

  it('rejects a bad tone and a scene shorter than 1.2 s', () => {
    const plan = planOf({ n: 6 })
    ;(plan[1] as { tone: string }).tone = 'red'
    plan[1]!.t1 = plan[1]!.t0 + 1
    plan[2]!.t0 = plan[1]!.t1
    const errors = check(plan).errors.join('\n')
    expect(errors).toMatch(/s1: tone must be ink, bone or lime/)
    expect(errors).toMatch(/s1: shorter than 1.2 s/)
  })

  it('rejects gaps, overlaps, a late start and an early end', () => {
    const gap = planOf({ n: 6 })
    gap[3]!.t0 += 0.6
    expect(check(gap).errors.join()).toMatch(/gap of 0.60 s before s3/)
    const overlap = planOf({ n: 6 })
    overlap[3]!.t0 -= 0.6
    expect(check(overlap).errors.join()).toMatch(/overlap of 0.60 s before s3/)
    const late = planOf({ n: 6 })
    late[0]!.t0 = 0.5
    expect(check(late).errors.join()).toMatch(/must start at 0/)
    const early = planOf({ n: 6 })
    early[5]!.t1 = 28
    expect(check(early).errors.join()).toMatch(/must end at 30/)
  })

  it('snaps drift under 0.05 s without an error', () => {
    const plan = planOf({ n: 6 })
    plan[2]!.t0 += 0.03
    plan[5]!.t1 = 29.97
    const out = check(plan)
    expect(out.errors).toEqual([])
    expect(out.scenes[2]!.t0).toBe(out.scenes[1]!.t1)
    expect(out.scenes[5]!.t1).toBe(30)
  })

  it('reports missing fields', () => {
    const errors = check([{ id: 'a' }, ...planOf({ n: 5 })]).errors.join('\n')
    expect(errors).toMatch(/scene 0: t0 and t1 must be numbers/)
  })

  it('reports a body without scenes', () => {
    expect(validatePlan({}, 30, KEYS).errors.join()).toMatch(/scenes must be an array/)
  })
})

describe('repairPlan', () => {
  it('fixes what can be fixed without the model', () => {
    const plan = planOf({ n: 6, clips: { 1: 'c1', 2: 'c1', 3: 'c9' } })
    plan[2]!.id = 'hook'
    ;(plan[4] as { tone: string }).tone = 'red'
    plan[3]!.t0 += 0.8
    const fixed = repairPlan(plan, 30, KEYS)
    expect(new Set(fixed.map((s) => s.id)).size).toBe(6)
    expect(fixed[2]!.clip).toBeNull()
    expect(fixed[3]!.clip).toBeNull()
    expect(fixed[4]!.tone).toBe('ink')
    expect(fixed[3]!.t0).toBe(fixed[2]!.t1)
    expect(fixed[0]!.t0).toBe(0)
    expect(fixed[5]!.t1).toBe(30)
    expect(validatePlan({ scenes: fixed }, 30, KEYS).errors).toEqual([])
  })
})

describe('planScenes', () => {
  it('asks the planner once for a good plan', async () => {
    const plan = planOf({ n: 8, clips: { 3: 'c1' } })
    const { ctx, calls } = makeCtx(() => planJson(plan))
    const out = await planScenes(ctx, REEL)
    expect(out.attempts).toBe(1)
    expect(out.scenes).toHaveLength(8)
    expect(calls).toHaveLength(1)
    expect(calls[0]!.role).toBe('planner')
    expect(calls[0]!.slot).toBe('planTask')
    expect(calls[0]!.vars).toEqual({ endAt: 30 })
  })

  it('retries up to twice, handing the errors and the previous plan back', async () => {
    const good = planOf({ n: 7 })
    const bad = planOf({ n: 4 })
    const { ctx, calls } = makeCtx((_c) => (calls.length < 3 ? planJson(bad) : planJson(good)))
    const out = await planScenes(ctx, REEL)
    expect(out.attempts).toBe(3)
    expect(calls).toHaveLength(3)
    const retry = calls[1]!.parts
    expect(retry.map((p) => p.slot)).toEqual(['planTask', 'planFeedbackInvalid'])
    expect(String(retry[1]!.vars.errors)).toMatch(/6 to 18 scenes, got 4/)
    expect(String(retry[1]!.vars.previousPlan)).toContain('"scenes"')
  })

  it('tells the model when the reply was not JSON', async () => {
    const { ctx, calls } = makeCtx(() =>
      calls.length < 2 ? 'sorry, no plan' : planJson(planOf({ n: 6 })),
    )
    const out = await planScenes(ctx, REEL)
    expect(out.attempts).toBe(2)
    expect(calls[1]!.parts.map((p) => p.slot)).toEqual(['planTask', 'planFeedbackNotJson'])
    expect(String(calls[1]!.parts[1]!.vars.parseError).length).toBeGreaterThan(0)
  })

  it('repairs a plan whose only faults are soft after the third try', async () => {
    const plan = planOf({ n: 6, clips: { 1: 'c1', 2: 'c1' } })
    const { ctx, calls } = makeCtx(() => planJson(plan))
    const out = await planScenes(ctx, REEL)
    expect(calls).toHaveLength(3)
    expect(out.scenes[2]!.clip).toBeNull()
  })

  it('throws a PlanError when the scene count is still wrong', async () => {
    const { ctx, calls } = makeCtx(() => planJson(planOf({ n: 4 })))
    const err = await planScenes(ctx, REEL).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(PlanError)
    expect((err as PlanError).errors.join()).toMatch(/6 to 18 scenes/)
    expect(calls).toHaveLength(3)
  })

  it('never puts the model text in the error', async () => {
    const { ctx } = makeCtx(() => 'a long refusal of some kind '.repeat(20))
    const err = (await planScenes(ctx, REEL).catch((e: unknown) => e)) as PlanError
    expect(err).toBeInstanceOf(PlanError)
    expect(err.message).not.toContain('refusal')
  })

  it('formats a plan line for the scene prompts', () => {
    const s = planOf({ n: 6, clips: { 1: 'c1' } })[1]!
    expect(planLine(s)).toMatch(
      /^s1 5\.00-10\.00 bone clip:c1: beat 1 -> treatment 1 -> focal: focal 1 -> cause 1$/,
    )
  })
})
