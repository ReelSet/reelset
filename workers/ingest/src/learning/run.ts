import {
  SETTINGS,
  claudeCostUsd,
  getSetting,
  insertLearningReport,
  insertSuggestions,
  latestApprovedSuggestion,
  recordSpend,
  setSetting,
  type ApprovedSuggestion,
  type ClaudeModel,
  type Database,
  type ItemKind,
  type LearningReportStatus,
  type Logger,
  type NewLearningReport,
  type NewSuggestion,
  type SpendInput,
} from '@reelset/core'
import { sql } from 'kysely'
import type { LlmClient } from '../pipeline/output'
import {
  KIND_WIDE_DAYS,
  MIN_REELS,
  beforeAfter,
  editablePrompts,
  eligibleKinds,
  inWindow,
  kindPromptName,
  rankReels,
  score,
  WINDOW_FROM_DAYS,
  WINDOW_TO_DAYS,
  type LearningReel,
  type PromptUse,
} from './select'
import { checkSuggestion, modelOutputSchema, type LivePrompt } from './suggestions'

export const LEARNING_MODEL: ClaudeModel = 'claude-opus-5-5'
export const ANALYST_PROMPT_NAME = 'learning.analyst.system'
const DAY_MS = 86_400_000
// Long enough for the "before" side of a change approved a few weeks ago.
const LOAD_DAYS = 45
const RUN_HOUR_UTC = 3

/** A posted craft reel as the DB knows it; the trace adds the method and the words. */
export type ReelRow = Omit<LearningReel, 'method'> & { traceKey: string | null }

export type LiveRow = LivePrompt & { sha256: string }

export type LearningStore = {
  getLastRunAt(): Promise<Date | null>
  isRunRequested(): Promise<boolean>
  /** Stamps the run and clears the request: a failing run waits for next week, like stats-sync. */
  markRun(at: Date): Promise<void>
  liveMethod(): Promise<string | null>
  loadReels(since: Date): Promise<ReelRow[]>
  livePrompts(names: readonly string[]): Promise<Record<string, LiveRow>>
  analystPrompt(): Promise<string | null>
  latestApproved(): Promise<ApprovedSuggestion | null>
  saveReport(report: NewLearningReport, suggestions: NewSuggestion[]): Promise<string>
  recordSpend(spend: SpendInput): Promise<void>
}

export type LearningDeps = {
  log: Logger
  now(): Date
  store: LearningStore
  traces: { get(key: string): Promise<unknown | null> }
  llm: LlmClient
  model: ClaudeModel
}

type OptionalReportKeys = 'windowStart' | 'windowEnd' | 'patterns' | 'reels' | 'dropped' | 'beforeAfter'

export type LearningOutcome =
  | { ran: false; reason: 'not_due' }
  | { ran: true; reportId: string; status: LearningReportStatus; suggestions: number }

/** Monday 03:00 UTC of the week `now` is in, or of last week before that moment. */
function lastDuePoint(now: Date): Date {
  const point = new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), RUN_HOUR_UTC),
  )
  point.setUTCDate(point.getUTCDate() - ((point.getUTCDay() + 6) % 7))
  if (point > now) point.setUTCDate(point.getUTCDate() - 7)
  return point
}

export function isDue(now: Date, lastRun: Date | null, requested: boolean): boolean {
  if (requested || !lastRun) return true
  return lastRun < lastDuePoint(now)
}

type TraceFacts = {
  method: string | null
  angle: string | null
  hook: string | null
  script: string
}

function readTrace(raw: unknown): TraceFacts | null {
  if (!raw || typeof raw !== 'object') return null
  const t = raw as {
    plan?: { method?: unknown; angle?: { name?: unknown } }
    hook?: { chosen?: unknown }
    voice?: { attempts?: { segments?: { text?: unknown }[] }[] }
  }
  const attempts = Array.isArray(t.voice?.attempts) ? t.voice.attempts : []
  const segments = attempts.at(-1)?.segments ?? []
  const script = segments
    .map((s) => (typeof s?.text === 'string' ? s.text.trim() : ''))
    .filter(Boolean)
    .join(' ')
  if (!script) return null
  const str = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : null)
  return {
    method: str(t.plan?.method),
    angle: str(t.plan?.angle?.name),
    hook: str(t.hook?.chosen),
    script,
  }
}

