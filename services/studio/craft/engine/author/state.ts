import { authorLog } from './call'
import { fallbackScene, spokenIn } from './fallback'
import type { AuthorCtx, AuthorReel, PlannedScene } from './types'

export type AuthorState = {
  plan: PlannedScene[]
  reel: AuthorReel
  codes: Map<string, string>
  /** Scene id to the stage that gave up on it. */
  fallbacks: Map<string, string>
}

export const createState = (plan: PlannedScene[], reel: AuthorReel): AuthorState => ({
  plan,
  reel,
  codes: new Map(),
  fallbacks: new Map(),
})

export const sceneOf = (st: AuthorState, id: string): PlannedScene => {
  const s = st.plan.find((p) => p.id === id)
  if (!s) throw new Error(`scene ${id} is not in the plan`)
  return s
}

export const liveScenes = (st: AuthorState): PlannedScene[] =>
  st.plan.filter((s) => !st.fallbacks.has(s.id))

export async function putScene(
  ctx: AuthorCtx,
  st: AuthorState,
  id: string,
  code: string,
): Promise<void> {
  await ctx.workspace.writeScene(id, code)
  st.codes.set(id, code)
}

export async function useFallback(
  ctx: AuthorCtx,
  st: AuthorState,
  id: string,
  reason: string,
): Promise<void> {
  const s = sceneOf(st, id)
  await putScene(ctx, st, id, fallbackScene(s, spokenIn(st.reel.words, s.t0, s.t1)))
  st.fallbacks.set(id, reason)
  authorLog(ctx).warn({ sceneId: id, reason }, 'scene replaced by the fallback')
}
