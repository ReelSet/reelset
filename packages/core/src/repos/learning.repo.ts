import { sql } from 'kysely'
import type { Database } from '../db/client'
import { sha256Hex } from '../domain/hash'
import type { Logger } from '../lib/logger'

export type LearningReportStatus = 'ok' | 'not_enough_data' | 'failed'
export type SuggestionStatus = 'pending' | 'approved' | 'rejected' | 'stale'

export type NewLearningReport = {
  windowStart: Date
  windowEnd: Date
  method: string
  reelCount: number
  skipped: number
  status: LearningReportStatus
  patterns: unknown
  reels: unknown
  beforeAfter: unknown
  dropped: unknown
  costUsd: number
  error?: string | null
}

export type NewSuggestion = {
  promptName: string
  baseVersion: number
  baseSha256: string
  content: string
  why: string
  patternRefs: number[]
}

export type LearningReportListRow = {
  id: string
  createdAt: Date
  method: string
  reelCount: number
  skipped: number
  status: LearningReportStatus
  costUsd: number
  pending: number
}

export type SuggestionRow = {
  id: string
  promptName: string
  baseVersion: number
  content: string
  why: string
  patternRefs: number[]
  status: SuggestionStatus
  decidedAt: Date | null
  decidedBy: string | null
  appliedVersion: number | null
  rolledBackVersion: number | null
}

export type LearningReportRow = Omit<LearningReportListRow, 'pending'> & {
  windowStart: Date
  windowEnd: Date
  patterns: unknown
  reels: unknown
  beforeAfter: unknown
  dropped: unknown
  error: string | null
  suggestions: SuggestionRow[]
}

export type ApprovedSuggestion = {
  id: string
  promptName: string
  baseVersion: number
  appliedVersion: number
  decidedAt: Date
}

export type DecisionResult = { ok: true; message: string } | { ok: false; message: string }

const json = (value: unknown) => JSON.stringify(value ?? null)

export async function insertLearningReport(db: Database, r: NewLearningReport): Promise<string> {
  const row = await db
    .insertInto('learning_report')
    .values({
      window_start: r.windowStart,
      window_end: r.windowEnd,
      method: r.method,
      reel_count: r.reelCount,
      skipped: r.skipped,
      status: r.status,
      patterns: json(r.patterns ?? []),
      reels: json(r.reels ?? []),
      before_after: r.beforeAfter === undefined ? null : json(r.beforeAfter),
      dropped: json(r.dropped ?? []),
      cost_usd: r.costUsd.toFixed(6),
      error: r.error ?? null,
    })
    .returning('id')
    .executeTakeFirstOrThrow()
  return row.id
}

export async function insertSuggestions(
  db: Database,
  reportId: string,
  rows: readonly NewSuggestion[],
): Promise<void> {
  if (rows.length === 0) return
  const values = await Promise.all(
    rows.map(async (s) => ({
      report_id: reportId,
      prompt_name: s.promptName,
      base_version: s.baseVersion,
      base_sha256: s.baseSha256,
      content: s.content,
      sha256: await sha256Hex(s.content),
      why: s.why,
      pattern_refs: json(s.patternRefs),
    })),
  )
  await db.insertInto('prompt_suggestion').values(values).execute()
}

export async function listLearningReports(
  db: Database,
  limit = 20,
): Promise<LearningReportListRow[]> {
  const rows = await db
    .selectFrom('learning_report as r')
    .select([
      'r.id',
      'r.created_at',
      'r.method',
      'r.reel_count',
      'r.skipped',
      'r.status',
      'r.cost_usd',
      (eb) =>
        eb
          .selectFrom('prompt_suggestion as s')
          .select(sql<string>`count(*)`.as('n'))
          .whereRef('s.report_id', '=', 'r.id')
          .where('s.status', '=', 'pending')
          .as('pending'),
    ])
    .orderBy('r.created_at', 'desc')
    .limit(limit)
    .execute()
  return rows.map((r) => ({
    id: r.id,
    createdAt: r.created_at as Date,
    method: r.method,
    reelCount: r.reel_count,
    skipped: r.skipped,
    status: r.status as LearningReportStatus,
    costUsd: Number(r.cost_usd),
    pending: Number(r.pending ?? 0),
  }))
}

export async function getLearningReport(
  db: Database,
  id: string,
): Promise<LearningReportRow | null> {
  const r = await db
    .selectFrom('learning_report')
    .selectAll()
    .where('id', '=', id)
    .executeTakeFirst()
  if (!r) return null
  const suggestions = await db
    .selectFrom('prompt_suggestion')
    .selectAll()
    .where('report_id', '=', id)
    .orderBy('created_at')
    .execute()
  return {
    id: r.id,
    createdAt: r.created_at as Date,
    windowStart: r.window_start as Date,
    windowEnd: r.window_end as Date,
    method: r.method,
    reelCount: r.reel_count,
    skipped: r.skipped,
    status: r.status as LearningReportStatus,
    costUsd: Number(r.cost_usd),
    patterns: r.patterns,
    reels: r.reels,
    beforeAfter: r.before_after,
    dropped: r.dropped,
    error: r.error,
    suggestions: suggestions.map((s) => ({
      id: s.id,
      promptName: s.prompt_name,
      baseVersion: s.base_version,
      content: s.content,
      why: s.why,
      patternRefs: Array.isArray(s.pattern_refs) ? (s.pattern_refs as number[]) : [],
      status: s.status as SuggestionStatus,
      decidedAt: (s.decided_at as Date | null) ?? null,
      decidedBy: s.decided_by,
      appliedVersion: s.applied_version,
      rolledBackVersion: s.rolled_back_version,
    })),
  }
}

