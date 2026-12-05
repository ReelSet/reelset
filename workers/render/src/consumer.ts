import { z } from 'zod'
import {
  CraftProfileError,
  StaleTransitionError,
  claudeCostUsd,
  claudeModelSchema,
  errorFields,
  reelScriptSchema,
  renderKey as computeRenderKey,
  type DirectorMeta,
  type DirectorPayload,
  reelPipelineSchema,
  type ItemStatus,
  type Logger,
  type ReelPipelineId,
  type ReelScript,
  type ResolvedCraftProfile,
  type SpendInput,
  type TransitionInput,
} from '@reelset/core'
import {
  createContainerClient,
  type ContainerClient,
  type DownloadedAsset,
  type ContainerFetcher,
  type RenderMetadata,
} from './container-client'
import {
  BUSY_MAX_DEFERRALS,
  BUSY_RETRY_DELAY_SECONDS,
  MAX_POSTER_BYTES,
  MAX_VIDEO_BYTES,
  MEDIA_CACHE_CONTROL,
  PRIORITY_BUSY_RETRY_DELAY_SECONDS,
  PRIORITY_YIELD_DELAY_SECONDS,
  PRIORITY_YIELD_MAX_AGE_MS,
  STUDIO_CHECK_IN_DELAY_SECONDS,
  STUDIO_TIME_LIMIT_MS,
  TEMPLATE_VERSION,
} from './constants'
import {
  CRAFT_PIPELINE,
  buildStudioJob,
  craftCredits,
  craftEstimateSpendRow,
  craftSpendRows,
  missingPrompt,
  pipelineMeta,
  type CraftDeps,
  type CraftFallbackReason,
  type StudioReport,
  type StudioState,
} from './craft'
import { studioCapExceeded } from './alerts'
import { isCheckIn, pipelineFor, requestedPipeline, type PipelineDecision } from './pipeline'
import { putStreamed } from './stream'
import { RenderJobError, isBusyCode } from './errors'
import {
  MAX_NARRATION_SECONDS,
  MAX_SHORTEN_ATTEMPTS,
  SHORTEN_MARGIN_SECONDS,
  audioToBase64,
  generateNarration,
  narrationText,
  shortenScript,
  speakableNumbers,
  wordsToJson,
  type AiLike,
  type FallbackEngine,
  type Narration,
} from './tts'
import type { BrollPick } from './pexels'
import { containerJobId, posterKeyFor, thumbKeyFor, videoKeyFor } from './keys'
import {
  classifyFailure,
  collectImageUrls,
  containerTitle,
  decideRenderAction,
  renderCostUsd,
  sourceImageUrls,
  type FailureDecision,
} from './plan'
import type { ItemForRender, RenderRow, RenderStore } from './store'
import {
  dropNarration,
  loadNarration,
  saveNarration,
  type NarrationCache,
  type RemoteProvider,
} from './narration-cache'

export const jobMessageSchema = z.object({
  itemId: z.uuid(),
  attempt: z.number().int().nonnegative().optional(),
  deferrals: z.number().int().nonnegative().optional(),
  priority: z.boolean().optional(),
  /** Absent means "decide": the message, the item's latest render, then the reel_pipeline setting. */
  pipeline: reelPipelineSchema.optional(),
  /** Craft only: the studio box took the job (202 or 409). Without it a delivery submits, never checks. */
  accepted: z.boolean().optional(),
})
export type JobMessage = z.infer<typeof jobMessageSchema>

export type JobResult =
  | { action: 'ack' }
  | { action: 'retry'; delaySeconds: number }
  | { action: 'defer'; delaySeconds: number; message: JobMessage }
  | { action: 'dead_letter' }

export type ConsumerDeps = {
  store: RenderStore
  box: ContainerFetcher
  media: Pick<R2Bucket, 'put'> & NarrationCache
  transition: (input: TransitionInput) => Promise<void>
  spend: (input: SpendInput) => Promise<void>
  voice: string
  edgeVoice?: string
  fallbackEngine?: FallbackEngine
  aura?: { ai: AiLike; speaker: string }
  qwen?: { generate: (script: ReelScript, log: Logger) => Promise<Narration> }
  chatterbox?: { generate: (script: ReelScript, log: Logger) => Promise<Narration> }
  /** Stock clips for the reel; optional, failures never fail a render. */
  broll?: (script: ReelScript, item: ItemForRender) => Promise<BrollPick[]>
  /** Director config for the box, or null when switched off; a failure renders without it. */
  director?: () => Promise<DirectorPayload | null>
  /** The studio-craft engine; without it every job is classic. */
  craft?: CraftDeps
  log: Logger
  now?: () => number
}

type Progress = {
  status: ItemStatus
  renderKey: string | null
  pipeline: ReelPipelineId
  /** A craft job already on the studio box keeps its 'rendering' row through retries. */
  holdRender: boolean
}

