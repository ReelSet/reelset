import { sql } from 'kysely'
import {
  SETTINGS,
  getSetting,
  parseItemImages,
  type DirectorMeta,
  type Database,
  type ItemImage,
  type ItemKind,
  type ItemStatus,
  type Logger,
  type RenderStatus,
  type Source,
} from '@reelset/core'
import {
  CRAFT_ATTEMPT_ROW_LIMIT,
  MAX_RETRIES,
  ORPHAN_CURSOR_SETTING_KEY,
  UPGRADE_MAX_ATTEMPTS,
  UPGRADE_SENT_SETTING_KEY,
} from './constants'
import { RETRYABLE_FAILURE_CODES } from './errors'
import { buildFacts, type ItemFacts } from './facts'
import { parseDemo, type ItemDemo } from './demo'
import { primarySource, sourceLabel } from './plan'
import type { CraftAttemptRow } from './alerts'
import type { BoxSampleStore } from './box-health'
import { endSources } from './end-sources'

export type ItemForRender = {
  id: string
  title: string
  /** repo, video, article or discussion; picks the writer's guidance block on the studio box. */
  kind?: ItemKind | null
  status: ItemStatus
  script: unknown
  /** Ingest's summary; craft sends it to the box with the script hook. */
  tldr?: string | null
  contentHash: string | null
  promptVersion: string | null
  sourceLabel: string
  source: Source | null
  canonicalUrl: string
  mentionUrl: string | null
  images: ItemImage[]
  demo?: ItemDemo
  facts: ItemFacts
  sources: string[]
  mentions: ItemMentionLink[]
  /** The article or transcript text ingest saved, top mention first, in reading order. */
  storyChunks?: string[]
}

export type ItemMentionLink = { source: Source; url: string | null; title: string | null }

export type RenderRow = {
  id: string
  status: RenderStatus
  videoKey: string | null
  posterKey: string | null
  /** Set by markRendering; craft check-ins leave it alone, so it is when the job went to the box. */
  startedAt?: Date | null
  error?: string | null
  /** Craft attempts and waits; null for classic rows. */
  pipelineMeta?: unknown
}

/** Newest done render of an item; a null pipeline is a classic render. */
export type LatestRender = { pipeline: string | null }

export type RenderDone = {
  videoKey: string
  posterKey: string
  thumbKey?: string | null
  bytes: number
  videoDurationMs: number
  renderMs: number
  credits?: unknown[]
  box?: string
  director?: DirectorMeta
  /** Only for non-classic versions; classic rows never write these columns. */
  pipeline?: string
  pipelineMeta?: Record<string, unknown>
}

export interface RenderStore {
  loadItem(itemId: string): Promise<ItemForRender | null>
  ensureRender(
    itemId: string,
    renderKey: string,
    templateVersion?: number,
    pipeline?: string,
  ): Promise<RenderRow>
  /** `countAttempt` false for a redelivery that only checks on a render the box is still doing. */
  markRendering(renderKey: string, countAttempt?: boolean): Promise<void>
  markDone(renderKey: string, done: RenderDone): Promise<void>
  markFailed(renderKey: string, error: string): Promise<void>
  markRetryPending(renderKey: string): Promise<void>
  /** Whether another item with a queue-jump flag is waiting for its render. */
  hasWaitingPriority(exceptItemId: string, since: Date): Promise<boolean>
  latestDoneRender(itemId: string): Promise<LatestRender | null>
  /** Estimated studio-craft LLM spend since 00:00 UTC, from the spend rows the worker wrote. */
  studioSpentTodayUsd(): Promise<number>
  /** The last craft attempt failed: the row stays failed, with every attempt in its meta. */
  markExhausted(renderKey: string, error: string, meta: Record<string, unknown>): Promise<void>
  /** A craft attempt failed and another follows: back to queued, the history kept in the meta. */
  markAttemptRetry(renderKey: string, meta: Record<string, unknown>): Promise<void>
  /** A failed craft row starts a fresh sequence of attempts: queued, no error, attempts zero. */
  restartRender(renderKey: string, meta: Record<string, unknown>): Promise<void>
  /** A craft job that cannot start yet: queued, with why and until when, so nothing reaps it. */
  markWaiting(renderKey: string, waiting: RenderWaiting): Promise<void>
}

