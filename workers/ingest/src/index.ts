import { createDb, createLogger, errorFields, settleReelRequests, type Logger } from '@reelset/core'
import { GATE_CALL_TIMEOUT_MS, GATE_MAX_OUTPUT_TOKENS, GATE_SDK_RETRIES } from './config'
import { DEFAULT_EMBEDDING_MODEL, type Env, type IngestItemMessage } from './env'
import { createFirecrawlFallback } from './firecrawl'
import { processReelRequests } from './generate/process'
import { hasAnyWatermark } from './ingest/repo'
import { runIngest } from './ingest/run'
import { LEARNING_MODEL, createLearningStore, runLearning } from './learning/run'
import { createClaudeClient } from './pipeline/claude'
import { handleMessage } from './pipeline/consumer'
import type { GateDeps } from './pipeline/gate'
import { MANUAL_JUDGE_PATH, handleManualJudge } from './pipeline/gate-manual'
import { createEmbedder } from './pipeline/gemini'
import { LLM_PROVIDER, createLlm, loadLlmModels } from './pipeline/llm'
import { createClaudeVetter, createDbVetCache, downloadForVet } from './pipeline/image-vet'
import type { ProcessDeps } from './pipeline/process'
import { createTranscriptClient } from './pipeline/transcript'
import { createPaperClient } from './paper-client'
import { runAlerts } from './reconcile/alerts'
import { reconcile } from './reconcile/reconcile'
import { isAuthorized, runSelfcheck } from './selfcheck'

const INGEST_CRON = '0 * * * *'
const RECONCILE_CRON = '*/5 * * * *'
// Its own hourly tick, so a long model call never shares the 15-minute cron budget with ingest.
const LEARNING_CRON = '30 * * * *'

function makeLogger(env: Env): Logger {
  const level = (env.LOG_LEVEL ?? 'info') as Parameters<typeof createLogger>[0]['level']
  return createLogger({ app: 'reelset-ingest', level })
}

async function withDb<T>(
  env: Env,
  log: Logger,
  fn: (db: ReturnType<typeof createDb>['db']) => Promise<T>,
) {
  const handle = createDb({ connectionString: env.HYPERDRIVE.connectionString, log, max: 1 })
  try {
    return await fn(handle.db)
  } finally {
    await handle.close()
  }
}

function gateDeps(env: Env, log: Logger): GateDeps {
  return {
    judge: (model, effort) =>
      createClaudeClient(env.CLAUDE_API_KEY ?? '', model, log, {
        effort,
        maxOutputTokens: GATE_MAX_OUTPUT_TOKENS,
        timeoutMs: GATE_CALL_TIMEOUT_MS,
        maxRetries: GATE_SDK_RETRIES,
      }),
  }
}

async function onIngestCron(env: Env, log: Logger): Promise<void> {
  await withDb(env, log, async (db) => {
    const mode = (await hasAnyWatermark(db)) ? 'incremental' : 'backfill'
    await runIngest(
      {
        db,
        log,
        env: {
          githubToken: env.GITHUB_TOKEN,
          render: env.RENDER,
          scrape: env.FIRECRAWL_API_KEY
            ? createFirecrawlFallback({ apiKey: env.FIRECRAWL_API_KEY, db, log })
            : undefined,
        },
      },
      { mode },
    )
  })
}

// Weekly; never fails the ingest cron. A run that throws has already stamped itself, so it waits a week.
async function onLearningTick(env: Env, log: Logger): Promise<void> {
  try {
    await withDb(env, log, async (db) => {
      const l = log.child({ op: 'learning' })
      if (!env.CLAUDE_API_KEY) {
        l.debug('learning skipped: no CLAUDE_API_KEY')
        return
      }
      const outcome = await runLearning({
        log: l,
        now: () => new Date(),
        store: createLearningStore(db, l),
        traces: {
          async get(key) {
            const object = await env.TRACES.get(key)
            return object ? object.json() : null
          },
        },
        // One attempt with a long timeout: a retried Opus call is billed twice and can outlive the cron.
        llm: createClaudeClient(env.CLAUDE_API_KEY, LEARNING_MODEL, l, {
          effort: 'high',
          maxOutputTokens: 20_000,
          maxRetries: 0,
          timeoutMs: 540_000,
        }),
        model: LEARNING_MODEL,
      })
      if (outcome.ran) l.info(outcome, 'learning run done')
    })
  } catch (err) {
    log.error(errorFields(err), 'learning run failed')
  }
}

async function runGenerate(env: Env, log: Logger): Promise<void> {
  await withDb(env, log, async (db) => {
    try {
      await processReelRequests({
        db,
        log,
        queue: env.INGEST_ITEMS,
        githubToken: env.GITHUB_TOKEN,
        scrape: env.FIRECRAWL_API_KEY
          ? createFirecrawlFallback({ apiKey: env.FIRECRAWL_API_KEY, db, log, ignoreCap: true })
          : undefined,
      })
    } catch (err) {
      log.error(errorFields(err), 'reel request processing failed')
    }
    try {
      await settleReelRequests(db, log)
    } catch (err) {
      log.error(errorFields(err), 'reel request settling failed')
    }
  })
}