type ReelWithWords = LearningReel & { angle: string | null; hook: string | null; script: string }

const reelView = (r: ReelWithWords) => ({
  id: r.postId,
  kind: r.kind,
  title: r.title,
  views: score(r),
  reach: r.reach,
  shares: r.shares,
  saves: r.saves,
  angle: r.angle,
  hook: r.hook,
  script: r.script,
})

const reelSummary = (r: LearningReel) => ({
  postId: r.postId,
  itemId: r.itemId,
  title: r.title,
  kind: r.kind,
  views: score(r),
  permalink: r.permalink,
})

function parseModelJson(text: string): unknown {
  const start = text.indexOf('{')
  const end = text.lastIndexOf('}')
  if (start < 0 || end <= start) return null
  try {
    return JSON.parse(text.slice(start, end + 1))
  } catch {
    return null
  }
}

function kindOfPrompt(name: string): ItemKind | undefined {
  const kinds: ItemKind[] = ['repo', 'video', 'article', 'discussion']
  return kinds.find((k) => kindPromptName(k) === name)
}

export async function runLearning(deps: LearningDeps): Promise<LearningOutcome> {
  const now = deps.now()
  const { store } = deps
  const requested = await store.isRunRequested()
  if (!isDue(now, await store.getLastRunAt(), requested)) return { ran: false, reason: 'not_due' }
  await store.markRun(now)
  const log = deps.log.child({ op: 'learning', requested })
  const windowStart = new Date(now.getTime() - WINDOW_TO_DAYS * DAY_MS)
  const windowEnd = new Date(now.getTime() - WINDOW_FROM_DAYS * DAY_MS)
  const base = { windowStart, windowEnd, patterns: [], reels: [], beforeAfter: null, dropped: [] }

  const save = async (
    report: Omit<NewLearningReport, OptionalReportKeys> & Partial<NewLearningReport>,
    suggestions: NewSuggestion[] = [],
  ): Promise<LearningOutcome> => {
    const reportId = await store.saveReport({ ...base, ...report }, suggestions)
    log.info(
      {
        reportId,
        status: report.status,
        reels: report.reelCount,
        skipped: report.skipped,
        suggestions: suggestions.map((s) => s.promptName),
      },
      'learning report saved',
    )
    return { ran: true, reportId, status: report.status, suggestions: suggestions.length }
  }

  const method = await store.liveMethod()
  const rows = await store.loadReels(new Date(now.getTime() - LOAD_DAYS * DAY_MS))
  const approved = await store.latestApproved()
  const change = approved
    ? beforeAfter(
        rows.map((r) => ({ ...r, method: null })),
        {
          promptName: approved.promptName,
          baseVersion: approved.baseVersion,
          appliedVersion: approved.appliedVersion,
          ...(kindOfPrompt(approved.promptName) ? { kind: kindOfPrompt(approved.promptName) } : {}),
        },
      )
    : null
  const beforeAfterNote = approved ? { change: approved, result: change } : null

  const recent = inWindow(
    rows.map((r) => ({ ...r, method: null })),
    now,
    WINDOW_FROM_DAYS,
    KIND_WIDE_DAYS,
  )
  let skipped = 0
  const reels: ReelWithWords[] = []
  for (const r of recent) {
    const row = rows.find((x) => x.postId === r.postId)!
    const facts = row.traceKey
      ? readTrace(await deps.traces.get(row.traceKey).catch(() => null))
      : null
    if (!facts) {
      skipped += 1
      log.debug({ postId: r.postId, itemId: r.itemId }, 'learning reel skipped: no trace')
      continue
    }
    reels.push({ ...r, ...facts })
  }
  const sameMethod = reels.filter((r) => r.method === method)
  const windowReels = inWindow(sameMethod, now)
  log.info(
    {
      method,
      loaded: rows.length,
      traced: reels.length,
      sameMethod: sameMethod.length,
      window: windowReels.length,
      skipped,
    },
    'learning reels selected',
  )
  const counts = {
    method: method ?? 'unknown',
    reelCount: windowReels.length,
    skipped,
    costUsd: 0,
    beforeAfter: beforeAfterNote,
  }
  if (!method) return save({ ...counts, status: 'failed', error: 'no_live_method' })
  if (windowReels.length < MIN_REELS) {
    return save({ ...counts, status: 'not_enough_data', reels: windowReels.map(reelSummary) })
  }

  const kinds = eligibleKinds(sameMethod, now)
  const live = await store.livePrompts(editablePrompts(method, kinds))
  const allowed = Object.keys(live)
  const overall = rankReels(windowReels)
  const byKind = Object.fromEntries(
    kinds.map((kind) => {
      const ofKind = inWindow(
        sameMethod.filter((r) => r.kind === kind),
        now,
        WINDOW_FROM_DAYS,
        KIND_WIDE_DAYS,
      )
      const ranked = rankReels(ofKind)
      return [kind, { top: ranked.top.map(reelView), bottom: ranked.bottom.map(reelView) }]
    }),
  )
  const reelsNote = {
    top: overall.top.map(reelSummary),
    bottom: overall.bottom.map(reelSummary),
    kinds,
  }

  const analyst = await store.analystPrompt()
  if (!analyst) {
    return save({ ...counts, status: 'failed', error: 'analyst_prompt_missing', reels: reelsNote })
  }
  const user = JSON.stringify({
    method,
    rules: { maxPatterns: 5, maxSuggestions: 2, maxLengthChange: 0.3 },
    editablePrompts: allowed.map((name) => ({
      name,
      version: live[name]!.version,
      text: live[name]!.content,
    })),
    overall: { top: overall.top.map(reelView), bottom: overall.bottom.map(reelView) },
    byKind,
    lastChange: beforeAfterNote,
  })
  let reply: Awaited<ReturnType<LlmClient['generate']>>
  try {
    reply = await deps.llm.generate({ system: analyst, user })
  } catch (err) {
    // The error text can echo the request, so only its name is logged.
    log.warn({ errName: err instanceof Error ? err.name : typeof err }, 'learning model call failed')
    return save({ ...counts, status: 'failed', error: 'model_call_failed', reels: reelsNote })
  }
  const costUsd = claudeCostUsd(deps.model, reply.usage)
  await store.recordSpend({
    category: 'llm',
    units: reply.usage.inputTokens + reply.usage.outputTokens,
    costUsd,
    meta: { pipeline: 'learning', model: deps.model, role: 'analyst' },
  })
  const parsed = modelOutputSchema.safeParse(parseModelJson(reply.text))
  if (!parsed.success) {
    log.warn({ issues: parsed.error.issues.length }, 'learning model output unreadable')
    return save({
      ...counts,
      costUsd,
      status: 'failed',
      error: 'bad_model_output',
      reels: reelsNote,
    })
  }
  const dropped: { promptName: string; reason: string }[] = []
  const suggestions: NewSuggestion[] = []
  for (const s of parsed.data.suggestions) {
    const target = live[s.promptName]
    const check = checkSuggestion(s, target, allowed)
    if (!check.ok || !target) {
      dropped.push({ promptName: s.promptName, reason: check.ok ? 'not_allowed' : check.reason })
      continue
    }
    suggestions.push({
      promptName: s.promptName,
      baseVersion: target.version,
      baseSha256: target.sha256,
      content: s.newContent,
      why: s.why,
      patternRefs: s.patternRefs,
    })
  }
  return save(
    {
      ...counts,
      costUsd,
      status: 'ok',
      patterns: parsed.data.patterns,
      reels: reelsNote,
      dropped,
    },
    suggestions,
  )
}