export type RenderWaiting = { reason: string; until: Date }

export type StuckRender = { renderId: string; itemId: string }
export type ExpiredRender = {
  id: string
  videoKey: string | null
  posterKey: string | null
  thumbKey: string | null
}

export type UpgradeSent = { id: string; at: number }
export type UpgradeCandidate = {
  id: string
  contentHash: string
  promptVersion: string
  score: number
  publishedAt: Date
  bestTemplate: number
  /** Pipeline of the newest done render: null or 'classic' is upgradeable, anything else is not. */
  latestPipeline?: string | null
}

export interface MaintenanceStore {
  /** `studioCutoff` applies to craft renders, which have their own, shorter limit. */
  failStuckRenders(cutoff: Date, studioCutoff?: Date): Promise<StuckRender[]>
  doneKeys(keys: readonly string[]): Promise<Set<string>>
  expiredRenders(cutoff: Date, limit: number): Promise<ExpiredRender[]>
  clearRenderKeys(ids: readonly string[]): Promise<void>
  renderCountsSince(since: Date): Promise<{ total: number; failed: number }>
  /** Craft renders touched since `since`: attempt history lives in their meta. */
  craftAttemptsSince(since: Date): Promise<CraftAttemptRow[]>
  deadLetteredSince(since: Date): Promise<number>
  renderedForUpgrade(limit: number): Promise<UpgradeCandidate[]>
  existingRenderKeys(keys: readonly string[]): Promise<Set<string>>
  feedMinTemplate(): Promise<number>
  activeRenderCount(): Promise<number>
  pendingNewItemCount(): Promise<number>
  getUpgradeSent(): Promise<UpgradeSent[]>
  setUpgradeSent(sent: UpgradeSent[]): Promise<void>
  getOrphanCursor(): Promise<string | null>
  setOrphanCursor(cursor: string | null): Promise<void>
  pruneBoxSamples(before: Date): Promise<number>
}

const STORY_CHUNK_LIMIT = 80

