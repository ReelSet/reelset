import { z } from 'zod'
import {
  SOURCES,
  type CraftProfileConfig,
  type ReelPipelineId,
  type ResolvedCraftProfile,
  type ResolvedModel,
  type ResolvedPrompts,
  type Source,
  type SpendInput,
} from '@reelset/core'
import { containerTitle } from './plan'
import type { ItemFacts } from './facts'
import type { BrollPick } from './pexels'
import type { ItemForRender } from './store'
import type { StudioClient } from './studio-client'
import { ANGLE_MAX, type studioCraftJobSchema } from '../../../services/studio/contract/job'
import { AUTHOR_PROMPT_SLOTS } from '../../../services/studio/contract/slots'
import { PROMPT_CATALOG } from '../../../services/studio/pipeline/prompts'

export const CRAFT_PIPELINE = 'studio-craft' satisfies ReelPipelineId

export const MAX_JOB_IMAGES = 20
export const MAX_JOB_BROLL = 20
const TEXT_MAX = 300
const ALT_MAX = 500
const TITLE_MAX = 500

/** The `POST /render` body: the box's own schema, so the two cannot drift apart. */
export type StudioJob = z.input<typeof studioCraftJobSchema>

const count = z.number().int().min(0)

export const MAX_JOB_MENTIONS = 10
export const MAX_REPORT_REFERENCES = 6

const referenceSchema = z.object({
  title: z.string().max(300),
  url: z.url(),
  host: z.string().max(200),
  kind: z.enum(['news', 'concept']),
})
export type StudioReference = z.infer<typeof referenceSchema>

/** A malformed reference is dropped on its own, so one bad link never fails the whole report. */
const referencesSchema = z
  .array(z.unknown())
  .default([])
  .transform((entries) =>
    entries.flatMap((entry) => {
      const parsed = referenceSchema.safeParse(entry)
      return parsed.success && isHttpUrl(parsed.data.url) ? [parsed.data] : []
    }),
  )
  .transform((list) => list.slice(0, MAX_REPORT_REFERENCES))

const voiceSchema = z.object({
  engine: z.enum(['qwen', 'edge']),
  fallbackUsed: z.boolean(),
  gpuUsd: z.number().min(0),
  seconds: z.number().min(0),
})

const reportLlmSchema = z.object({
  role: z.string(),
  model: z.string(),
  calls: count,
  inputTokens: count,
  outputTokens: count,
  cacheReadTokens: count,
  cacheWriteTokens: count,
  costUsd: z.number().min(0),
  peak: z.boolean(),
})

/** Only the fields the worker reads; an extra key from a newer box is dropped, never forwarded. */
export const studioReportSchema = z.object({
  profile: z.string(),
  promptSet: z.string(),
  kitVersion: z.number().int(),
  prompts: z.array(
    z.object({ slot: z.string(), name: z.string(), version: z.number().int(), sha256: z.string() }),
  ),
  stages: z.array(z.object({ name: z.string(), ms: count, ok: z.boolean() })),
  llm: z.array(reportLlmSchema),
  totalUsd: z.number().min(0),
  fallbacks: z.array(z.object({ sceneId: z.string(), reason: z.string() })),
  gateReasons: z.array(z.string()),
  warnings: z.array(z.string()),
  pexelsCredits: z.array(
    z.object({ creator: z.string(), creatorUrl: z.string(), pageUrl: z.string() }),
  ),
  video: z
    .object({
      bytes: z.number().int().positive(),
      durationSec: z.number().positive(),
      width: z.number().int().positive(),
      height: z.number().int().positive(),
      crf: z.number().int().min(0),
    })
    .optional(),
  poster: z.object({ bytes: z.number().int().positive() }).optional(),
  references: referencesSchema,
  voice: voiceSchema.optional().catch(undefined),
})
export type StudioReport = z.infer<typeof studioReportSchema>

export const STUDIO_STATES = ['running', 'done', 'gated', 'failed', 'absent'] as const