/** The approved change the next report measures; a rolled-back one no longer counts. */
export async function latestApprovedSuggestion(db: Database): Promise<ApprovedSuggestion | null> {
  const row = await db
    .selectFrom('prompt_suggestion')
    .select(['id', 'prompt_name', 'base_version', 'applied_version', 'decided_at'])
    .where('status', '=', 'approved')
    .where('rolled_back_version', 'is', null)
    .where('applied_version', 'is not', null)
    .orderBy('decided_at', 'desc')
    .limit(1)
    .executeTakeFirst()
  if (!row || row.applied_version === null || !row.decided_at) return null
  return {
    id: row.id,
    promptName: row.prompt_name,
    baseVersion: row.base_version,
    appliedVersion: row.applied_version,
    decidedAt: row.decided_at as Date,
  }
}

type Trx = Parameters<Parameters<ReturnType<Database['transaction']>['execute']>[0]>[0]

async function lockSuggestion(trx: Trx, id: string) {
  return trx
    .selectFrom('prompt_suggestion')
    .select(['id', 'prompt_name', 'base_version', 'content', 'status', 'applied_version'])
    .where('id', '=', id)
    .forUpdate()
    .executeTakeFirst()
}

async function latestPrompt(trx: Trx, name: string) {
  return trx
    .selectFrom('studio_prompt')
    .select(['version', 'kind', 'sha256'])
    .where('name', '=', name)
    .orderBy('version', 'desc')
    .limit(1)
    .executeTakeFirst()
}

async function appendPrompt(
  trx: Trx,
  p: { name: string; version: number; kind: string; content: string; note: string },
) {
  await trx
    .insertInto('studio_prompt')
    .values({
      name: p.name,
      version: p.version,
      kind: p.kind,
      content: p.content,
      sha256: await sha256Hex(p.content),
      note: p.note,
    })
    .execute()
}

/**
 * Approve appends the proposed text as the next version (latest wins, so it is live for the next
 * job); it is refused, and the suggestion marked stale, when the prompt moved on since the analysis.
 */
export async function decideSuggestion(
  db: Database,
  input: { id: string; decision: 'approve' | 'reject'; by: string },
  log: Logger,
): Promise<DecisionResult> {
  const l = log.child({ suggestionId: input.id, decision: input.decision })
  return db.transaction().execute(async (trx) => {
    const s = await lockSuggestion(trx, input.id)
    if (!s) return { ok: false, message: 'suggestion not found' }
    if (s.status !== 'pending') return { ok: false, message: `already ${s.status}` }
    const decided = { decided_at: sql<Date>`now()`, decided_by: input.by }
    if (input.decision === 'reject') {
      await trx
        .updateTable('prompt_suggestion')
        .set({ status: 'rejected', ...decided })
        .where('id', '=', s.id)
        .execute()
      l.info({ prompt: s.prompt_name }, 'learning suggestion rejected')
      return { ok: true, message: 'Rejected' }
    }
    const latest = await latestPrompt(trx, s.prompt_name)
    if (!latest || latest.version !== s.base_version) {
      await trx
        .updateTable('prompt_suggestion')
        .set({ status: 'stale', ...decided })
        .where('id', '=', s.id)
        .execute()
      l.info(
        { prompt: s.prompt_name, base: s.base_version, latest: latest?.version ?? null },
        'learning suggestion stale',
      )
      return { ok: false, message: 'stale: run the analysis again' }
    }
    const version = latest.version + 1
    await appendPrompt(trx, {
      name: s.prompt_name,
      version,
      kind: latest.kind,
      content: s.content,
      note: `learning suggestion ${s.id}`,
    })
    await trx
      .updateTable('prompt_suggestion')
      .set({ status: 'approved', applied_version: version, ...decided })
      .where('id', '=', s.id)
      .execute()
    l.info({ prompt: s.prompt_name, version }, 'learning suggestion approved')
    return { ok: true, message: `Approved: ${s.prompt_name} v${version} is live` }
  })
}

/** Appends the base text again as a new version; refused once a newer version exists. */
export async function rollbackSuggestion(
  db: Database,
  input: { id: string; by: string },
  log: Logger,
): Promise<DecisionResult> {
  const l = log.child({ suggestionId: input.id })
  return db.transaction().execute(async (trx) => {
    const s = await lockSuggestion(trx, input.id)
    if (!s) return { ok: false, message: 'suggestion not found' }
    if (s.status !== 'approved' || s.applied_version === null) {
      return { ok: false, message: 'only an approved suggestion can be rolled back' }
    }
    const latest = await latestPrompt(trx, s.prompt_name)
    if (!latest || latest.version !== s.applied_version) {
      return { ok: false, message: 'a newer version exists: roll back by hand' }
    }
    const base = await trx
      .selectFrom('studio_prompt')
      .select(['content', 'kind'])
      .where('name', '=', s.prompt_name)
      .where('version', '=', s.base_version)
      .executeTakeFirst()
    if (!base) return { ok: false, message: 'base version not found' }
    const version = latest.version + 1
    await appendPrompt(trx, {
      name: s.prompt_name,
      version,
      kind: base.kind,
      content: base.content,
      note: `rollback of learning suggestion ${s.id}`,
    })
    await trx
      .updateTable('prompt_suggestion')
      .set({ rolled_back_version: version })
      .where('id', '=', s.id)
      .execute()
    l.info({ prompt: s.prompt_name, version, by: input.by }, 'learning suggestion rolled back')
    return { ok: true, message: `Rolled back: ${s.prompt_name} v${version} is the base text` }
  })
}
