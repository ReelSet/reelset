import {
  SETTINGS,
  decideSuggestion,
  getLearningReport,
  getStudioPrompt,
  listLearningReports,
  rollbackSuggestion,
  setSetting,
  type Database,
  type LearningReportRow,
  type Logger,
  type SuggestionRow,
} from '@reelset/core'
import { reelPath } from '@/lib/reel-url'
import type { CommandResult } from './commands'

export type DiffLine = { op: 'same' | 'add' | 'del'; text: string }

/** Line diff by longest common subsequence; prompts are a few hundred lines at most. */
export function lineDiff(before: string, after: string): DiffLine[] {
  const a = before === '' ? [] : before.split('\n')
  const b = after === '' ? [] : after.split('\n')
  const lcs: number[][] = Array.from({ length: a.length + 1 }, () => Array(b.length + 1).fill(0))
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      lcs[i]![j] =
        a[i] === b[j] ? lcs[i + 1]![j + 1]! + 1 : Math.max(lcs[i + 1]![j]!, lcs[i]![j + 1]!)
    }
  }
  const out: DiffLine[] = []
  let i = 0
  let j = 0
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      out.push({ op: 'same', text: a[i]! })
      i++
      j++
    } else if (lcs[i + 1]![j]! >= lcs[i]![j + 1]!) {
      out.push({ op: 'del', text: a[i++]! })
    } else {
      out.push({ op: 'add', text: b[j++]! })
    }
  }
  while (i < a.length) out.push({ op: 'del', text: a[i++]! })
  while (j < b.length) out.push({ op: 'add', text: b[j++]! })
  return out
}

type StoredReel = {
  postId?: string
  itemId: string
  title: string
  kind: string
  views: number
  permalink?: string | null
}
export type ReelLink = StoredReel & { href: string }

export type SuggestionView = SuggestionRow & { diff: DiffLine[] }

export type LearningReportView = Omit<LearningReportRow, 'suggestions' | 'reels'> & {
  reels: { top: ReelLink[]; bottom: ReelLink[]; kinds: string[] }
  suggestions: SuggestionView[]
}

function links(list: unknown): ReelLink[] {
  if (!Array.isArray(list)) return []
  return (list as StoredReel[]).map((r) => ({
    ...r,
    href: reelPath({ id: r.itemId, title: r.title }),
  }))
}

/** Admin only: the base text is loaded just for the prompts a suggestion would change. */
export async function learningReportView(
  db: Database,
  id: string,
): Promise<LearningReportView | null> {
  const report = await getLearningReport(db, id)
  if (!report) return null
  const stored = (report.reels ?? {}) as { top?: unknown; bottom?: unknown; kinds?: unknown }
  const suggestions = await Promise.all(
    report.suggestions.map(async (s) => {
      const base = await getStudioPrompt(db, s.promptName, s.baseVersion)
      return { ...s, diff: lineDiff(base?.content ?? '', s.content) }
    }),
  )
  return {
    ...report,
    reels: {
      top: links(stored.top),
      bottom: links(stored.bottom),
      kinds: Array.isArray(stored.kinds) ? (stored.kinds as string[]) : [],
    },
    suggestions,
  }
}

export { listLearningReports }

export async function requestLearningRun(db: Database, log: Logger): Promise<CommandResult> {
  await setSetting(db, SETTINGS.learningRunRequested, true, log)
  log.info('learning run requested')
  return { ok: true, message: 'Queued: the analysis runs at the next hourly tick' }
}

export async function decideLearningSuggestion(
  db: Database,
  input: { id: unknown; decision: 'approve' | 'reject'; by: string },
  log: Logger,
): Promise<CommandResult> {
  if (typeof input.id !== 'string' || !input.id) return { ok: false, message: 'Missing suggestion' }
  return decideSuggestion(db, { id: input.id, decision: input.decision, by: input.by }, log)
}

export async function rollbackLearningSuggestion(
  db: Database,
  input: { id: unknown; by: string },
  log: Logger,
): Promise<CommandResult> {
  if (typeof input.id !== 'string' || !input.id) return { ok: false, message: 'Missing suggestion' }
  return rollbackSuggestion(db, { id: input.id, by: input.by }, log)
}