export async function processRenderJob(
  deps: ConsumerDeps,
  body: unknown,
  deliveryAttempts: number,
): Promise<JobResult> {
  const parsed = jobMessageSchema.safeParse(body)
  if (!parsed.success) {
    deps.log.error({ issues: parsed.error.issues.length }, 'invalid render-jobs message, dropping')
    return { action: 'ack' }
  }
  const { itemId } = parsed.data
  const log = deps.log.child({ itemId, deliveryAttempts })
  log.info('render job started')

  const progress: Progress = {
    status: 'embedded',
    renderKey: null,
    pipeline: parsed.data.pipeline ?? 'classic',
    holdRender: false,
  }
  let item: ItemForRender | null = null
  try {
    item = await deps.store.loadItem(itemId)
    if (!item) {
      log.warn('item not found, acking')
      return { action: 'ack' }
    }
    progress.status = item.status
    const checkIn = (parsed.data.deferrals ?? 0) > 0
    return await runJob(deps, item, progress, deliveryAttempts, log, checkIn, parsed.data)
  } catch (err) {
    if (err instanceof StaleTransitionError) {
      log.warn('stale transition, another delivery advanced the item; acking')
      return { action: 'ack' }
    }
    const deferral = busyDeferral(err, parsed.data, progress)
    if (deferral) {
      // The box is still rendering this very job: it stays 'rendering', not back in the queue.
      const stillOurs = err instanceof RenderJobError && err.code === 'in_progress'
      if (!stillOurs && !progress.holdRender) {
        await releaseRenderForRetry(deps, progress.renderKey, log)
      }
      log.info({ deferrals: deferral.message.deferrals }, 'render box busy, deferring job')
      return deferral
    }
    const decision = classifyFailure(err, deliveryAttempts)
    log.error(
      { ...errorFields(err), code: decision.code, terminal: decision.terminal },
      'render job failed',
    )
    return handleFailure(deps, itemId, progress, deliveryAttempts, decision, log)
  }
}

type DeferResult = Extract<JobResult, { action: 'defer' }>

/** The next message of a job that waits: keeps the queue-jump flag and the version it runs as. */
function deferredMessage(
  message: JobMessage,
  progress: Pick<Progress, 'pipeline'>,
  deferrals: number,
  accepted = false,
): JobMessage {
  const pipeline =
    message.pipeline !== undefined || progress.pipeline !== 'classic'
      ? progress.pipeline
      : undefined
  return {
    itemId: message.itemId,
    deferrals,
    ...(pipeline ? { pipeline } : {}),
    ...(accepted ? { accepted: true } : {}),
    ...(message.priority ? { priority: true } : {}),
  }
}

/** A busy box is waiting, not failing: re-enqueue a fresh message so the retry budget stays intact. */
function busyDeferral(
  err: unknown,
  message: JobMessage,
  progress: Pick<Progress, 'pipeline'>,
): DeferResult | null {
  if (!(err instanceof RenderJobError) || !isBusyCode(err.code)) return null
  const deferrals = (message.deferrals ?? 0) + 1
  if (deferrals > BUSY_MAX_DEFERRALS) return null
  return {
    action: 'defer',
    delaySeconds: message.priority ? PRIORITY_BUSY_RETRY_DELAY_SECONDS : BUSY_RETRY_DELAY_SECONDS,
    message: deferredMessage(message, progress, deferrals, message.accepted === true),
  }
}

