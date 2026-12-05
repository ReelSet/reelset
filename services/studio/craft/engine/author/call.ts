import type { Logger } from 'pino'
import { MissingPromptError, MissingPromptVarError } from '../../../pipeline/prompts'
import { BudgetExceededError } from '../meter'
import { MissingKeyError, UnknownRoleError, type LlmContent, type LlmResult } from '../llm'
import type { AuthorCtx, AuthorRole, StageTotals } from './types'

export type Stage = 'plan' | 'write' | 'fix-compile' | 'fix-runtime' | 'fix-gate' | 'review'

const STATS = new WeakMap<AuthorCtx, Map<string, StageTotals>>()

export const authorLog = (ctx: AuthorCtx): Logger =>
  ctx.logger.child({ jobId: ctx.jobId, itemId: ctx.itemId, stage: 'author' })

export function resetStats(ctx: AuthorCtx): void {
  STATS.set(ctx, new Map())
}

export function statsOf(ctx: AuthorCtx): Record<string, StageTotals> {
  return Object.fromEntries([...(STATS.get(ctx) ?? new Map())].map(([k, v]) => [k, { ...v }]))
}

/** One model call, counted under the stage it belongs to. The role's meter sees it too. */
export async function call(
  ctx: AuthorCtx,
  stage: Stage,
  role: AuthorRole,
  content: LlmContent,
): Promise<LlmResult> {
  const res = await ctx.callRole(role, content)
  const all = STATS.get(ctx) ?? new Map<string, StageTotals>()
  STATS.set(ctx, all)
  const t = all.get(stage) ?? { calls: 0, usd: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
  t.calls += 1
  t.usd += res.usd
  t.input += res.usage.input
  t.output += res.usage.output
  t.cacheRead += res.usage.cacheRead
  t.cacheWrite += res.usage.cacheWrite
  all.set(stage, t)
  return res
}

/** Errors that no retry or fallback can fix: the whole author run stops. */
export function isFatal(err: unknown): boolean {
  return (
    err instanceof BudgetExceededError ||
    err instanceof MissingKeyError ||
    err instanceof UnknownRoleError ||
    err instanceof MissingPromptError ||
    err instanceof MissingPromptVarError
  )
}

export const errName = (err: unknown): string => (err instanceof Error ? err.name : 'Error')

/** Runs `fn` over `items`, at most `n` at a time; results keep the input order. */
export async function pool<T, R>(items: T[], n: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length)
  let next = 0
  await Promise.all(
    Array.from({ length: Math.min(Math.max(n, 1), items.length) }, async () => {
      while (next < items.length) {
        const i = next++
        out[i] = await fn(items[i]!)
      }
    }),
  )
  return out
}

/** One at a time, in call order. */
export function mutex() {
  let tail: Promise<unknown> = Promise.resolve()
  return <T>(fn: () => Promise<T>): Promise<T> => {
    const run = tail.then(fn, fn)
    tail = run.catch(() => undefined)
    return run
  }
}