export const studioStateSchema = z.object({
  state: z.enum(STUDIO_STATES),
  reasons: z.array(z.string()).optional(),
  report: studioReportSchema.optional(),
})
export type StudioState = z.infer<typeof studioStateSchema>

export type CraftSettings = {
  reelPipeline: ReelPipelineId
  craftProfileName: string
  studioDailySpendCapUsd: number
}

export type CraftDeps = {
  /** Null when STUDIO_BOX_URL or its token is not set: craft jobs wait for it. */
  client: StudioClient | null
  settings: () => Promise<CraftSettings>
  resolveProfile: (name: string) => Promise<ResolvedCraftProfile>
}

const clip = (text: string) => (text.length > TEXT_MAX ? `${text.slice(0, TEXT_MAX - 1)}…` : text)

/** What the worker knows about the item beyond its links, as plain lines for the box's research step. */
export function evidenceText(facts: ItemFacts): string | undefined {
  const lines: string[] = []
  const { repo, hn, reddit, youtube, paper, article } = facts
  if (repo) {
    const name = [repo.owner, repo.name].filter(Boolean).join('/')
    if (name)
      lines.push(`GitHub repository ${name}${repo.description ? `: ${repo.description}` : ''}`)
    const stats = [
      repo.stars !== undefined ? `${repo.stars} stars` : null,
      repo.forks !== undefined ? `${repo.forks} forks` : null,
      repo.language ? `language ${repo.language}` : null,
      repo.latestRelease ? `latest release ${repo.latestRelease}` : null,
    ].filter(Boolean)
    if (stats.length) lines.push(`Repository stats: ${stats.join(', ')}`)
    if (repo.topics?.length) lines.push(`Topics: ${repo.topics.join(', ')}`)
  }
  if (hn) {
    lines.push(`Hacker News: ${hn.points ?? 0} points, ${hn.comments ?? 0} comments`)
    if (hn.topComment) lines.push(`Top Hacker News comment: ${hn.topComment}`)
  }
  if (reddit) {
    lines.push(
      `Reddit${reddit.subreddit ? ` r/${reddit.subreddit}` : ''}: ${reddit.upvotes ?? 0} upvotes, ${
        reddit.comments ?? 0
      } comments`,
    )
    if (reddit.text) lines.push(`Post: ${reddit.text}`)
    if (reddit.topComment) lines.push(`Top Reddit comment: ${reddit.topComment}`)
  }
  if (youtube) {
    lines.push(
      `YouTube video${youtube.channel ? ` by ${youtube.channel}` : ''}${
        youtube.views !== undefined ? `, ${youtube.views} views` : ''
      }${youtube.duration ? `, ${youtube.duration}` : ''}`,
    )
  }
  if (paper) {
    if (paper.authors?.length) lines.push(`Paper authors: ${paper.authors.join(', ')}`)
    if (paper.abstract) lines.push(`Abstract: ${paper.abstract}`)
  }
  if (article) {
    const by = [article.site, article.author].filter(Boolean).join(', ')
    if (by) lines.push(`Article: ${by}`)
  }
  return lines.length > 0 ? lines.join('\n') : undefined
}

export const STORY_MAX_CHARS = 20_000
const STORY_HEADING = 'Text of the item itself (article or transcript), saved at ingest:'

/** Ingest's saved article or transcript text, whole chunks in order, within the box's body cap. */
export function storyText(
  chunks: readonly string[] | undefined,
  max = STORY_MAX_CHARS,
): string | undefined {
  const kept: string[] = []
  let used = STORY_HEADING.length
  for (const raw of chunks ?? []) {
    const chunk = raw.trim()
    if (!chunk) continue
    const room = max - used - 2
    if (chunk.length > room) {
      if (kept.length === 0 && room > 0) kept.push(chunk.slice(0, room))
      break
    }
    kept.push(chunk)
    used += chunk.length + 2
  }
  return kept.length > 0 ? [STORY_HEADING, ...kept].join('\n\n') : undefined
}