export function createRenderStore(db: Database, log: Logger): RenderStore {
  return {
    async loadItem(itemId) {
      const item = await db
        .selectFrom('item')
        .select([
          'id',
          'title',
          'kind',
          'status',
          'script',
          'tldr',
          'content_hash',
          'prompt_version',
          'canonical_url',
          'images',
          'demo',
        ])
        .where('id', '=', itemId)
        .executeTakeFirst()
      if (!item) return null
      const mentions = await db
        .selectFrom('mention')
        .select([
          'source',
          'url',
          'title',
          'author',
          'score',
          'num_comments',
          'body',
          sql<unknown>`raw -> 'facts'`.as('raw_facts'),
        ])
        .where('item_id', '=', itemId)
        .orderBy(sql`score desc nulls last`)
        .limit(12)
        .execute()
      const chunks = await db
        .selectFrom('evidence_chunk as c')
        .innerJoin('mention as m', 'm.id', 'c.mention_id')
        .select(['c.text'])
        .where('c.item_id', '=', itemId)
        .orderBy(sql`m.score desc nulls last`)
        .orderBy('m.id')
        .orderBy('c.chunk_index')
        .limit(STORY_CHUNK_LIMIT)
        .execute()
      const mention = mentions[0]
      const source = primarySource((mention?.source ?? null) as Source | null, item.canonical_url)
      return {
        id: item.id,
        title: item.title,
        kind: item.kind,
        status: item.status,
        script: item.script,
        tldr: item.tldr,
        contentHash: item.content_hash,
        promptVersion: item.prompt_version,
        sourceLabel: sourceLabel(source),
        source,
        canonicalUrl: item.canonical_url,
        mentionUrl: mention?.url ?? null,
        images: parseItemImages(item.images),
        demo: parseDemo(item.demo, item.canonical_url),
        sources: endSources({ source, canonicalUrl: item.canonical_url, mentions }),
        storyChunks: chunks.map((c) => c.text),
        mentions: mentions.map((m) => ({
          source: m.source as Source,
          url: m.url,
          title: m.title,
        })),
        facts: buildFacts(
          mentions.map((m) => ({
            source: m.source as Source,
            url: m.url,
            title: m.title,
            author: m.author,
            score: m.score,
            numComments: m.num_comments,
            raw: { facts: m.raw_facts },
            body: m.body,
          })),
          item.canonical_url,
        ),
      }
    },

    async ensureRender(itemId, renderKey, templateVersion, pipeline) {
      await db
        .insertInto('render')
        .values({
          item_id: itemId,
          render_key: renderKey,
          template_version: templateVersion ?? null,
          ...(pipeline && pipeline !== 'classic' ? { pipeline } : {}),
        })
        .onConflict((oc) => oc.column('render_key').doNothing())
        .execute()
      const row = await db
        .selectFrom('render')
        .select(['id', 'status', 'video_key', 'poster_key', 'started_at', 'error', 'pipeline_meta'])
        .where('render_key', '=', renderKey)
        .executeTakeFirstOrThrow()
      log.debug({ itemId, renderKey, renderStatus: row.status }, 'render row ensured')
      return {
        id: row.id,
        status: row.status,
        videoKey: row.video_key,
        posterKey: row.poster_key,
        startedAt: row.started_at ? new Date(row.started_at) : null,
        error: row.error,
        pipelineMeta: row.pipeline_meta,
      }
    },

    async markRendering(renderKey, countAttempt = true) {
      await db
        .updateTable('render')
        .set({
          status: 'rendering',
          started_at: sql`now()`,
          finished_at: null,
          error: null,
          attempts: countAttempt ? sql`attempts + 1` : sql`attempts`,
        })
        .where('render_key', '=', renderKey)
        .where('status', '!=', 'done')
        .execute()
    },

    async markDone(renderKey, done) {
      await db
        .updateTable('render')
        .set({
          status: 'done',
          video_key: done.videoKey,
          poster_key: done.posterKey,
          thumb_key: done.thumbKey ?? null,
          bytes: done.bytes,
          video_duration_ms: done.videoDurationMs,
          render_ms: done.renderMs,
          credits: done.credits?.length ? JSON.stringify(done.credits) : null,
          box: done.box ?? null,
          director: done.director ? JSON.stringify(done.director) : null,
          ...(done.pipeline ? { pipeline: done.pipeline } : {}),
          ...(done.pipelineMeta ? { pipeline_meta: JSON.stringify(done.pipelineMeta) } : {}),
          error: null,
          finished_at: sql`now()`,
        })
        .where('render_key', '=', renderKey)
        .execute()
    },

    async markExhausted(renderKey, error, meta) {
      await db
        .updateTable('render')
        .set({
          status: 'failed',
          error,
          pipeline_meta: JSON.stringify(meta),
          finished_at: sql`now()`,
        })
        .where('render_key', '=', renderKey)
        .where('status', '!=', 'done')
        .execute()
    },

    async markAttemptRetry(renderKey, meta) {
      await db
        .updateTable('render')
        .set({
          status: 'queued',
          error: null,
          pipeline_meta: JSON.stringify(meta),
          finished_at: sql`now()`,
        })
        .where('render_key', '=', renderKey)
        .where('status', '!=', 'done')
        .execute()
    },

    async restartRender(renderKey, meta) {
      await db
        .updateTable('render')
        .set({
          status: 'queued',
          error: null,
          attempts: 0,
          started_at: null,
          finished_at: null,
          pipeline_meta: JSON.stringify(meta),
        })
        .where('render_key', '=', renderKey)
        .where('status', '!=', 'done')
        .execute()
    },

    async markWaiting(renderKey, waiting) {
      const patch = JSON.stringify({
        waiting: { reason: waiting.reason, until: waiting.until.toISOString() },
      })
      await db
        .updateTable('render')
        .set({
          status: 'queued',
          pipeline_meta: sql`coalesce(pipeline_meta, '{}'::jsonb) || ${patch}::jsonb`,
        })
        .where('render_key', '=', renderKey)
        .where('status', 'in', ['queued', 'rendering'])
        .execute()
    },

    async latestDoneRender(itemId) {
      const row = await db
        .selectFrom('render')
        .select('pipeline')
        .where('item_id', '=', itemId)
        .where('status', '=', 'done')
        .where('video_key', 'is not', null)
        .orderBy(sql`finished_at desc nulls last`)
        .orderBy('created_at', 'desc')
        .limit(1)
        .executeTakeFirst()
      return row ? { pipeline: row.pipeline } : null
    },

    async studioSpentTodayUsd() {
      const row = await db
        .selectFrom('spend_ledger')
        .select(sql<string>`coalesce(sum(cost_usd), 0)`.as('total'))
        .where('day', '=', sql<Date>`(now() at time zone 'utc')::date`)
        .where('category', '=', 'llm')
        .where(sql<boolean>`meta ->> 'pipeline' = 'studio-craft'`)
        .executeTakeFirst()
      return Number(row?.total ?? 0)
    },

    async markRetryPending(renderKey) {
      await db
        .updateTable('render')
        .set({ status: 'queued', finished_at: null })
        .where('render_key', '=', renderKey)
        .where('status', '=', 'rendering')
        .execute()
    },

    async hasWaitingPriority(exceptItemId, since) {
      const row = await db
        .selectFrom('item')
        .select('item.id')
        .where('item.priority_at', 'is not', null)
        .where('item.priority_at', '>', since)
        .where('item.status', 'in', ['embedded', 'voiced'])
        .where('item.id', '!=', exceptItemId)
        .where((eb) =>
          eb.not(
            eb.exists(
              eb
                .selectFrom('render')
                .select('render.id')
                .whereRef('render.item_id', '=', 'item.id')
                .where('render.status', '=', 'done'),
            ),
          ),
        )
        .limit(1)
        .executeTakeFirst()
      return row !== undefined
    },

    async markFailed(renderKey, error) {
      await db
        .updateTable('render')
        .set({ status: 'failed', error, finished_at: sql`now()` })
        .where('render_key', '=', renderKey)
        .where('status', '!=', 'done')
        .execute()
    },
  }
}

