import {
  PROD_CRITIC_ROUNDS,
  RUBRIC_LINES,
  TRUTH_LINES,
  UNREADABLE,
  runCritic,
  type CriticRun,
  type Limits,
  type Reviewed,
  type RubricLine,
} from './critic'
import type { StageDeps } from './deps'
import type { HookChoice } from './hook'
import { checkCitations, type FactLedger, type TeachingPlan } from './shared'

/** Why a script may not ship, as short ids only: rubric ids, `citations` and `unreviewed`. */
export type GateResult = {
  ok: boolean
  reasons: string[]
  warnings: string[]
  citationProblems: number
}

export type GateInput = {
  reviewed: Reviewed
  ledger: FactLedger
  /** Short ids from earlier stages (for example the facts stage) that ride along. */
  warnings?: string[]
}

const SAFE_ID = /^[a-z][a-z0-9-]{0,39}$/
const rubricOrder = (id: string) => {
  const i = RUBRIC_LINES.indexOf(id as RubricLine)
  return i < 0 ? RUBRIC_LINES.length : i
}

/**
 * The script truth gate. A failed claims-match-facts or nuance-kept line, a failed citation check, or
 * a script nobody reviewed for real never ships. Every other failed line is a warning. Nothing the
 * model wrote reaches the result: only ids.
 */
export function scriptGate(input: GateInput): GateResult {
  const { reviewed, ledger } = input
  const byLine = new Map(reviewed.scores.map((s) => [s.line, s]))
  const reasons: string[] = []

  if (reviewed.canned === true) reasons.push('unreviewed')
  for (const line of TRUTH_LINES) {
    if (byLine.get(line)?.pass !== true) reasons.push(line)
  }
  const citationProblems = checkCitations(reviewed.script, ledger).length
  if (citationProblems > 0) reasons.push('citations')

  const soft = reviewed.scores
    .filter((s) => !s.pass && !TRUTH_LINES.includes(s.line as RubricLine))
    .map((s) => (SAFE_ID.test(s.line) ? s.line : 'unknown-line'))
    .sort((a, b) => rubricOrder(a) - rubricOrder(b))
  const warnings = [
    ...soft,
    ...(reviewed.failed.includes(UNREADABLE) ? ['critic-unreadable'] : []),
    ...(input.warnings ?? []),
  ]
  return {
    ok: reasons.length === 0,
    reasons: [...new Set(reasons)].sort((a, b) => rubricOrder(a) - rubricOrder(b)),
    warnings: [...new Set(warnings)],
    citationProblems,
  }
}

export type ProdReviewOptions = {
  model?: string
  effort?: string
  limits: Limits
  reviewerNote?: string
  /** Warnings of earlier stages, carried into the gate result. */
  warnings?: string[]
}

/** The prod critic (3 rounds and one targeted truth rewrite), then the gate on its chosen script. */
export async function reviewForProd(
  deps: StageDeps,
  input: {
    script: Reviewed['script']
    ledger: FactLedger
    plan: TeachingPlan
    hook: HookChoice | null
  },
  opts: ProdReviewOptions,
): Promise<{ run: CriticRun; gate: GateResult }> {
  const run = await runCritic(deps, input, {
    model: opts.model,
    effort: opts.effort,
    limits: opts.limits,
    reviewerNote: opts.reviewerNote ?? '',
    maxRounds: PROD_CRITIC_ROUNDS,
    truthRewrite: true,
  })
  const gate = scriptGate({
    reviewed: run.reviewed,
    ledger: input.ledger,
    warnings: opts.warnings,
  })
  const log = deps.log.child({ stage: 'studio.gate' })
  const fields = {
    ok: gate.ok,
    reasons: gate.reasons,
    warnings: gate.warnings,
    citationProblems: gate.citationProblems,
    rounds: run.reviewed.rounds,
    costUsd: run.costUsd,
  }
  if (gate.ok) log.info(fields, 'script gate')
  else log.warn(fields, 'script gate')
  return { run, gate }
}
