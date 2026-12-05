import type { PromptSlot } from '../../../contract/job'
import { MissingPromptError } from '../../../pipeline/prompts'
import { authorLog, resetStats, statsOf } from './call'
import { flagLines, gateScenes } from './check'
import { fixCompile, fixFlagged, fixRuntime } from './fix'
import { planScenes } from './plan'
import { reviewScenes } from './review'
import { createState, putScene, useFallback } from './state'
import type { AuthorCtx, AuthorReel, AuthorReport, AuthorResult } from './types'
import { writeScenes } from './write'

export * from './fallback'
export * from './plan'
export * from './prompts'
export * from './system'
export * from './types'
export * from './vars'
export * from './workspace'
export { fixCompile, fixFlagged, fixRuntime } from './fix'
export { reviewScenes } from './review'
export { codeOf, writeScenes } from './write'

const REQUIRED: PromptSlot[] = [
  'system',
  'guide',
  'examples',
  'reelContext',
  'planTask',
  'sceneTask',
  'fixTask',
  'planFeedbackInvalid',
  'planFeedbackNotJson',
]

function assertPrompts(ctx: AuthorCtx): void {
  const needs = [...REQUIRED]
  if (ctx.profile.roles.reviewer && ctx.profile.stages.review.rounds > 0) needs.push('reviewTask')
  for (const slot of needs) if (!ctx.hasPrompt(slot)) throw new MissingPromptError(slot)
}

/**
 * The author stage: plan the scenes, write each one, fix what does not compile or render, send
 * gate-flagged scenes back once, review with a reviewer role if the profile has one, and replace
 * what still fails with the kinetic-type fallback. Prompt text only ever comes from `ctx.prompt`.
 */
export async function runAuthor(ctx: AuthorCtx, reel: AuthorReel): Promise<AuthorResult> {
  assertPrompts(ctx)
  resetStats(ctx)
  const log = authorLog(ctx)
  const maxFallbacks = ctx.profile.gate.maxFallbackScenes
  log.info(
    {
      planner: ctx.profile.roles.planner.model,
      writer: ctx.profile.roles.writer.model,
      fixer: ctx.profile.roles.fixer.model,
      reviewer: ctx.profile.roles.reviewer?.model ?? null,
      prompts: ctx.promptRefs.map((p) => `${p.name}@${p.version}`),
    },
    'author start',
  )

  const planned = await planScenes(ctx, reel)
  const plan = planned.scenes
  const clipOf = Object.fromEntries(plan.filter((s) => s.clip).map((s) => [s.id, s.clip!]))
  await ctx.workspace.prepare(plan, clipOf)
  log.info({ scenes: plan.length, clips: clipOf }, 'plan ready')

  const st = createState(plan, reel)
  for (const w of await writeScenes(ctx, plan, reel)) {
    if (w.code) await putScene(ctx, st, w.id, w.code)
    else await useFallback(ctx, st, w.id, 'write')
  }

  const compile = await fixCompile(ctx, st)

  const gateFixed: string[] = []
  const flagged = new Map<string, string[]>()
  for (const v of gateScenes(ctx, st).scenes) if (!v.ok) flagged.set(v.id, flagLines(v))
  if (flagged.size) {
    log.warn({ scenes: [...flagged.keys()] }, 'gate flagged scenes, one fix each')
    gateFixed.push(...(await fixFlagged(ctx, st, flagged)).fixed)
  }

  const tooMany = () => st.fallbacks.size > maxFallbacks
  let runtimeRounds = 0
  let reviewed: string[] = []
  let reverted: string[] = []
  if (tooMany()) {
    log.warn({ fallbacks: st.fallbacks.size, max: maxFallbacks }, 'too many fallbacks, stopping')
  } else {
    runtimeRounds = (await fixRuntime(ctx, st)).rounds
    for (const v of gateScenes(ctx, st).failing) await useFallback(ctx, st, v.id, 'gate')
    if (!tooMany()) {
      const r = await reviewScenes(ctx, st)
      reviewed = r.changed
      reverted = r.reverted
    }
  }

  const gate = gateScenes(ctx, st)
  const stages = statsOf(ctx)
  const totals = Object.values(stages)
  const report: AuthorReport = {
    stages,
    totalUsd: totals.reduce((sum, t) => sum + t.usd, 0),
    calls: totals.reduce((sum, t) => sum + t.calls, 0),
    scenes: plan.length,
    fallbacks: [...st.fallbacks].map(([id, reason]) => ({ id, reason })),
    planAttempts: planned.attempts,
    compileRounds: compile.rounds,
    runtimeRounds,
    gateFixed: gateFixed.filter((id) => !st.fallbacks.has(id)),
    reviewed,
    reverted,
    gateReasons: gate.reasons,
    prompts: ctx.promptRefs,
  }
  log.info(
    {
      ok: gate.ok,
      scenes: plan.length,
      fallbacks: report.fallbacks,
      calls: report.calls,
      usd: +report.totalUsd.toFixed(4),
    },
    'author done',
  )
  return {
    plan,
    scenes: plan.map((s) => ({
      id: s.id,
      code: st.codes.get(s.id) ?? '',
      fallback: st.fallbacks.has(s.id),
    })),
    clipOf,
    gate,
    report,
  }
}
