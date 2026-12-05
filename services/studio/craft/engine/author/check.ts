import { runGate, type GateResult, type SceneVerdict } from '../gate'
import type { AuthorState } from './state'
import type { AuthorCtx } from './types'

/** Runs the gate over the scenes now in `st`; `only` limits it to some scene ids. */
export function gateScenes(ctx: AuthorCtx, st: AuthorState, only?: string[]): GateResult {
  const keep = (id: string) => !only || only.includes(id)
  const plan = st.plan.filter((p) => keep(p.id))
  return runGate({
    scenes: plan
      .filter((p) => st.codes.has(p.id))
      .map((p) => ({ id: p.id, code: st.codes.get(p.id)!, fallback: st.fallbacks.has(p.id) })),
    plan,
    narration: st.reel.words.map(([w]) => w).join(' '),
    facts: [st.reel.facts, st.reel.title],
    allow: st.reel.allow,
    config: {
      requireHonestyLint: ctx.profile.gate.requireHonestyLint,
      maxFallbackScenes: only ? Number.MAX_SAFE_INTEGER : ctx.profile.gate.maxFallbackScenes,
    },
    logger: ctx.logger,
    jobId: ctx.jobId,
    itemId: ctx.itemId,
  })
}

/** What the gate flagged in one scene, as lines for the fixer. */
export function flagLines(v: SceneVerdict): string[] {
  return [
    ...v.safety.map(
      (i) => `lint flag, safety: ${i.token ?? i.code}: ${i.message} (line ${i.line})`,
    ),
    ...v.structure.map((i) => `lint flag, structure: ${i.code}: ${i.message} (line ${i.line})`),
    ...v.honesty.map((f) => `lint flag, honesty: ${f.token} (${f.kind}, line ${f.line})`),
  ]
}