export function createMaintenanceStore(db: Database, log: Logger): MaintenanceStore {
  return {
    async failStuckRenders(cutoff, studioCutoff = cutoff) {
      return db.transaction().execute(async (trx) => {
        const failed = await trx
          .updateTable('render')
          .set({ status: 'failed', error: 'stuck_timeout', finished_at: sql`now()` })
          .where('status', '=', 'rendering')
          .where(
            sql<boolean>`started_at < case when coalesce(pipeline, 'classic') = 'classic' then ${cutoff}::timestamptz else ${studioCutoff}::timestamptz end`,
          )
          .returning(['id', 'item_id'])
          .execute()
        const itemIds = [...new Set(failed.map((r) => r.item_id))]
        if (itemIds.length > 0) {
          await trx
            .updateTable('item')
            .set({ queued_at: null, updated_at: sql`now()` })
            .where('id', 'in', itemIds)
            .where('status', 'in', ['embedded', 'voiced'])
            .execute()
        }
        return failed.map((r) => ({ renderId: r.id, itemId: r.item_id }))
      })
    },

    async doneKeys(keys) {
      if (keys.length === 0) return new Set()
      const rows = await db
        .selectFrom('render')
        .select(['video_key', 'poster_key', 'thumb_key'])
        .where('status', '=', 'done')
        .where((eb) =>
          eb.or([
            eb('video_key', 'in', keys),
            eb('poster_key', 'in', keys),
            eb('thumb_key', 'in', keys),
          ]),
        )
        .execute()
      return new Set(
        rows
          .flatMap((r) => [r.video_key, r.poster_key, r.thumb_key])
          .filter((k): k is string => !!k),
      )
    },

    async expiredRenders(cutoff, limit) {
      const rows = await db
        .selectFrom('render')
        .innerJoin('item', 'item.id', 'render.item_id')
        .select(['render.id', 'render.video_key', 'render.poster_key', 'render.thumb_key'])
        .where('render.status', '=', 'done')
        .where((eb) =>
          eb.or([eb('render.video_key', 'is not', null), eb('render.poster_key', 'is not', null)]),
        )
        .where('item.published_at', '<', cutoff)
        // Requested reels are about sources of any age; their videos belong to the requester.
        .where('item.owner_id', 'is', null)
        .limit(limit)
        .execute()
      return rows.map((r) => ({
        id: r.id,
        videoKey: r.video_key,
        posterKey: r.poster_key,
        thumbKey: r.thumb_key,
      }))
    },

    async clearRenderKeys(ids) {
      if (ids.length === 0) return
      await db
        .updateTable('render')
        .set({ video_key: null, poster_key: null, thumb_key: null })
        .where('id', 'in', ids)
        .execute()
    },

    async renderCountsSince(since) {
      const row = await db
        .selectFrom('render')
        .select([
          sql<string>`count(*)`.as('total'),
          sql<string>`count(*) filter (where status = 'failed')`.as('failed'),
        ])
        .where('status', 'in', ['done', 'failed'])
        // A craft attempt that fell back to classic is handled, not a failed reel.
        .where(sql<boolean>`left(coalesce(error, ''), 7) <> 'studio_'`)
        .where('finished_at', '>=', since)
        .executeTakeFirstOrThrow()
      return { total: Number(row.total), failed: Number(row.failed) }
    },

    async craftAttemptsSince(since) {
      const rows = await db
        .selectFrom('render')
        .select(['status', 'error', 'pipeline', 'pipeline_meta', 'finished_at'])
        .where('pipeline', '=', 'studio-craft')
        .where(sql<boolean>`coalesce(finished_at, started_at, created_at) >= ${since}`)
        .orderBy('created_at', 'desc')
        .limit(CRAFT_ATTEMPT_ROW_LIMIT)
        .execute()
      return rows.map((r) => ({
        status: r.status,
        error: r.error,
        pipeline: r.pipeline,
        meta: r.pipeline_meta,
        finishedAt: r.finished_at ? new Date(r.finished_at) : null,
      }))
    },

    async deadLetteredSince(since) {
      const row = await db
        .selectFrom('render')
        .select(sql<string>`count(*)`.as('n'))
        .where('status', '=', 'failed')
        .where('error', '!=', 'stuck_timeout')
        .where(sql<boolean>`left(coalesce(error, ''), 7) <> 'studio_'`)
        .where('attempts', '>', MAX_RETRIES)
        .where('finished_at', '>=', since)
        .executeTakeFirstOrThrow()
      return Number(row.n)
    },

    async renderedForUpgrade(limit) {
      const rows = await db
        .selectFrom('item')
        .select([
          'id',
          'content_hash',
          'prompt_version',
          'score',
          'published_at',
          sql<number>`coalesce((
            select max(r.template_version) from render r
            where r.item_id = item.id and r.status = 'done' and r.video_key is not null
          ), 0)`.as('best_template'),
          sql<string | null>`(
            select r.pipeline from render r
            where r.item_id = item.id and r.status = 'done' and r.video_key is not null
            order by r.finished_at desc nulls last, r.created_at desc limit 1
          )`.as('latest_pipeline'),
        ])
        .where('status', '=', 'rendered')
        .where('content_hash', 'is not', null)
        .where('prompt_version', 'is not', null)
        .where((eb) =>
          eb.exists(
            eb
              .selectFrom('render')
              .select(sql<number>`1`.as('one'))
              .whereRef('render.item_id', '=', 'item.id')
              .where('render.status', '=', 'done')
              .where('render.video_key', 'is not', null),
          ),
        )
        .orderBy('published_at', 'desc')
        .limit(limit)
        .execute()
      return rows.flatMap((r) =>
        r.content_hash && r.prompt_version
          ? [
              {
                id: r.id,
                contentHash: r.content_hash,
                promptVersion: r.prompt_version,
                score: Number(r.score),
                publishedAt: new Date(r.published_at),
                bestTemplate: Number(r.best_template),
                latestPipeline: r.latest_pipeline,
              },
            ]
          : [],
      )
    },

    async feedMinTemplate() {
      return getSetting(db, SETTINGS.feedMinTemplate, log)
    },

    async existingRenderKeys(keys) {
      if (keys.length === 0) return new Set()
      const rows = await db
        .selectFrom('render')
        .select('render_key')
        .where('render_key', 'in', keys)
        .where((eb) =>
          eb.not(
            eb.or([
              eb.and([eb('status', '=', 'failed'), eb('error', '=', 'stale_container_template')]),
              eb.and([
                eb('status', '=', 'failed'),
                eb('error', 'in', RETRYABLE_FAILURE_CODES),
                eb('attempts', '<', UPGRADE_MAX_ATTEMPTS),
              ]),
            ]),
          ),
        )
        .execute()
      return new Set(rows.map((r) => r.render_key))
    },

    async activeRenderCount() {
      const row = await db
        .selectFrom('render')
        .select(sql<string>`count(*)`.as('n'))
        .where('status', '=', 'rendering')
        .executeTakeFirstOrThrow()
      return Number(row.n)
    },

    async pendingNewItemCount() {
      const row = await db
        .selectFrom('item')
        .select(sql<string>`count(*)`.as('n'))
        .where('status', 'in', ['embedded', 'voiced'])
        .executeTakeFirstOrThrow()
      return Number(row.n)
    },

    async getUpgradeSent() {
      const row = await db
        .selectFrom('app_setting')
        .select('value')
        .where('key', '=', UPGRADE_SENT_SETTING_KEY)
        .executeTakeFirst()
      const value = row?.value
      if (!Array.isArray(value)) return []
      return value.flatMap((v) => {
        const e = v as Partial<UpgradeSent> | null
        return typeof e?.id === 'string' && typeof e.at === 'number' ? [{ id: e.id, at: e.at }] : []
      })
    },

    async setUpgradeSent(sent) {
      const value = JSON.stringify(sent)
      await db
        .insertInto('app_setting')
        .values({ key: UPGRADE_SENT_SETTING_KEY, value })
        .onConflict((oc) => oc.column('key').doUpdateSet({ value, updated_at: sql`now()` }))
        .execute()
    },

    async getOrphanCursor() {
      const row = await db
        .selectFrom('app_setting')
        .select('value')
        .where('key', '=', ORPHAN_CURSOR_SETTING_KEY)
        .executeTakeFirst()
      return typeof row?.value === 'string' ? row.value : null
    },

    async setOrphanCursor(cursor) {
      const value = JSON.stringify(cursor)
      await db
        .insertInto('app_setting')
        .values({ key: ORPHAN_CURSOR_SETTING_KEY, value })
        .onConflict((oc) => oc.column('key').doUpdateSet({ value, updated_at: sql`now()` }))
        .execute()
    },

    async pruneBoxSamples(before) {
      const res = await db.deleteFrom('box_sample').where('at', '<', before).executeTakeFirst()
      return Number(res.numDeletedRows)
    },
  }
}

export function createBoxSampleStore(db: Database): BoxSampleStore {
  return {
    async insertBoxSample(row) {
      await db.insertInto('box_sample').values(row).execute()
    },
  }
}
