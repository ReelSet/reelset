import { authorLog, call, errName, isFatal, pool, type Stage } from './call'
import { flagLines, gateScenes } from './check'
import { codeOf, exportsScene } from './parse'
import { liveScenes, putScene, useFallback, type AuthorState } from './state'
import type { AuthorCtx } from './types'

const MAX_PROBLEM_LINES = 12
const MAX_RUNTIME_CHARS = 1500

/** Compiler errors per live planned scene; anything else is not the scenes' fault. */
async function failingCompile(ctx: AuthorCtx, st: AuthorState): Promise<Map<string, string[]>> {
  const log = authorLog(ctx)
  const out = new Map<string, string[]>()
  for (const [id, lines] of await ctx.workspace.compile()) {
    if (!st.plan.some((s) => s.id === id)) {
      log.warn({ file: id, first: lines[0]?.slice(0, 200) }, 'compile error outside the scenes')
    } else if (!st.fallbacks.has(id)) out.set(id, lines)
  }
  return out
}

/** One fixer call per problem scene; the file only changes when the reply is a scene of that id. */
async function repair(
  ctx: AuthorCtx,
  st: AuthorState,
  stage: Stage,
  problems: Map<string, string>,
): Promise<string[]> {
  const log = authorLog(ctx)
  const changed = await pool([...problems], ctx.profile.stages.concurrency, async ([id, why]) => {
    try {
      const reply = await call(
        ctx,
        stage,
        'fixer',
        ctx.prompt('fixTask', { id, code: st.codes.get(id) ?? '', problems: why }),
      )
      const code = codeOf(reply.text)
      if (code && exportsScene(code, id)) {
        const same = code === st.codes.get(id)
        await putScene(ctx, st, id, code)
        return same ? null : id
      }
      log.warn({ sceneId: id, stage }, 'fix reply had no usable file')
    } catch (err) {
      if (isFatal(err)) throw err
      log.warn({ sceneId: id, stage, err: errName(err) }, 'fix call failed')
    }
    return null
  })
  return changed.filter((id): id is string => id !== null)
}

/** Compile errors go to the fixer, `fixRounds` times at most; what still fails becomes a fallback. */
export async function fixCompile(ctx: AuthorCtx, st: AuthorState): Promise<{ rounds: number }> {
  const log = authorLog(ctx)
  const max = ctx.profile.stages.fixRounds
  let rounds = 0
  for (let round = 0; ; round++) {
    const bad = await failingCompile(ctx, st)
    log.info({ round, failing: [...bad.keys()] }, 'compile check')
    if (bad.size === 0) break
    if (round >= max) {
      for (const id of bad.keys()) await useFallback(ctx, st, id, 'compile')
      break
    }
    await repair(
      ctx,
      st,
      'fix-compile',
      new Map([...bad].map(([id, lines]) => [id, lines.slice(0, MAX_PROBLEM_LINES).join('\n')])),
    )
    rounds += 1
  }
  return { rounds }
}

async function runtimeCrashes(ctx: AuthorCtx, st: AuthorState): Promise<Map<string, string>> {
  const out = new Map<string, string>()
  for (const s of liveScenes(st)) {
    const message = await ctx.workspace.renderCheck(s)
    if (message) out.set(s.id, `It throws while rendering: ${message.slice(0, MAX_RUNTIME_CHARS)}`)
  }
  return out
}

/** Scenes that throw while rendering their frames go to the fixer; a fix that stops compiling falls back. */
export async function fixRuntime(ctx: AuthorCtx, st: AuthorState): Promise<{ rounds: number }> {
  const log = authorLog(ctx)
  const max = ctx.profile.stages.fixRounds
  let rounds = 0
  for (let round = 0; ; round++) {
    const crashes = await runtimeCrashes(ctx, st)
    log.info({ round, crashing: [...crashes.keys()] }, 'runtime check')
    if (crashes.size === 0) break
    if (round >= max) {
      for (const id of crashes.keys()) await useFallback(ctx, st, id, 'runtime')
      break
    }
    const changed = await repair(ctx, st, 'fix-runtime', crashes)
    rounds += 1
    for (const id of (await failingCompile(ctx, st)).keys()) {
      await useFallback(ctx, st, id, 'compile')
    }
    const live = changed.filter((id) => !st.fallbacks.has(id))
    if (live.length) {
      for (const v of gateScenes(ctx, st, live).failing) {
        authorLog(ctx).warn(
          { sceneId: v.id, flags: flagLines(v).length },
          'runtime fix was flagged',
        )
        await useFallback(ctx, st, v.id, 'gate')
      }
    }
  }
  return { rounds }
}

/**
 * Scenes the gate flagged get one fix with the flagged tokens. A scene that comes back unchanged,
 * still flagged or no longer compiling falls back. Returns the scenes that passed.
 */
export async function fixFlagged(
  ctx: AuthorCtx,
  st: AuthorState,
  flags: Map<string, string[]>,
): Promise<{ fixed: string[] }> {
  const problems = new Map([...flags].map(([id, lines]) => [id, lines.join('\n')]))
  const changed = new Set(await repair(ctx, st, 'fix-gate', problems))
  const fixed: string[] = []
  for (const id of flags.keys()) {
    if (!changed.has(id)) await useFallback(ctx, st, id, 'gate')
  }
  if (changed.size === 0) return { fixed }
  const again = gateScenes(ctx, st, [...changed])
  for (const v of again.failing) {
    authorLog(ctx).warn({ sceneId: v.id, flags: flagLines(v).length }, 'fix kept the flags')
    await useFallback(ctx, st, v.id, 'gate')
    changed.delete(v.id)
  }
  const bad = await failingCompile(ctx, st)
  for (const id of changed) {
    if (bad.has(id)) await useFallback(ctx, st, id, 'gate')
    else fixed.push(id)
  }
  return { fixed }
}