async function runJob(
  deps: ConsumerDeps,
  item: ItemForRender,
  progress: Progress,
  deliveryAttempts: number,
  log: Logger,
  checkIn = false,
  message: JobMessage = { itemId: item.id },
): Promise<JobResult> {
  const early = decideRenderAction(item.status, null)
  if (early.kind === 'skip') {
    log.info({ reason: early.reason }, 'item not renderable, acking')
    return { action: 'ack' }
  }

  if (!item.contentHash || !item.promptVersion) {
    throw new RenderJobError('script_invalid', 'item has no content_hash/prompt_version')
  }
  const script = reelScriptSchema.safeParse(item.script)
  if (!script.success) throw new RenderJobError('script_invalid', 'item script failed validation')

  const routed = await routePipeline(deps, item, message, log)
  const { decision } = routed
  progress.pipeline = decision.pipeline
  const craft = decision.pipeline === CRAFT_PIPELINE
  const key = await computeRenderKey({
    itemId: item.id,
    contentHash: item.contentHash,
    promptVersion: item.promptVersion,
    templateVersion: TEMPLATE_VERSION,
    voice: deps.voice,
    ...(craft ? { pipeline: decision.pipeline } : {}),
  })
  progress.renderKey = key
  const rlog = log.child({
    renderKey: key,
    jobId: containerJobId(key),
    pipeline: decision.pipeline,
    ...(craft && routed.resolved
      ? { profile: `${routed.resolved.name}@${routed.resolved.version}` }
      : {}),
  })
  if (decision.fellBackFrom) {
    rlog.warn({ reason: decision.reason, from: decision.fellBackFrom }, 'craft reel not possible')
  }

  const existing = await deps.store.ensureRender(
    item.id,
    key,
    Number(TEMPLATE_VERSION),
    craft ? decision.pipeline : undefined,
  )
  const action = decideRenderAction(item.status, existing)
  rlog.info({ action: action.kind, renderStatus: existing.status }, 'render decision')
  if (action.kind === 'skip') return { action: 'ack' }
  if (action.kind === 'finish') {
    await finishItem(deps, item.id, progress, { resumed: true }, rlog)
    return { action: 'ack' }
  }

  // A render already running on the box is never interrupted; only a job about to start yields.
  if (!message.priority && existing.status !== 'rendering') {
    const since = new Date((deps.now?.() ?? Date.now()) - PRIORITY_YIELD_MAX_AGE_MS)
    if (await deps.store.hasWaitingPriority(item.id, since)) {
      rlog.info({ delaySeconds: PRIORITY_YIELD_DELAY_SECONDS }, 'yielding to a priority render')
      return {
        action: 'defer',
        delaySeconds: PRIORITY_YIELD_DELAY_SECONDS,
        message: {
          itemId: item.id,
          ...(message.deferrals ? { deferrals: message.deferrals } : {}),
          ...(message.pipeline ? { pipeline: message.pipeline } : {}),
          ...(message.accepted ? { accepted: true } : {}),
        },
      }
    }
  }

  if (craft) {
    return runCraft(
      {
        deps,
        item,
        progress,
        log: rlog,
        message,
        key,
        existing,
        deliveryAttempts,
        resolved: routed.resolved,
      },
      routed.resolved,
      script.data,
    )
  }

  await deps.store.markRendering(key, !checkIn)
  const prepared = await narrate(deps, script.data, key, rlog)
  const { narration, script: renderScript } = prepared
  const metadata = await renderAndUpload(
    deps,
    item,
    renderScript,
    key,
    narration,
    rlog,
    decision.fellBackFrom
      ? { pipelineMeta: { fellBackFrom: decision.fellBackFrom, reason: decision.reason } }
      : undefined,
  )
  const provider = narrationProvider(prepared, metadata)
  logNarrationProvider(deps, provider, rlog)
  await recordSpend(deps, metadata, key, narration, provider, rlog)
  await recordDirectorSpend(deps, metadata.director, key, rlog)
  await finishItem(
    deps,
    item.id,
    progress,
    { ttsChars: metadata.ttsChars, ttsDurationMs: metadata.ttsDurationMs },
    rlog,
    deliveryAttempts,
  )
  if (narration) await dropNarration(deps.media, key, rlog)
  rlog.info({ durationMs: metadata.durationMs, bytes: metadata.bytes }, 'render job done')
  return { action: 'ack' }
}

type Routed = { decision: PipelineDecision; resolved: ResolvedCraftProfile | null }

/**
 * Which version renders this item. The profile is resolved here, before the render key exists,
 * so a missing model or prompt sends the item to classic instead of failing mid-job.
 */
async function routePipeline(
  deps: ConsumerDeps,
  item: ItemForRender,
  message: JobMessage,
  log: Logger,
): Promise<Routed> {
  const craft = deps.craft
  if (!craft) {
    const wantsCraft = message.pipeline === CRAFT_PIPELINE
    return {
      decision: wantsCraft
        ? { pipeline: 'classic', reason: 'studio_unconfigured', fellBackFrom: CRAFT_PIPELINE }
        : { pipeline: 'classic', reason: 'message' },
      resolved: null,
    }
  }
  const settings = await craft.settings()
  const latest = message.pipeline ? null : await deps.store.latestDoneRender(item.id)
  const asked = requestedPipeline(message, latest, settings)
  const configured = craft.client !== null
  let resolved: ResolvedCraftProfile | null = null
  let profileError: string | null = null
  let spentToday = 0
  if (asked.pipeline === CRAFT_PIPELINE && configured && !isCheckIn(message)) {
    try {
      resolved = await craft.resolveProfile(settings.craftProfileName)
    } catch (err) {
      profileError = err instanceof CraftProfileError ? err.reason : 'resolve_failed'
      log.warn(
        { profile: settings.craftProfileName, reason: profileError },
        'craft profile unusable',
      )
    }
    if (resolved) spentToday = await deps.store.studioSpentTodayUsd()
  }
  const decision = pipelineFor(
    message,
    item,
    latest,
    {
      ...settings,
      studioConfigured: configured,
      perReelUsd: resolved?.profile.budget.perReelUsd ?? null,
      profileError,
      promptMissing: resolved ? missingPrompt(resolved) : null,
    },
    spentToday,
  )
  log.info(
    {
      pipeline: decision.pipeline,
      reason: decision.reason,
      ...(decision.fellBackFrom ? { from: decision.fellBackFrom, spentToday } : {}),
    },
    'pipeline chosen',
  )
  return { decision, resolved: decision.pipeline === CRAFT_PIPELINE ? resolved : null }
}

type Prepared = { narration: Narration | null; script: ReelScript; provider: RemoteProvider | null }

function combine(first: Narration, second: Narration): Narration {
  return {
    ...second,
    chars: first.chars + second.chars,
    costUsd: Number((first.costUsd + second.costUsd).toFixed(6)),
  }
}

type RemoteNarrator = {
  provider: RemoteProvider
  generate: (script: ReelScript, log: Logger) => Promise<Narration>
}

