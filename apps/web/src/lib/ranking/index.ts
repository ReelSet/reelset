import { elapsedMs, errorFields, type Database, type Logger } from '@reelset/core'
import type { CreditsDto } from '@/lib/api-types'
import { toCreditsDto } from '@/lib/credits'
import { clampLimit, decodeCursor, encodeCursor } from './cursor'
import { rankCandidates } from './scoring'
import {
  hydrateQuery,
  loadCandidates,
  loadFeedMinTemplate,
  loadProfileSignals,
  type FeedRow,
} from './sql'

export type RankedItem = {
  id: string
  title: string
  tldr: string | null
  topics: string[]
  kind: string
  canonicalUrl: string
  score: number
  publishedAt: string
  videoKey: string
  posterKey: string | null
  thumbKey: string | null
  durationMs: number | null
  likeCount: number
  liked: boolean
  saved: boolean
  mentions: { source: string; score: number | null; url: string }[]
  credits: CreditsDto | null
}

export type RankFeedParams = {
  profileId: string | null
  cursor: string | null
  limit: number
  labels?: readonly string[]
  source?: string | null
  /** Shared with getFeedItem when one request needs both, so the setting is read once. */
  minTemplate?: Promise<number>
  log?: Logger
}

export type RankedFeed = { items: RankedItem[]; nextCursor: string | null }

// Row filter backing the SQL: a row without a video key can never be shown in the feed.
export function toRankedItem(row: FeedRow): RankedItem | null {
  if (!row.video_key) return null
  return {
    id: row.id,
    title: row.title,
    tldr: row.tldr,
    topics: row.topics,
    kind: row.kind,
    canonicalUrl: row.canonical_url,
    score: row.score,
    publishedAt: new Date(row.published_at).toISOString(),
    videoKey: row.video_key,
    posterKey: row.poster_key,
    thumbKey: row.thumb_key,
    durationMs: row.video_duration_ms,
    likeCount: Number(row.like_count ?? 0),
    liked: Boolean(row.liked),
    saved: Boolean(row.saved),
    mentions: row.mentions,
    credits: toCreditsDto(row.credits),
  }
}

export function orderRows(rows: FeedRow[], ids: string[]): FeedRow[] {
  const byId = new Map(rows.map((row) => [row.id, row]))
  return ids.flatMap((id) => {
    const row = byId.get(id)
    return row ? [row] : []
  })
}

export async function rankFeed(db: Database, params: RankFeedParams): Promise<RankedFeed> {
  const started = performance.now()
  const limit = clampLimit(params.limit)
  const log = params.log?.child({ fn: 'rankFeed', profileId: params.profileId })
  const cursor = decodeCursor(params.cursor)
  if (params.cursor && !cursor) log?.warn('invalid feed cursor ignored, serving first page')

  const asOf = cursor?.asOf ?? new Date().toISOString()
  const offset = cursor?.offset ?? 0

  try {
    const [profile, minTemplate] = await Promise.all([
      params.profileId
        ? loadProfileSignals(db, params.profileId)
        : { signalCount: 0, topics: [], sources: [] },
      params.minTemplate ?? loadFeedMinTemplate(db, log),
    ])
    const candidates = await loadCandidates(db, {
      profileId: params.profileId,
      asOf,
      minTemplate,
      sources: params.source ? [params.source] : params.labels?.length ? [] : profile.sources,
      labels: params.labels,
    })
    const ranked = rankCandidates(candidates, {
      asOf: new Date(asOf),
      signalCount: profile.signalCount,
      profileTopics: profile.topics,
    })

    const pageIds = ranked.slice(offset, offset + limit)
    const nextCursor =
      offset + limit < ranked.length ? encodeCursor({ asOf, offset: offset + limit }) : null

    const rows = pageIds.length
      ? await hydrateQuery(db, {
          profileId: params.profileId,
          itemIds: pageIds,
          minTemplate,
        }).execute()
      : []
    const items = orderRows(rows, pageIds).flatMap((row) => {
      const item = toRankedItem(row)
      if (!item) log?.warn({ itemId: row.id }, 'feed row without video key dropped')
      return item ? [item] : []
    })
    log?.debug(
      {
        count: items.length,
        offset,
        pool: candidates.length,
        minTemplate,
        personalized: profile.signalCount,
        hasMore: nextCursor !== null,
        durationMs: elapsedMs(started),
      },
      'feed page ranked',
    )
    return { items, nextCursor }
  } catch (err) {
    log?.error(errorFields(err), 'feed query failed')
    throw err
  }
}

export async function getFeedItem(
  db: Database,
  params: {
    itemId: string
    profileId: string | null
    minTemplate?: Promise<number>
    log?: Logger
  },
): Promise<RankedItem | null> {
  const log = params.log?.child({ fn: 'getFeedItem', itemId: params.itemId })
  const rows = await hydrateQuery(db, {
    profileId: params.profileId,
    itemIds: [params.itemId],
    minTemplate: await (params.minTemplate ?? loadFeedMinTemplate(db, log)),
  }).execute()
  const row = rows[0]
  const item = row ? toRankedItem(row) : null
  log?.debug({ found: item !== null }, 'single feed item lookup')
  return item
}