async function onReconcileCron(env: Env, log: Logger): Promise<void> {
  await runGenerate(env, log)
  await withDb(env, log, async (db) => {
    const embedder = createEmbedder(
      env.GEMINI_API_KEY,
      env.GEMINI_EMBEDDING_MODEL ?? DEFAULT_EMBEDDING_MODEL,
      log,
    )
    await reconcile(db, { ingest: env.INGEST_ITEMS, render: env.RENDER_JOBS }, log, new Date(), {
      probe: () => embedder.embed(['ping']),
      alertWebhookUrl: env.ALERT_WEBHOOK_URL,
    })
    await runAlerts(db, env.ALERT_WEBHOOK_URL, log)
  })
}

export default {
  async fetch(request, env, ctx): Promise<Response> {
    const url = new URL(request.url)
    if (!url.pathname.startsWith('/internal/')) return new Response('not found', { status: 404 })
    if (!isAuthorized(request, env.SELFCHECK_TOKEN))
      return new Response('unauthorized', { status: 401 })
    const log = makeLogger(env).child({ route: url.pathname })
    if (url.pathname === '/internal/generate/kick') {
      if (request.method !== 'POST') return new Response('method not allowed', { status: 405 })
      ctx.waitUntil(
        runGenerate(env, log).catch((err) => log.error(errorFields(err), 'generate kick failed')),
      )
      return Response.json({ started: url.pathname }, { status: 202 })
    }
    if (url.pathname === MANUAL_JUDGE_PATH) {
      if (request.method !== 'POST') return new Response('method not allowed', { status: 405 })
      return withDb(env, log, (db) =>
        handleManualJudge(request, { db, log, gate: gateDeps(env, log) }),
      )
    }
    if (url.pathname === '/internal/selfcheck')
      return Response.json(await runSelfcheck(env.RENDER, log))
    const run =
      url.pathname === '/internal/run/reconcile'
        ? onReconcileCron
        : url.pathname === '/internal/run/ingest'
          ? onIngestCron
          : null
    if (!run) return new Response('not found', { status: 404 })
    ctx.waitUntil(run(env, log).catch((err) => log.error(errorFields(err), 'manual run failed')))
    return Response.json({ started: url.pathname })
  },

  async scheduled(controller, env, _ctx) {
    const log = makeLogger(env).child({ cron: controller.cron })
    const startedAt = performance.now()
    try {
      if (controller.cron === INGEST_CRON) await onIngestCron(env, log)
      else if (controller.cron === LEARNING_CRON) await onLearningTick(env, log)
      else if (controller.cron === RECONCILE_CRON) await onReconcileCron(env, log)
      else log.warn('unknown cron expression, ignoring')
      log.info({ durationMs: Math.round(performance.now() - startedAt) }, 'scheduled run complete')
    } catch (err) {
      log.error(errorFields(err), 'scheduled run failed')
      throw err
    }
  },

  async queue(batch: MessageBatch<IngestItemMessage>, env: Env): Promise<void> {
    const log = makeLogger(env).child({ queue: batch.queue })
    if (batch.queue !== 'ingest-items') {
      log.warn('unexpected queue, retrying messages')
      batch.retryAll()
      return
    }
    await withDb(env, log, async (db) => {
      const models = await loadLlmModels(db, log)
      const llm = createLlm(
        { apiKey: env.CLAUDE_API_KEY, model: models.scriptModel, effort: models.scriptEffort },
        log,
      )
      log.info({ provider: LLM_PROVIDER, ...models }, 'llm models selected')
      const deps: ProcessDeps = {
        db,
        log,
        llm: llm.client,
        embedder: createEmbedder(
          env.GEMINI_API_KEY,
          env.GEMINI_EMBEDDING_MODEL ?? DEFAULT_EMBEDDING_MODEL,
          log,
        ),
        transcripts: createTranscriptClient(env.RENDER, log),
        papers: createPaperClient(env.RENDER, log),
        scrape: env.FIRECRAWL_API_KEY
          ? createFirecrawlFallback({ apiKey: env.FIRECRAWL_API_KEY, db, log })
          : undefined,
        renderQueue: env.RENDER_JOBS,
        llmModel: llm.model,
        narrator: models.narrator,
        embeddingModel: env.GEMINI_EMBEDDING_MODEL ?? DEFAULT_EMBEDDING_MODEL,
        alertWebhookUrl: env.ALERT_WEBHOOK_URL,
        githubToken: env.GITHUB_TOKEN,
        vet: {
          ask: createClaudeVetter(env.CLAUDE_API_KEY ?? '', models.imageVetModel, log),
          download: downloadForVet,
          cache: createDbVetCache(db),
        },
        promptImage: downloadForVet,
        gate: gateDeps(env, log),
      }
      log.info({ size: batch.messages.length }, 'ingest-items batch start')
      for (const message of batch.messages) await handleMessage(deps, message)
    })
  },
} satisfies ExportedHandler<Env, IngestItemMessage>