/** The item's stats and its own saved text: the story chunk the box's plan reads first. */
export function jobEvidence(
  item: Pick<ItemForRender, 'facts' | 'storyChunks'>,
): string | undefined {
  const parts = [evidenceText(item.facts), storyText(item.storyChunks)].filter(
    (part): part is string => Boolean(part),
  )
  return parts.length > 0 ? parts.join('\n\n') : undefined
}

function hasProtocol(value: string, allowed: readonly string[]): boolean {
  try {
    return allowed.includes(new URL(value).protocol)
  } catch {
    return false
  }
}

const isHttps = (value: string) => hasProtocol(value, ['https:'])
const isHttpUrl = (value: string) => hasProtocol(value, ['https:', 'http:'])
const httpHref = (value: string) => (isHttpUrl(value) ? new URL(value).href : null)

export function jobImages(item: Pick<ItemForRender, 'images'>): StudioJob['images'] {
  return item.images
    .filter((image) => image.role !== 'junk' && isHttps(image.url))
    .slice(0, MAX_JOB_IMAGES)
    .map((image) => ({
      url: image.url,
      ...(image.alt ? { alt: image.alt.slice(0, ALT_MAX) } : {}),
      ...(image.width ? { width: image.width } : {}),
      ...(image.height ? { height: image.height } : {}),
    }))
}

export function jobBroll(picks: readonly BrollPick[]): StudioJob['broll'] {
  const seen = new Set<string>()
  const out: StudioJob['broll'] = []
  for (const pick of picks) {
    const id = String(pick.id)
    if (seen.has(id)) continue
    if (!isHttps(pick.url) || !isHttps(pick.creatorUrl) || !isHttps(pick.pageUrl)) continue
    seen.add(id)
    out.push({
      id,
      url: pick.url,
      creator: pick.creator.slice(0, 200),
      creatorUrl: pick.creatorUrl,
      pageUrl: pick.pageUrl,
      ...(pick.seconds > 0 ? { duration: pick.seconds } : {}),
    })
    if (out.length >= MAX_JOB_BROLL) break
  }
  return out
}

/** The item's other links for the box's research step: valid http(s), unique, never the canonical URL. */
export function jobMentions(
  item: Pick<ItemForRender, 'canonicalUrl' | 'mentions'>,
): NonNullable<StudioJob['mentions']> {
  const canonical = httpHref(item.canonicalUrl)
  const seen = new Set<string>(canonical ? [canonical] : [])
  const out: NonNullable<StudioJob['mentions']> = []
  for (const mention of item.mentions) {
    const href = mention.url ? httpHref(mention.url) : null
    if (!href || !SOURCES.includes(mention.source) || seen.has(href)) continue
    seen.add(href)
    out.push({
      source: mention.source,
      url: href,
      ...(mention.title ? { title: mention.title.slice(0, TITLE_MAX) } : {}),
    })
    if (out.length >= MAX_JOB_MENTIONS) break
  }
  return out
}

const scriptHookSchema = z.object({ hook: z.string() })

function angleText(raw: string | null | undefined, max: number): string | undefined {
  const text = raw?.replace(/\s+/g, ' ').trim() ?? ''
  if (!text) return undefined
  return text.length <= max ? text : `${text.slice(0, max - 1).trimEnd()}\u2026`
}

/** The hook and TLDR ingest already wrote, so the box's hook stage can start from them. */
export function jobAngle(
  item: Pick<ItemForRender, 'script' | 'tldr'>,
): NonNullable<StudioJob['angle']> | null {
  const parsed = scriptHookSchema.safeParse(item.script)
  const hook = angleText(parsed.success ? parsed.data.hook : null, ANGLE_MAX.hook)
  const summary = angleText(item.tldr, ANGLE_MAX.summary)
  if (!hook && !summary) return null
  return { ...(hook ? { hook } : {}), ...(summary ? { summary } : {}) }
}