/** The narrators that run outside the render box, in the order they are tried. */
function remoteNarrators(deps: ConsumerDeps): RemoteNarrator[] {
  const { qwen, chatterbox, aura } = deps
  const chain: RemoteNarrator[] = []
  const add = (provider: RemoteProvider, narrator: RemoteNarrator['generate'], extra = {}) =>
    chain.push({
      provider,
      generate: (script, log) => {
        log.info({ provider, ...extra }, 'tts provider attempt')
        return narrator(script, log)
      },
    })
  if (qwen) add('qwen', qwen.generate)
  if (chatterbox) add('chatterbox', chatterbox.generate)
  if (chain.length === 0 && aura)
    add(
      'aura2',
      (script, log) => generateNarration(aura.ai, narrationText(script), aura.speaker, log),
      {
        speaker: aura.speaker,
      },
    )
  return chain
}

function logFallback(
  from: RemoteProvider,
  to: string,
  reason: string,
  log: Logger,
  extra: object = {},
): void {
  log.warn({ from, to, reason, ...extra }, 'remote tts unusable, falling back')
}

/**
 * A remote voice is paid once per render: its cost is recorded when it is made and it is kept in R2
 * until the render finishes, so a job deferred by a busy box reuses it instead of voicing again.
 */
async function narrate(
  deps: ConsumerDeps,
  rawScript: ReelScript,
  key: string,
  log: Logger,
): Promise<Prepared> {
  const cached = await loadNarration(deps.media, key, rawScript, log)
  if (cached) {
    log.info(
      { provider: cached.provider, audioSeconds: cached.narration.audioSeconds },
      'narration reused from an earlier delivery',
    )
    return cached
  }
  const prepared = await prepareNarration(deps, rawScript, log)
  const { narration, provider, script } = prepared
  if (!narration || !provider) return prepared
  await recordVoiceSpend(deps, narration, provider, key, log)
  await saveNarration(deps.media, key, rawScript, { narration, provider, script }, log)
  return prepared
}

async function recordVoiceSpend(
  deps: ConsumerDeps,
  narration: Narration,
  provider: RemoteProvider,
  key: string,
  log: Logger,
): Promise<void> {
  try {
    await deps.spend({
      category: 'tts',
      units: narration.chars,
      costUsd: narration.costUsd,
      meta: { renderKey: key, provider },
    })
  } catch (err) {
    log.warn(errorFields(err), 'tts spend not recorded (non-fatal)')
  }
}

/** Remote narration over the cap is re-synthesized from progressively shorter scripts; any failure hands off to the next remote narrator, then the container's kokoro then edge chain. */
async function prepareNarration(
  deps: ConsumerDeps,
  rawScript: ReelScript,
  log: Logger,
): Promise<Prepared> {
  const script = speakableNumbers(rawScript)
  const chain = remoteNarrators(deps)
  const container = deps.fallbackEngine ?? 'edge'
  if (chain.length === 0) {
    log.info({ provider: container }, 'tts provider attempt')
    return { narration: null, script, provider: null }
  }
  for (const [i, remote] of chain.entries()) {
    const next = chain[i + 1]?.provider ?? container
    try {
      const within = await synthesizeWithinCap(remote, script, log)
      if (within) return { ...within, provider: remote.provider }
      logFallback(remote.provider, next, 'over_cap', log)
    } catch (err) {
      logFallback(remote.provider, next, `${remote.provider}_failed`, log, errorFields(err))
    }
  }
  return { narration: null, script, provider: null }
}

async function synthesizeWithinCap(
  remote: RemoteNarrator,
  script: ReelScript,
  log: Logger,
): Promise<{ narration: Narration; script: ReelScript } | null> {
  let current = script
  let total: Narration | null = null
  for (let attempt = 0; attempt <= MAX_SHORTEN_ATTEMPTS; attempt++) {
    const next = await remote.generate(current, log)
    total = total ? combine(total, next) : next
    if (next.audioSeconds <= MAX_NARRATION_SECONDS) return { narration: total, script: current }
    const ratio = (MAX_NARRATION_SECONDS - SHORTEN_MARGIN_SECONDS) / next.audioSeconds
    const shorter = shortenScript(current, ratio)
    if (!shorter) return null
    log.warn(
      { audioSeconds: next.audioSeconds, attempt },
      'remote narration too long, retrying shorter',
    )
    current = shorter
  }
  return null
}

