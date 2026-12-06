import {
  announceReel,
  createDb,
  createLogger,
  errorFields,
  getSetting,
  loadDirectorConfig,
  recordSpend,
  resolveCraftProfile,
  SETTINGS,
  sendAlert,
  transitionItem,
  type AlertInput,
  type Logger,
  type ReelScript,
} from '@reelset/core'
import { loadRetentionDays, runMaintenance } from './cron'
import { createBoxFetcher, parseBoxUrls } from './box-fetcher'
import { sampleBoxes } from './box-health'
import { DEFAULT_MEDIA_BASE_URL } from './constants'
import { processRenderJob, type JobResult } from './consumer'
import { pickBroll } from './pexels'
import { createStudioClient, studioConfigured } from './studio-client'
import type { Env } from './env'
import { handleParsePaper } from './paper-route'
import { IG_RUN_QUEUE, handleIgRoute, matchIgRoute, type IgRunMessage } from './instagram/routes'
import { igConfigured, withIgDeps } from './instagram/wire'
import { DOWNLOAD_PREFIX, handleDownload } from './download'
import { runInstagramQueue } from './instagram/service'
import { refreshOfficialToken } from './instagram/official-service'
import { syncInstagramStats } from './instagram/stats-sync'
import { createAutoPostDeps, queueAutoInstagramPosts } from './instagram/auto'
import { handleTranscript, handleYoutubeSearch, matchRoute } from './routes'
import {
  createBoxSampleStore,
  createMaintenanceStore,
  createRenderStore,
  type ItemForRender,
} from './store'
import { loadTtsConfig } from './tts-config'

const INTERNAL_HOST = 'render.internal'

function makeLogger(env: Env): Logger {
  return createLogger({ app: 'render', level: (env.LOG_LEVEL as Logger['level']) ?? 'info' })
}

// One queue run per batch: a run does at most one post, and several pokes coalesce into it.
async function runInstagramBatch(
  env: Env,
  batch: MessageBatch<IgRunMessage>,
  log: Logger,
): Promise<void> {
  const reasons = batch.messages.map((m) => m.body?.reason ?? 'unknown')
  if (!igConfigured(env)) {
    log.warn({ reasons }, 'instagram run skipped: secrets not configured')
    batch.ackAll()
    return
  }
  const container = boxFor(env, log)
  try {
    const outcome = await withIgDeps(env, container, log, runInstagramQueue)
    log.info({ reasons, outcome }, 'instagram queue run done')
  } catch (err) {
    log.error({ reasons, ...errorFields(err) }, 'instagram queue run failed')
  }
  batch.ackAll()
}

function boxFor(env: Env, log: Logger) {
  return createBoxFetcher({
    baseUrls: parseBoxUrls(env.BOX_URLS),
    token: env.RENDER_BOX_TOKEN ?? '',
    log,
  })
}

async function applyJobResult(
  env: Env,
  message: Message<unknown>,
  result: JobResult,
  log: Logger,
): Promise<void> {
  if (result.action === 'ack') return message.ack()
  if (result.action === 'retry') return message.retry({ delaySeconds: result.delaySeconds })
  if (result.action === 'dead_letter') return message.retry()
  try {
    await env.RENDER_JOBS.send(result.message, { delaySeconds: result.delaySeconds })
    message.ack()
  } catch (err) {
    log.error(errorFields(err), 'could not re-enqueue deferred job, retrying delivery')
    message.retry({ delaySeconds: result.delaySeconds })
  }
}

