import { describe, expect, it } from 'vitest'
import { BudgetExceededError, Meter } from '../meter'
import { LlmCallError } from '../llm'
import { planLine } from './plan'
import { PROFILE, REEL, makeCtx, planOf, sceneCode, tsx } from './test/harness'
import { codeOf, writeScenes } from './write'

const plan = planOf({ n: 6, clips: { 2: 'c1' } })
const good = (id: string) => tsx(sceneCode(plan.find((s) => s.id === id)!))

describe('codeOf', () => {
  it('takes the longest code block of a reply', () => {
    expect(
      codeOf('x\n```tsx\nshort\n```\ny\n```ts\nexport const a: CraftScene = {}\n// longer\n```'),
    ).toContain('longer')
  })
  it('accepts a bare file that exports a scene', () => {
    expect(codeOf('export const a: CraftScene = { id: "a" }')).toContain('export const a')
  })
  it('returns null for prose', () => {
    expect(codeOf('I cannot do that')).toBeNull()
  })
})

describe('writeScenes', () => {
  it('makes one writer call per scene with the scene vars', async () => {
    const { ctx, calls } = makeCtx((c) => good(String(c.vars.id)))
    const out = await writeScenes(ctx, plan, REEL)
    expect(calls).toHaveLength(6)
    expect(calls.every((c) => c.role === 'writer' && c.slot === 'sceneTask')).toBe(true)
    expect(out.map((r) => r.code !== null)).toEqual([true, true, true, true, true, true])
    const mid = calls.find((c) => c.vars.id === 's2')!
    expect(mid.vars).toMatchObject({
      id: 's2',
      t0: '10.00',
      t1: '15.00',
      t0Exact: '10',
      t1Exact: '15',
      tone: 'lime',
      exitClause: '',
      exitProp: '',
      clipClause: ', b-roll c1',
      prevScene: planLine(plan[1]!),
      nextScene: planLine(plan[3]!),
      plan: plan.map(planLine).join('\n'),
    })
    const first = calls.find((c) => c.vars.id === 'hook')!
    expect(first.vars.prevScene).toMatch(/first scene/)
    expect(first.vars.clipClause).toBe(', no b-roll')
    expect(first.vars.words).toBe(
      [
        '0.20 Pigeons | 0.70 find | 1.00 home | 1.40 by | 1.60 smell.',
        '| 3.00 They | 3.30 read | 3.60 magnetic | 4.10 fields | 4.50 too.',
      ].join(' '),
    )
    const last = calls.find((c) => c.vars.id === 's5')!
    expect(last.vars.nextScene).toMatch(/end card/)
    const exit = calls.find((c) => c.vars.id === 's4')!
    expect(exit.vars.exitClause).toBe(", exit 'up'")
    expect(exit.vars.exitProp).toBe(" exit: 'up',")
  })

  it('runs at the profile concurrency and no more', async () => {
    const { ctx, peak } = makeCtx((c) => good(String(c.vars.id)), {
      profile: { stages: { ...PROFILE.stages, concurrency: 3 } },
    })
    await writeScenes(ctx, plan, REEL)
    expect(peak.value).toBe(3)
  })

  it('tries a scene again once when the reply has no usable code', async () => {
    const seen: Record<string, number> = {}
    const { ctx, calls } = makeCtx((c) => {
      const id = String(c.vars.id)
      seen[id] = (seen[id] ?? 0) + 1
      return id === 's1' && seen[id] === 1 ? 'no code here' : good(id)
    })
    const out = await writeScenes(ctx, plan, REEL)
    expect(calls).toHaveLength(7)
    expect(out.find((r) => r.id === 's1')!.code).not.toBeNull()
  })

  it('treats a file that does not export the planned id as unusable', async () => {
    const { ctx, calls } = makeCtx((c) =>
      c.vars.id === 's3' ? tsx(sceneCode({ ...plan[3]!, id: 'other' })) : good(String(c.vars.id)),
    )
    const out = await writeScenes(ctx, plan, REEL)
    expect(calls.filter((c) => c.vars.id === 's3')).toHaveLength(2)
    const r = out.find((x) => x.id === 's3')!
    expect(r.code).toBeNull()
    expect(r.reason).toBe('no_code')
  })

  it('survives a failed call and tries again', async () => {
    let failed = false
    const { ctx } = makeCtx((c) => {
      if (c.vars.id === 's1' && !failed) {
        failed = true
        return new LlmCallError('overloaded', 529)
      }
      return good(String(c.vars.id))
    })
    const out = await writeScenes(ctx, plan, REEL)
    expect(out.every((r) => r.code !== null)).toBe(true)
  })

  it('gives up on a scene after two failed calls', async () => {
    const { ctx } = makeCtx((c) =>
      c.vars.id === 's1' ? new LlmCallError('down', 500) : good(String(c.vars.id)),
    )
    const out = await writeScenes(ctx, plan, REEL)
    const r = out.find((x) => x.id === 's1')!
    expect(r.code).toBeNull()
    expect(r.reason).toBe('call_failed')
  })

  it('stops everything when the budget is spent', async () => {
    const meter = new Meter(0.025)
    const { ctx } = makeCtx((c) => good(String(c.vars.id)), { meter })
    await expect(writeScenes(ctx, plan, REEL)).rejects.toBeInstanceOf(BudgetExceededError)
  })
})