async function renderAndUpload(
  deps: ConsumerDeps,
  item: ItemForRender,
  script: ReelScript,
  key: string,
  narration: Narration | null,
  log: Logger,
  extraDone?: { pipelineMeta: Record<string, unknown> },
): Promise<RenderMetadata> {
  const jobId = containerJobId(key)
  const broll = await fetchBroll(deps, item, script, log)
  const director = await loadDirector(deps, log)
  const client = createContainerClient(deps.box, log)
  const metadata = await client.render({
    jobId,
    script,
    title: containerTitle(item.title),
    sourceLabel: item.sourceLabel,
    imageUrls: collectImageUrls(script),
    voice: narration ? deps.voice : (deps.edgeVoice ?? deps.voice),
    ttsEngine: narration ? undefined : (deps.fallbackEngine ?? 'edge'),
    narration: narration
      ? { audioBase64: audioToBase64(narration.audio), words: wordsToJson(narration.words) }
      : undefined,
    source: item.source,
    canonicalUrl: item.canonicalUrl,
    sourceImageUrls: sourceImageUrls(item.source, [item.canonicalUrl, item.mentionUrl]),
    images: item.images,
    facts: item.facts,
    sources: item.sources,
    broll: broll.length > 0 ? broll : undefined,
    demo: item.demo,
    director: director ?? undefined,
  })
  try {
    if (metadata.bytes > MAX_VIDEO_BYTES) {
      throw new RenderJobError('too_large', `video over ${MAX_VIDEO_BYTES / MB} MB`)
    }

    const videoKey = videoKeyFor(item.id, key)
    const posterKey = posterKeyFor(item.id, key)
    const customMetadata = { itemId: item.id, renderKey: key }
    const video = await client.download(jobId, 'video')
    assertLength(video.contentLength, metadata.bytes)
    await putStreamed(
      deps.media,
      videoKey,
      video.body,
      {
        expectedBytes: metadata.bytes,
        maxBytes: MAX_VIDEO_BYTES,
        contentType: 'video/mp4',
        customMetadata,
      },
      log,
    )
    const poster = await client.download(jobId, 'poster')
    assertLength(poster.contentLength, metadata.posterBytes)
    await putStreamed(
      deps.media,
      posterKey,
      poster.body,
      {
        expectedBytes: metadata.posterBytes,
        maxBytes: MAX_POSTER_BYTES,
        contentType: 'image/jpeg',
        customMetadata,
      },
      log,
    )
    const thumbKey = await uploadThumb(deps, client, jobId, item.id, key, customMetadata, log)
    log.info({ videoKey, posterKey, thumbKey, bytes: metadata.bytes }, 'uploaded to r2')

    await deps.store.markDone(key, {
      videoKey,
      posterKey,
      thumbKey,
      bytes: metadata.bytes,
      videoDurationMs: metadata.durationMs,
      renderMs: metadata.renderMs,
      credits: metadata.credits,
      box: metadata.box,
      director: metadata.director,
      ...(extraDone ? { pipelineMeta: extraDone.pipelineMeta } : {}),
    })
    return metadata
  } finally {
    await client.remove(jobId)
  }
}

const MB = 1024 * 1024

// A box image from before thumbnails has no thumb asset; grids fall back to the poster.
async function uploadThumb(
  deps: ConsumerDeps,
  client: ContainerClient,
  jobId: string,
  itemId: string,
  key: string,
  customMetadata: Record<string, string>,
  log: Logger,
): Promise<string | null> {
  let thumb: DownloadedAsset
  try {
    thumb = await client.download(jobId, 'thumb')
  } catch (err) {
    log.warn(errorFields(err), 'thumb not available, grids will use the poster')
    return null
  }
  const thumbKey = thumbKeyFor(itemId, key)
  await putStreamed(
    deps.media,
    thumbKey,
    thumb.body,
    {
      expectedBytes: thumb.contentLength,
      maxBytes: MAX_POSTER_BYTES,
      contentType: 'image/webp',
      customMetadata,
    },
    log,
  )
  return thumbKey
}

function assertLength(contentLength: number | null, expected: number | null): void {
  if (contentLength !== null && expected !== null && contentLength !== expected) {
    throw new RenderJobError('bad_container_response', 'download size does not match metadata')
  }
}

type CraftRun = {
  /** Set when this delivery resolved the profile; check-ins on a submitted job leave it null. */
  resolved?: ResolvedCraftProfile | null
  deps: ConsumerDeps
  item: ItemForRender
  progress: Progress
  log: Logger
  message: JobMessage
  key: string
  existing: RenderRow
  deliveryAttempts: number
}

const FALLBACK_STATE_REASON: Record<'gated' | 'failed' | 'absent', CraftFallbackReason> = {
  gated: 'gated',
  failed: 'failed',
  absent: 'absent',
}

/**
 * One delivery of a studio-craft job. The first one hands the job to the studio box and
 * defers; every later one only asks how it is doing. The queue is never blocked: running,
 * busy and unreachable all defer, and anything that cannot ship becomes a classic job.
 */