/** Latest done render per posted reel: the render whose video the post carries. */
export function createLearningStore(db: Database, log: Logger): LearningStore {
  return {
    async getLastRunAt() {
      const at = await getSetting(db, SETTINGS.learningLastRunAt, log)
      return at ? new Date(at) : null
    },
    isRunRequested: () => getSetting(db, SETTINGS.learningRunRequested, log),
    async markRun(at) {
      await setSetting(db, SETTINGS.learningLastRunAt, at.toISOString(), log)
      await setSetting(db, SETTINGS.learningRunRequested, false, log)
    },
    async liveMethod() {
      const name = await getSetting(db, SETTINGS.craftProfileName, log)
      const row = await db
        .selectFrom('craft_profile')
        .select(sql<string | null>`config -> 'script' ->> 'method'`.as('method'))
        .where('name', '=', name)
        .where('status', '=', 'active')
        .executeTakeFirst()
      if (!row) return null
      return row.method ?? 'lesson'
    },
    async loadReels(since) {
      const rows = await db
        .selectFrom('instagram_post as p')
        .innerJoin('item as i', 'i.id', 'p.item_id')
        .innerJoin('render as r', (j) =>
          j.onRef('r.video_key', '=', 'p.video_key').on('r.status', '=', 'done'),
        )
        .select([
          'p.id as post_id',
          'p.item_id',
          'i.title',
          'i.kind',
          'p.posted_at',
          'p.view_count',
          'p.views_3d',
          'p.reach',
          'p.shares',
          'p.saves',
          'p.permalink',
          'r.pipeline_meta',
        ])
        .where('p.status', '=', 'posted')
        .where('p.posted_at', '>=', since)
        .where('p.view_count', 'is not', null)
        .where(sql<boolean>`r.pipeline_meta ->> 'pipeline' = 'studio-craft'`)
        .execute()
      return rows.map((r) => {
        const meta = (r.pipeline_meta ?? {}) as {
          traceKey?: unknown
          prompts?: unknown
          profile?: unknown
        }
        const prompts: PromptUse[] = Array.isArray(meta.prompts)
          ? meta.prompts.flatMap((p: { name?: unknown; version?: unknown }) =>
              typeof p?.name === 'string' &&
              p.name.startsWith('studio.') &&
              typeof p.version === 'number'
                ? [{ name: p.name, version: p.version }]
                : [],
            )
          : []
        return {
          postId: r.post_id,
          itemId: r.item_id,
          title: r.title,
          kind: r.kind,
          postedAt: r.posted_at as Date,
          views: r.view_count ?? 0,
          views3d: r.views_3d,
          reach: r.reach,
          shares: r.shares,
          saves: r.saves,
          permalink: r.permalink,
          traceKey: typeof meta.traceKey === 'string' ? meta.traceKey : null,
          profile: typeof meta.profile === 'string' ? meta.profile : null,
          prompts,
        }
      })
    },
    async livePrompts(names) {
      if (names.length === 0) return {}
      const rows = await db
        .selectFrom('studio_prompt')
        .select(['name', 'version', 'content', 'sha256'])
        .distinctOn('name')
        .where('name', 'in', [...names])
        .orderBy('name')
        .orderBy('version', 'desc')
        .execute()
      return Object.fromEntries(rows.map((r) => [r.name, r]))
    },
    async analystPrompt() {
      const row = await db
        .selectFrom('studio_prompt')
        .select('content')
        .where('name', '=', ANALYST_PROMPT_NAME)
        .orderBy('version', 'desc')
        .limit(1)
        .executeTakeFirst()
      return row?.content ?? null
    },
    latestApproved: () => latestApprovedSuggestion(db),
    async saveReport(report, suggestions) {
      const id = await insertLearningReport(db, report)
      await insertSuggestions(db, id, suggestions)
      return id
    },
    recordSpend: (spend) => recordSpend(db, spend, log),
  }
}