export default {
  async fetch(request, env, ctx): Promise<Response> {
    const url = new URL(request.url)
    if (url.pathname.startsWith(DOWNLOAD_PREFIX)) {
      return handleDownload(request, env.MEDIA, makeLogger(env).child({ route: 'download' }))
    }
    const igRoute = matchIgRoute(request.method, url.pathname)
    if (igRoute !== 'not_found') {
      const log = makeLogger(env).child({ route: `ig/${igRoute}` })
      const container = boxFor(env, log)
      return handleIgRoute(igRoute, request, {
        token: env.IG_ADMIN_TOKEN,
        withDeps: (fn) => withIgDeps(env, container, log, fn),
        enqueueRun: async (message) => {
          await env.IG_RUN.send(message)
        },
        log,
      })
    }
    const route = matchRoute(request.method, url.pathname)
    if (route === 'not_found' || url.hostname !== INTERNAL_HOST) {
      return new Response('not found', { status: 404 })
    }
    const log = makeLogger(env).child({ route })
    const container = boxFor(env, log)
    if (route === 'parse_paper') {
      return handleParsePaper(request, {
        media: env.MEDIA,
        publicBase: (env.MEDIA_PUBLIC_BASE_URL ?? DEFAULT_MEDIA_BASE_URL).replace(/\/$/, ''),
        container,
        log,
      })
    }
    return route === 'transcript'
      ? handleTranscript(request, container, log)
      : handleYoutubeSearch(request, container, log)
  },

  async queue(batch, env): Promise<void> {
    const log = makeLogger(env).child({ queue: batch.queue })
    if (batch.queue === IG_RUN_QUEUE) {
      await runInstagramBatch(env, batch as MessageBatch<IgRunMessage>, log)
      return
    }
    const { db, close } = createDb({
      connectionString: env.HYPERDRIVE.connectionString,
      log,
      max: 1,
    })
    try {
      const tts = await loadTtsConfig(db, env, log)
      const deps = {
        store: createRenderStore(db, log),
        box: boxFor(env, log),
        media: env.MEDIA,
        traces: env.TRACES,
        transition: async (input: Parameters<typeof transitionItem>[1]) => {
          await transitionItem(db, input, log)
          if (input.to === 'rendered' || input.to === 'failed') {
            await db
              .updateTable('item')
              .set({ priority_at: null })
              .where('id', '=', input.itemId)
              .where('priority_at', 'is not', null)
              .execute()
          }
          if (input.to === 'rendered') await announceReel(db, input.itemId, log)
        },
        spend: (input: Parameters<typeof recordSpend>[1]) => recordSpend(db, input, log),
        ...tts,
        director: () => loadDirectorConfig(db, log),
        alert: (input: AlertInput) => sendAlert(db, env.ALERT_WEBHOOK_URL, input, log),
        craft: {
          client: studioConfigured(env) ? createStudioClient(env, log) : null,
          settings: async () => ({
            reelPipeline: await getSetting(db, SETTINGS.reelPipeline, log),
            craftProfileName: await getSetting(db, SETTINGS.craftProfileName, log),
            studioDailySpendCapUsd: await getSetting(db, SETTINGS.studioDailySpendCapUsd, log),
          }),
          resolveProfile: (name: string) => resolveCraftProfile(db, name, log),
        },
        broll: env.PEXELS_API_KEY
          ? (script: ReelScript, item: ItemForRender) =>
              pickBroll(
                {
                  apiKey: env.PEXELS_API_KEY!,
                  fetch: (url, init) => fetch(url, init),
                  cache: env.MEDIA,
                  log,
                },
                script.beats,
                { source: item.source, title: item.title },
              )
          : undefined,
        log,
      }
      await Promise.all(
        batch.messages.map(async (message) => {
          const result = await processRenderJob(deps, message.body, message.attempts)
          await applyJobResult(env, message, result, log)
        }),
      )
    } finally {
      await close()
    }
  },

  async scheduled(controller, env, ctx): Promise<void> {
    const log = makeLogger(env).child({ cron: controller.cron })
    const { db, close } = createDb({
      connectionString: env.HYPERDRIVE.connectionString,
      log,
      max: 1,
    })
    if (igConfigured(env)) {
      ctx.waitUntil(
        (async () => {
          const { db: igDb, close: closeIg } = createDb({
            connectionString: env.HYPERDRIVE.connectionString,
            log,
            max: 1,
          })
          try {
            await queueAutoInstagramPosts(createAutoPostDeps(igDb, log), log)
          } catch (err) {
            log.error(errorFields(err), 'instagram auto post failed')
          } finally {
            await closeIg()
          }
          try {
            const refresh = await withIgDeps(env, boxFor(env, log), log, refreshOfficialToken)
            if (refresh !== 'no_token' && refresh !== 'not_due')
              log.info({ refresh }, 'instagram access token refresh ran')
          } catch (err) {
            log.error(errorFields(err), 'instagram access token refresh crashed')
          }
          await env.IG_RUN.send({ reason: 'cron' })
          // After the queue run is handed off, so a slow or failing stats sync never delays a post.
          try {
            const stats = await withIgDeps(env, boxFor(env, log), log, syncInstagramStats)
            if (stats.ran) log.info({ stats }, 'instagram stats sync ran')
          } catch (err) {
            log.error(errorFields(err), 'instagram stats sync failed')
          }
        })().catch((err) => log.error(errorFields(err), 'instagram queue run enqueue failed')),
      )
    }
    ctx.waitUntil(
      (async () => {
        const { db: sampleDb, close: closeSample } = createDb({
          connectionString: env.HYPERDRIVE.connectionString,
          log,
          max: 1,
        })
        try {
          await sampleBoxes({
            urls: parseBoxUrls(env.BOX_URLS),
            studioUrl: env.STUDIO_BOX_URL?.trim() || undefined,
            store: createBoxSampleStore(sampleDb),
            log,
          })
        } finally {
          await closeSample()
        }
      })().catch((err) => log.error(errorFields(err), 'box health sampling failed')),
    )
    ctx.waitUntil(
      (async () => {
        const upgradeEnabled = await getSetting(db, SETTINGS.renderUpgradeEnabled, log)
        return runMaintenance({
          store: createMaintenanceStore(db, log),
          media: env.MEDIA,
          alert: (input) => sendAlert(db, env.ALERT_WEBHOOK_URL, input, log),
          retentionDays: () => loadRetentionDays(db, log),
          upgrade: upgradeEnabled
            ? {
                voice: (await loadTtsConfig(db, env, log)).voice,
                send: async (itemIds) => {
                  await env.RENDER_JOBS.sendBatch(itemIds.map((itemId) => ({ body: { itemId } })))
                },
              }
            : undefined,
          log,
        })
      })().finally(close),
    )
  },
} satisfies ExportedHandler<Env>