async function runCraft(
  run: CraftRun,
  resolved: ResolvedCraftProfile | null,
  script: ReelScript,
): Promise<JobResult> {
  const { deps, item, progress, log, message, key, existing } = run
  const client = deps.craft?.client
  if (!client || !item.source)
    throw new RenderJobError('invalid_input', 'craft job without a studio')
  const jobId = containerJobId(key)
  // Only the box's 202/409 makes a job one it can be asked about; row status says nothing of it.
  const submitted = message.accepted === true

  if (existing.status === 'failed' && existing.error === 'stuck_timeout') {
    // The reaper ran before this check-in: the attempt is over, so it is closed like a timeout.
    log.warn('craft attempt was reaped as stuck, falling back to classic')
    return craftFallback(run, 'timeout', undefined, true)
  }
  if (existing.status === 'failed' && existing.error?.startsWith('studio_')) {
    log.warn(
      { error: existing.error },
      'craft attempt already failed, only the classic job is left',
    )
    return classicJob(message)
  }

  if (submitted) {
    progress.holdRender = true
    const startedAt = existing.startedAt?.getTime()
    const now = deps.now?.() ?? Date.now()
    if (startedAt !== undefined && now - startedAt > STUDIO_TIME_LIMIT_MS) {
      return craftFallback(run, 'timeout', undefined, true)
    }
    let state: StudioState
    try {
      state = await client.state(jobId)
    } catch (err) {
      return craftWaitOrFallback(run, err, true)
    }
    log.info({ state: state.state }, 'studio job state')
    if (state.state === 'running') return craftWaiting(run, STUDIO_CHECK_IN_DELAY_SECONDS, true)
    if (state.state === 'done') return finishCraft(run, state, jobId)
    return craftFallback(run, FALLBACK_STATE_REASON[state.state], state, true)
  }

  let profile = resolved
  if (!profile) {
    try {
      profile = await deps.craft!.resolveProfile((await deps.craft!.settings()).craftProfileName)
    } catch (err) {
      log.warn(errorFields(err), 'craft profile did not resolve at submit')
      return craftFallback(run, 'profile_unresolved', undefined, false)
    }
  }
  const absent = missingPrompt(profile)
  if (absent) {
    log.warn({ prompt: absent }, 'craft prompt missing at submit')
    return craftFallback(run, 'prompt_missing', undefined, false, [`prompt_missing:${absent}`])
  }
  const spentToday = await deps.store.studioSpentTodayUsd()
  const cap = (await deps.craft!.settings()).studioDailySpendCapUsd
  if (
    studioCapExceeded({
      spentTodayUsd: spentToday,
      perReelUsd: profile.profile.budget.perReelUsd,
      capUsd: cap,
    })
  ) {
    log.warn(
      { spentToday, perReelUsd: profile.profile.budget.perReelUsd, cap },
      'spend cap at submit',
    )
    return craftFallback(run, 'spend_cap', undefined, false)
  }
  await deps.store.markRendering(key, true)
  progress.holdRender = true
  const broll = await fetchBroll(deps, item, script, log)
  const job = buildStudioJob({
    jobId,
    item: { ...item, source: item.source },
    resolved: profile,
    broll,
  })
  log.info(
    {
      profile: `${profile.name}@${profile.version}`,
      promptSet: job.promptSet,
      images: job.images.length,
      broll: job.broll.length,
      perReelUsd: profile.profile.budget.perReelUsd,
    },
    'submitting craft job',
  )
  try {
    await client.submit(job)
  } catch (err) {
    progress.holdRender = false
    await releaseRenderForRetry(deps, key, log)
    return craftWaitOrFallback(run, err, false)
  }
  return craftWaiting(run, STUDIO_CHECK_IN_DELAY_SECONDS, true)
}

function classicJob(message: JobMessage): DeferResult {
  return {
    action: 'defer',
    delaySeconds: 0,
    message: {
      itemId: message.itemId,
      pipeline: 'classic',
      ...(message.priority ? { priority: true } : {}),
    },
  }
}

function craftWaiting(run: CraftRun, delaySeconds: number, accepted: boolean): DeferResult {
  const deferrals = (run.message.deferrals ?? 0) + 1
  return {
    action: 'defer',
    delaySeconds,
    message: deferredMessage(run.message, { pipeline: CRAFT_PIPELINE }, deferrals, accepted),
  }
}

/** Busy and unreachable wait, a refusal falls back; both give up for classic after the deferral cap. */
async function craftWaitOrFallback(
  run: CraftRun,
  err: unknown,
  submitted: boolean,
): Promise<JobResult> {
  if (!(err instanceof RenderJobError)) throw err
  const { log, message } = run
  const waits = isBusyCode(err.code) || err.code === 'container_unreachable'
  if (!waits) {
    log.warn({ code: err.code }, 'studio box refused the job')
    return craftFallback(run, 'failed', undefined, submitted, [err.message])
  }
  if ((message.deferrals ?? 0) + 1 > BUSY_MAX_DEFERRALS) {
    return craftFallback(
      run,
      isBusyCode(err.code) ? 'busy_timeout' : 'unreachable_timeout',
      undefined,
      submitted,
    )
  }
  log.info({ code: err.code, submitted }, 'studio box not ready, deferring')
  return craftWaiting(
    run,
    message.priority ? PRIORITY_BUSY_RETRY_DELAY_SECONDS : STUDIO_CHECK_IN_DELAY_SECONDS,
    submitted,
  )
}

/** Records why the craft attempt did not ship, then queues the same item as classic, once. */
async function craftFallback(
  run: CraftRun,
  reason: CraftFallbackReason,
  state: StudioState | undefined,
  onBox: boolean,
  extraReasons: string[] = [],
): Promise<JobResult> {
  const { deps, log, key, message } = run
  const reasons = [...(state?.reasons ?? []), ...extraReasons]
  if (state?.report) await recordCraftSpend(deps, state.report, key, log)
  else if (onBox) await recordEstimatedSpend(run, reason)
  await deps.store.markFallback(
    key,
    `studio_${reason}`,
    pipelineMeta(state?.report, { fallback: { reason, reasons } }),
  )
  if (onBox) await deps.craft?.client?.remove(containerJobId(key))
  log.warn({ reason, reasons }, 'craft reel fell back to classic')
  return classicJob(message)
}