export function buildStudioJob(input: {
  jobId: string
  item: ItemForRender & { source: Source }
  resolved: ResolvedCraftProfile
  broll: readonly BrollPick[]
}): StudioJob {
  const { item, resolved } = input
  const evidence = jobEvidence(item)
  const angle = jobAngle(item)
  return {
    jobId: input.jobId,
    itemId: item.id,
    canonicalUrl: item.canonicalUrl,
    title: containerTitle(item.title).slice(0, TITLE_MAX),
    source: item.source,
    ...(item.kind ? { itemKind: item.kind } : {}),
    ...(evidence ? { evidence } : {}),
    images: jobImages(item),
    broll: jobBroll(input.broll),
    ...mentionsField(item),
    ...(angle ? { angle } : {}),
    profile: resolved.profile,
    models: resolved.models,
    prompts: resolved.prompts,
    promptSet: resolved.promptSetHash,
    profileRef: `${resolved.name}@${resolved.version}`,
    scriptPrompts: resolved.scriptPrompts,
  }
}

function mentionsField(item: Pick<ItemForRender, 'canonicalUrl' | 'mentions'>) {
  const mentions = jobMentions(item)
  return mentions.length > 0 ? { mentions } : {}
}

/**
 * The first prompt the box would refuse the job for: a script row of the catalog, or an author
 * slot the profile does not pin. Null when none is missing. Names only, never text.
 */
export function missingPrompt(resolved: ResolvedCraftProfile): string | null {
  for (const name of Object.keys(PROMPT_CATALOG)) {
    if (!resolved.scriptPrompts[name]) return name
  }
  for (const slot of AUTHOR_PROMPT_SLOTS) {
    if (!resolved.prompts[slot]) return slot
  }
  return null
}

/** One `llm` row per report entry: role, model and the profile pins ride along in meta. */
export function craftSpendRows(report: StudioReport, renderKey: string): SpendInput[] {
  return report.llm
    .filter((row) => row.calls > 0)
    .map((row) => ({
      category: 'llm' as const,
      units: row.inputTokens + row.outputTokens,
      costUsd: row.costUsd,
      meta: {
        role: row.role,
        model: row.model,
        profile: report.profile,
        promptSet: report.promptSet,
        pipeline: CRAFT_PIPELINE,
        renderKey,
        provider: 'anthropic',
        calls: row.calls,
        peak: row.peak,
        inputTokens: row.inputTokens,
        outputTokens: row.outputTokens,
        cacheReadTokens: row.cacheReadTokens,
        cacheWriteTokens: row.cacheWriteTokens,
      },
    }))
}

/** The narration's GPU bill as a `tts` row, or null when the box reports none. */
export function craftVoiceSpendRow(report: StudioReport, renderKey: string): SpendInput | null {
  const { voice } = report
  if (!voice || !(voice.gpuUsd > 0)) return null
  return {
    category: 'tts',
    units: voice.seconds,
    costUsd: voice.gpuUsd,
    meta: {
      renderKey,
      provider: voice.engine === 'qwen' ? 'qwen-genz' : voice.engine,
      pipeline: CRAFT_PIPELINE,
      unit: 'seconds',
      fallbackUsed: voice.fallbackUsed,
    },
  }
}

/**
 * What an attempt that ended without a box report is booked at, so the daily cap does not
 * undercount: the profile's per-reel budget, flagged as an estimate.
 */
export function craftEstimateSpendRow(input: {
  perReelUsd: number
  renderKey: string
  profile: string
  reason: CraftAttemptReason
}): SpendInput {
  return {
    category: 'llm',
    units: 0,
    costUsd: input.perReelUsd,
    meta: {
      pipeline: CRAFT_PIPELINE,
      renderKey: input.renderKey,
      profile: input.profile,
      estimated: true,
      reason: input.reason,
      provider: 'anthropic',
    },
  }
}

export const CRAFT_ATTEMPT_REASONS = [
  'gated',
  'failed',
  'absent',
  'timeout',
  'too_large',
  'bad_report',
  'no_source',
] as const
export type CraftAttemptReason = (typeof CRAFT_ATTEMPT_REASONS)[number]

/** One craft attempt that did not ship; `at` is when it ended. Reasons are rule names, never text. */
export type CraftAttemptRecord = {
  n: number
  reason: CraftAttemptReason
  reasons: string[]
  at: string
}

