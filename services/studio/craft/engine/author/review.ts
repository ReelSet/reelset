import { authorLog, call, errName, isFatal, mutex, pool } from './call'
import { flagLines, gateScenes } from './check'
import { codeOf, exportsScene } from './parse'
import { planLine } from './plan'
import { liveScenes, putScene, type AuthorState } from './state'
import type { AuthorCtx, PlannedScene } from './types'

export const SHEET_FRAMES = 10
const NO_CHANGES = /^\s*NO_CHANGES\s*$/

export const sheetTimes = (s: PlannedScene): number[] =>
  Array.from(
    { length: SHEET_FRAMES },
    (_, k) => s.t0 + 0.2 + ((s.t1 - s.t0 - 0.7) * k) / (SHEET_FRAMES - 1),
  )

/**
 * With a reviewer role, shows each scene's contact sheet and applies the reply's edit only when it
 * still compiles, renders and passes the gate; otherwise the scene goes back to what it was.
 */
export async function reviewScenes(
  ctx: AuthorCtx,
  st: AuthorState,
): Promise<{ changed: string[]; reverted: string[] }> {
  const log = authorLog(ctx)
  const rounds = ctx.profile.stages.review.rounds
  const changed = new Set<string>()
  const reverted = new Set<string>()
  if (!ctx.profile.roles.reviewer || rounds <= 0) return { changed: [], reverted: [] }
  const validating = mutex()

  const valid = async (s: PlannedScene): Promise<boolean> => {
    const flagged = gateScenes(ctx, st, [s.id]).failing[0]
    if (flagged) {
      log.warn(
        { sceneId: s.id, flags: flagLines(flagged).length },
        'review edit flagged by the gate',
      )
      return false
    }
    if ((await ctx.workspace.compile()).has(s.id)) return false
    return (await ctx.workspace.renderCheck(s)) === null
  }

  for (let round = 1; round <= rounds; round++) {
    await pool(liveScenes(st), ctx.profile.stages.concurrency, async (s) => {
      const before = st.codes.get(s.id)!
      const times = sheetTimes(s)
      try {
        const sheet = await ctx.workspace.sheet(s, times)
        const reply = await call(ctx, 'review', 'reviewer', [
          {
            type: 'image',
            source: { type: 'base64', media_type: 'image/jpeg', data: sheet.toString('base64') },
          },
          {
            type: 'text',
            text: ctx.prompt('reviewTask', {
              id: s.id,
              t0: s.t0.toFixed(2),
              t1: s.t1.toFixed(2),
              planLine: planLine(s),
              times: times.map((t) => t.toFixed(2)).join(', '),
              code: before,
            }),
          },
        ])
        if (NO_CHANGES.test(reply.text)) return
        const code = codeOf(reply.text)
        if (!code || !exportsScene(code, s.id) || code === before) return
        await validating(async () => {
          await putScene(ctx, st, s.id, code)
          if (await valid(s)) {
            changed.add(s.id)
            return
          }
          await putScene(ctx, st, s.id, before)
          reverted.add(s.id)
          log.warn({ sceneId: s.id, round }, 'review edit reverted')
        })
      } catch (err) {
        if (isFatal(err)) throw err
        log.warn({ sceneId: s.id, round, err: errName(err) }, 'review skipped a scene')
      }
    })
  }
  return { changed: [...changed], reverted: [...reverted] }
}