/** The box took the job and gave no report: book the profile budget so the cap sees the attempt. */
async function recordEstimatedSpend(run: CraftRun, reason: CraftFallbackReason): Promise<void> {
  const { deps, log, key } = run
  try {
    const profile =
      run.resolved ??
      (await deps.craft!.resolveProfile((await deps.craft!.settings()).craftProfileName))
    await deps.spend(
      craftEstimateSpendRow({
        perReelUsd: profile.profile.budget.perReelUsd,
        renderKey: key,
        profile: `${profile.name}@${profile.version}`,
        reason,
      }),
    )
    log.info({ reason, perReelUsd: profile.profile.budget.perReelUsd }, 'craft spend estimated')
  } catch (err) {
    log.warn(errorFields(err), 'craft spend estimate not recorded (non-fatal)')
  }
}

async function finishCraft(run: CraftRun, state: StudioState, jobId: string): Promise<JobResult> {
  const { deps, item, progress, log, key, deliveryAttempts } = run
  const client = deps.craft!.client!
  const report = state.report
  if (!report?.video) return craftFallback(run, 'bad_report', state, true)
  const { bytes } = report.video
  if (bytes > MAX_VIDEO_BYTES) return craftFallback(run, 'too_large', state, true)

  const videoKey = videoKeyFor(item.id, key)
  const posterKey = posterKeyFor(item.id, key)
  const customMetadata = { itemId: item.id, renderKey: key }
  try {
    const video = await client.download(jobId, 'video')
    assertLength(video.contentLength, bytes)
    await putStreamed(
      deps.media,
      videoKey,
      video.body,
      { expectedBytes: bytes, maxBytes: MAX_VIDEO_BYTES, contentType: 'video/mp4', customMetadata },
      log,
    )
    const poster = await client.download(jobId, 'poster')
    assertLength(poster.contentLength, report.poster?.bytes ?? null)
    await putStreamed(
      deps.media,
      posterKey,
      poster.body,
      {
        expectedBytes: report.poster?.bytes ?? null,
        maxBytes: MAX_POSTER_BYTES,
        contentType: 'image/jpeg',
        customMetadata,
      },
      log,
    )
  } catch (err) {
    if (err instanceof RenderJobError && err.code === 'too_large') {
      return craftFallback(run, 'too_large', state, true)
    }
    if (err instanceof RenderJobError && err.code === 'bad_container_response') {
      return craftFallback(run, 'bad_report', state, true)
    }
    throw err
  }
  log.info({ videoKey, posterKey, bytes }, 'uploaded to r2')

  await deps.store.markDone(key, {
    videoKey,
    posterKey,
    bytes,
    videoDurationMs: Math.round(report.video.durationSec * 1000),
    renderMs: report.stages.reduce((total, stage) => total + stage.ms, 0),
    credits: craftCredits(report),
    box: 'studio',
    pipeline: CRAFT_PIPELINE,
    pipelineMeta: pipelineMeta(report),
  })
  await client.remove(jobId)
  await recordCraftSpend(deps, report, key, log)
  await finishItem(
    deps,
    item.id,
    progress,
    { pipeline: CRAFT_PIPELINE, profile: report.profile, kitVersion: report.kitVersion },
    log,
    deliveryAttempts,
  )
  log.info(
    {
      durationSec: report.video.durationSec,
      bytes,
      costUsd: report.totalUsd,
      fallbackScenes: report.fallbacks.length,
    },
    'craft render job done',
  )
  return { action: 'ack' }
}

async function recordCraftSpend(
  deps: ConsumerDeps,
  report: StudioReport,
  key: string,
  log: Logger,
): Promise<void> {
  for (const row of craftSpendRows(report, key)) {
    try {
      await deps.spend(row)
    } catch (err) {
      log.warn(errorFields(err), 'craft spend not recorded (non-fatal)')
    }
  }
}

async function loadDirector(deps: ConsumerDeps, log: Logger): Promise<DirectorPayload | null> {
  if (!deps.director) return null
  try {
    const director = await deps.director()
    log.info(
      director
        ? {
            model: director.model,
            effort: director.effort,
            review: director.review,
            skills: director.skills.length,
            hasExample: director.example !== null,
          }
        : {},
      director
        ? 'director enabled for render'
        : 'director disabled, box uses its built-in renderer',
    )
    return director
  } catch (err) {
    log.warn(errorFields(err), 'director config not loaded, rendering without it')
    return null
  }
}

async function fetchBroll(
  deps: ConsumerDeps,
  item: ItemForRender,
  script: ReelScript,
  log: Logger,
): Promise<BrollPick[]> {
  if (!deps.broll) return []
  try {
    return await deps.broll(script, item)
  } catch (err) {
    log.warn(errorFields(err), 'b-roll skipped')
    return []
  }
}

function narrationProvider(
  prepared: Prepared,
  metadata: RenderMetadata,
): RemoteProvider | 'kokoro' | 'edge' {
  return prepared.narration && prepared.provider ? prepared.provider : containerProvider(metadata)
}

