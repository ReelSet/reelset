import { authorLog, call, errName, isFatal, pool } from './call'
import { codeOf as parseCode, exportsScene } from './parse'
import { sceneVars } from './vars'
import type { AuthorCtx, AuthorReel, PlannedScene } from './types'

export { codeOf } from './parse'

export const WRITE_ATTEMPTS = 2

export type WrittenScene = { id: string; code: string | null; reason?: 'no_code' | 'call_failed' }

/** One writer call per scene, `stages.concurrency` at a time; a scene gets a second try if the first gave nothing. */
export async function writeScenes(
  ctx: AuthorCtx,
  plan: PlannedScene[],
  reel: AuthorReel,
): Promise<WrittenScene[]> {
  const log = authorLog(ctx)
  return pool(plan, ctx.profile.stages.concurrency, async (s): Promise<WrittenScene> => {
    let reason: WrittenScene['reason'] = 'no_code'
    for (let attempt = 1; attempt <= WRITE_ATTEMPTS; attempt++) {
      try {
        const reply = await call(
          ctx,
          'write',
          'writer',
          ctx.prompt('sceneTask', sceneVars(s, plan, reel.words)),
        )
        const code = parseCode(reply.text)
        if (code && exportsScene(code, s.id)) return { id: s.id, code }
        reason = 'no_code'
        log.warn({ sceneId: s.id, attempt }, 'scene reply had no usable file')
      } catch (err) {
        if (isFatal(err)) throw err
        reason = 'call_failed'
        log.warn({ sceneId: s.id, attempt, err: errName(err) }, 'scene write call failed')
      }
    }
    return { id: s.id, code: null, reason }
  })
}