export type CraftFallback = { reason: CraftAttemptReason; reasons?: string[] }

const attemptRecordSchema = z.object({
  n: z.number().int().min(1),
  reason: z.enum(CRAFT_ATTEMPT_REASONS),
  reasons: z.array(z.string()).catch([]),
  at: z.string(),
})

/** The attempt history stored in a render row's meta; anything malformed is dropped. */
export function attemptsOf(
  meta: unknown,
  key: 'attempts' | 'earlier' = 'attempts',
): CraftAttemptRecord[] {
  const list =
    typeof meta === 'object' && meta !== null ? (meta as Record<string, unknown>)[key] : null
  if (!Array.isArray(list)) return []
  return list.flatMap((entry) => {
    const parsed = attemptRecordSchema.safeParse(entry)
    return parsed.success ? [parsed.data] : []
  })
}

/** Names, versions, hashes and numbers: nothing here may carry prompt or script text. */
export function pipelineMeta(
  report: StudioReport | undefined,
  extra: {
    fallback?: CraftFallback
    profile?: string
    attempts?: readonly CraftAttemptRecord[]
    earlier?: readonly CraftAttemptRecord[]
    /** Where the run trace sits in the private traces bucket: a pointer, never the trace. */
    traceKey?: string
  } = {},
): Record<string, unknown> {
  const meta: Record<string, unknown> = { pipeline: CRAFT_PIPELINE }
  if (extra.profile) meta.profile = extra.profile
  if (extra.traceKey) meta.traceKey = extra.traceKey
  if (report) {
    const sum = (pick: (row: StudioReport['llm'][number]) => number) =>
      report.llm.reduce((total, row) => total + pick(row), 0)
    Object.assign(meta, {
      profile: report.profile,
      promptSet: report.promptSet,
      kitVersion: report.kitVersion,
      prompts: report.prompts,
      stages: report.stages,
      costUsd: report.totalUsd,
      tokens: {
        input: sum((r) => r.inputTokens),
        output: sum((r) => r.outputTokens),
        cacheRead: sum((r) => r.cacheReadTokens),
        cacheWrite: sum((r) => r.cacheWriteTokens),
      },
      llm: report.llm,
      fallbacks: report.fallbacks.map((f) => ({ sceneId: f.sceneId, reason: clip(f.reason) })),
      gateReasons: report.gateReasons.map(clip),
      warnings: report.warnings.map(clip),
      pexelsCredits: report.pexelsCredits,
      ...(report.video ? { video: report.video } : {}),
    })
  }
  if (extra.attempts?.length) {
    meta.attempts = extra.attempts.map((a) => ({
      n: a.n,
      reason: a.reason,
      reasons: a.reasons.map(clip),
      at: a.at,
    }))
  }
  if (extra.earlier?.length) meta.earlier = extra.earlier
  if (extra.fallback) {
    meta.fallback = {
      reason: extra.fallback.reason,
      ...(extra.fallback.reasons?.length ? { reasons: extra.fallback.reasons.map(clip) } : {}),
    }
  }
  return meta
}

/** The `render.credits` rows of a craft reel; `craft` makes the Instagram caption use the craft credit line. */
export function craftCredits(report: StudioReport): Record<string, unknown>[] {
  const seen = new Set<string>()
  const out: Record<string, unknown>[] = []
  for (const credit of report.pexelsCredits) {
    if (seen.has(credit.pageUrl)) continue
    seen.add(credit.pageUrl)
    out.push({
      kind: 'stock',
      provider: 'pexels',
      creator: credit.creator,
      creatorUrl: credit.creatorUrl,
      url: credit.pageUrl,
      craft: true,
    })
  }
  for (const reference of report.references) {
    if (seen.has(reference.url)) continue
    seen.add(reference.url)
    out.push({
      kind: 'source',
      title: reference.title,
      url: reference.url,
      host: reference.host,
      sourceKind: reference.kind,
    })
  }
  return out
}
