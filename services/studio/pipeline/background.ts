import { createHash } from 'node:crypto'
import type { Logger } from 'pino'
import type { ResearchFn } from './deps'
import type { TeachingPlan } from './shared'

export type Background = {
  documents: { url: string; title: string; text: string }[]
  queries: string[]
}

export const MAX_QUERIES = 8
const MAX_QUERY_CHARS = 200
const MAX_TOPIC_CHARS = 200
export const MAX_USD = 0.05
const PLACEHOLDER_URL = 'https://studio.invalid/background'

export const clamp = (value: number, min: number, max: number): number =>
  Math.min(max, Math.max(min, value))

export function cleanQueries(raw: unknown): string[] {
  if (!Array.isArray(raw)) throw new Error('the plan has no conceptQueries list')
  const seen = new Set<string>()
  const out: string[] = []
  for (const entry of raw) {
    if (typeof entry !== 'string') continue
    const query = entry.replace(/\s+/g, ' ').trim().slice(0, MAX_QUERY_CHARS).trim()
    if (!query || seen.has(query.toLowerCase())) continue
    seen.add(query.toLowerCase())
    out.push(query)
  }
  if (out.length === 0) throw new Error('the plan has no conceptQueries to research')
  return out.slice(0, MAX_QUERIES)
}

/**
 * The service keeps a search hit only if it shares a word (4+ letters) with the request title, and
 * reads at most 200 chars of it. The news headline would drop explainers that never name the story,
 * so the title is the distinct concept words of the queries.
 */
export function topicTitle(queries: string[]): string {
  const seen = new Set<string>()
  const out: string[] = []
  let length = 0
  for (const word of queries
    .join(' ')
    .toLowerCase()
    .match(/[\p{L}\p{N}]{4,}/gu) ?? []) {
    if (seen.has(word)) continue
    seen.add(word)
    if (length + word.length + 1 > MAX_TOPIC_CHARS) break
    out.push(word)
    length += word.length + 1
  }
  return out.join(' ')
}

export type BackgroundOptions = { maxPages: number; dumpChars: number }

export type BackgroundRun = {
  background: Background
  /** False when the research function declined to run (the Lab offline mode). */
  ran: boolean
  warnings: string[]
  costUsd: number
  jobId: string
  itemId: string
  budget: { maxUsd: number; maxSearches: number; maxPages: number; targetChars: number }
}

export async function runBackground(
  deps: { research: ResearchFn; log: Logger },
  input: { plan: Pick<TeachingPlan, 'conceptQueries'>; item?: { itemId?: string; canonicalUrl?: string } | null },
  opts: BackgroundOptions,
): Promise<BackgroundRun> {
  const { item } = input
  const queries = cleanQueries(input.plan.conceptQueries)
  const budget = {
    maxUsd: MAX_USD,
    maxSearches: queries.length,
    maxPages: clamp(Math.round(opts.maxPages), 0, 20),
    targetChars: clamp(Math.round(opts.dumpChars), 10000, 300000),
  }
  const title = topicTitle(queries)
  const itemId =
    item?.itemId ||
    `studio-${createHash('sha256').update(queries.join('|')).digest('hex').slice(0, 12)}`
  const log = deps.log.child({ stage: 'studio.background', itemId })
  log.info({ queries: queries.length, ...budget }, 'background start')

  const reply = await deps.research({
    itemId,
    title,
    canonicalUrl: item?.canonicalUrl || PLACEHOLDER_URL,
    queries,
    budget,
  })
  if (!reply) {
    log.info({}, 'background not run')
    return {
      background: { documents: [], queries },
      ran: false,
      warnings: [],
      costUsd: 0,
      jobId: '',
      itemId,
      budget,
    }
  }

  const documents = reply.documents.map((d) => ({ url: d.url, title: d.title, text: d.text }))
  log.info(
    {
      researchJobId: reply.jobId,
      documents: documents.length,
      warnings: reply.warnings.length,
      costUsd: reply.costUsd,
    },
    'background done',
  )
  const warnings = [...reply.warnings]
  if (documents.length === 0) {
    warnings.push('no documents came back, so the fact stage will have no concept facts to verify')
  }
  return {
    background: { documents, queries },
    ran: true,
    warnings,
    costUsd: reply.costUsd,
    jobId: reply.jobId,
    itemId,
    budget,
  }
}