function logNarrationProvider(
  deps: ConsumerDeps,
  provider: RemoteProvider | 'kokoro' | 'edge',
  log: Logger,
): void {
  log.info({ provider }, 'narration provider used')
  if (deps.fallbackEngine === 'kokoro' && provider === 'edge') {
    log.warn({ from: 'kokoro', to: 'edge' }, 'kokoro failed in the container, edge-tts used')
  }
}

function containerProvider(metadata: RenderMetadata): 'kokoro' | 'edge' {
  return metadata.ttsProvider === 'kokoro' ? 'kokoro' : 'edge'
}

async function recordSpend(
  deps: ConsumerDeps,
  metadata: RenderMetadata,
  key: string,
  narration: Narration | null,
  provider: RemoteProvider | 'kokoro' | 'edge',
  log: Logger,
): Promise<void> {
  try {
    // A remote voice was recorded when it was made; the box's own voices cost nothing extra.
    if (!narration) {
      await deps.spend({
        category: 'tts',
        units: metadata.ttsChars,
        costUsd: 0,
        meta: { renderKey: key, provider },
      })
    }
    const seconds = metadata.renderMs / 1000
    await deps.spend({
      category: 'render',
      units: Number(seconds.toFixed(2)),
      costUsd: renderCostUsd(seconds),
      meta: { renderKey: key },
    })
  } catch (err) {
    log.warn(errorFields(err), 'spend not recorded (non-fatal)')
  }
}

async function recordDirectorSpend(
  deps: ConsumerDeps,
  director: DirectorMeta | undefined,
  key: string,
  log: Logger,
): Promise<void> {
  if (!director) return
  const usage = {
    inputTokens: director.inputTokens,
    outputTokens: director.outputTokens,
    cacheReadTokens: director.cacheReadTokens,
    cacheWriteTokens: director.cacheWriteTokens,
  }
  const units = Object.values(usage).reduce((sum, n) => sum + n, 0)
  log.info(
    {
      used: director.used,
      fallbackReason: director.fallbackReason,
      scenes: director.scenes,
      ...usage,
    },
    'director result',
  )
  if (units === 0) return
  const model = claudeModelSchema.safeParse(director.model)
  if (!model.success) {
    log.warn({ model: director.model }, 'director spend not recorded: unknown model')
    return
  }
  try {
    await deps.spend({
      category: 'llm',
      units: usage.inputTokens + usage.outputTokens,
      costUsd: claudeCostUsd(model.data, usage),
      meta: { model: model.data, provider: 'anthropic', stage: 'director', renderKey: key },
    })
  } catch (err) {
    log.warn(errorFields(err), 'director spend not recorded (non-fatal)')
  }
}

async function finishItem(
  deps: ConsumerDeps,
  itemId: string,
  progress: Progress,
  meta: Record<string, unknown>,
  log: Logger,
  attempt?: number,
): Promise<void> {
  if (progress.status === 'embedded') {
    await deps.transition({ itemId, from: 'embedded', to: 'voiced', attempt, meta })
    progress.status = 'voiced'
  }
  if (progress.status === 'voiced') {
    await deps.transition({ itemId, from: 'voiced', to: 'rendered', attempt })
    progress.status = 'rendered'
  }
  log.info('item rendered')
}

/** A render waiting for a queue retry is not running, so the stuck reaper must not fail it. */
async function releaseRenderForRetry(
  deps: ConsumerDeps,
  renderKey: string | null,
  log: Logger,
): Promise<void> {
  if (!renderKey) return
  try {
    await deps.store.markRetryPending(renderKey)
  } catch (err) {
    log.warn(errorFields(err), 'could not release render for retry (non-fatal)')
  }
}

async function handleFailure(
  deps: ConsumerDeps,
  itemId: string,
  progress: Progress,
  deliveryAttempts: number,
  decision: FailureDecision,
  log: Logger,
): Promise<JobResult> {
  if (!decision.terminal) {
    if (!progress.holdRender) await releaseRenderForRetry(deps, progress.renderKey, log)
    log.warn({ delaySeconds: decision.retryDelaySeconds }, 'scheduling retry')
    return { action: 'retry', delaySeconds: decision.retryDelaySeconds }
  }

  try {
    if (progress.renderKey) await deps.store.markFailed(progress.renderKey, decision.code)
    if (progress.status === 'embedded' || progress.status === 'voiced') {
      await deps.transition({
        itemId,
        from: progress.status,
        to: 'failed',
        attempt: deliveryAttempts,
        error: decision.code,
      })
    }
  } catch (err) {
    if (!(err instanceof StaleTransitionError)) {
      log.error(errorFields(err), 'failure bookkeeping failed, retrying delivery')
      return { action: 'retry', delaySeconds: decision.retryDelaySeconds }
    }
    log.warn('item already moved on while recording failure')
  }
  log.error(
    { code: decision.code, deadLetter: decision.deadLetter },
    'render job terminally failed',
  )
  return decision.deadLetter ? { action: 'dead_letter' } : { action: 'ack' }
}
