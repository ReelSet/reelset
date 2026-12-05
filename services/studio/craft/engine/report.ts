import {
  llmRowsFromCalls,
  reportReferenceSchema,
  reportSchema,
  type ModelCard,
  type Report,
  type ReportCall,
  type ReportReference,
  type ReportVoice,
  MAX_REPORT_REFERENCES,
} from '../../contract/job'
import { Meter, isPeak, type CallRecord } from './meter'

const MAX_TEXT = 300
const WINDOW = 40
const STRIDE = 8

/** A Meter that also keeps each call with its model and peak flag, which the report needs. */
export class RecordingMeter extends Meter {
  readonly calls: ReportCall[] = []

  constructor(
    budgetUsd: number,
    private readonly models: Record<string, ModelCard>,
    private readonly now: () => Date = () => new Date(),
  ) {
    super(budgetUsd)
  }

  override add(rec: CallRecord): void {
    super.add(rec)
    this.calls.push({
      role: rec.role,
      model: rec.model,
      input: rec.input,
      output: rec.output,
      cacheRead: rec.cacheRead,
      cacheWrite: rec.cacheWrite,
      usd: rec.usd,
      peak: isPeak(this.models[rec.model]?.price.peak, this.now()),
    })
  }
}

export type ReportClip = { creator: string; creatorUrl: string; pageUrl: string }

export type ReportInput = {
  jobId: string
  itemId: string
  /** `name@version` of the craft profile the worker resolved. */
  profile: string
  promptSet: string
  kitVersion: number
  prompts: { slot: string; name: string; version: number; sha256: string }[]
  stages: { name: string; ms: number; ok: boolean }[]
  meter: RecordingMeter
  gateReasons: string[]
  warnings: string[]
  fallbacks: { id: string; reason: string }[]
  /** The clips the reel uses, in any order, repeats allowed. */
  clips: ReportClip[]
  /** The pages the end card cites, in card order. */
  references?: ReportReference[]
  voice?: ReportVoice
  video?: NonNullable<Report['video']>
  poster?: NonNullable<Report['poster']>
}

const MAX_HOST = 200
const clip = (text: string) => (text.length > MAX_TEXT ? text.slice(0, MAX_TEXT) : text)
const isHttp = (url: string) => /^https?:\/\//i.test(url)
const unique = (items: string[]) => [...new Set(items.map(clip))]

/**
 * True when `haystack` holds a run of 40 characters copied from any of the prompts. A cheap
 * guard, not a proof: it backs the report's structural promise of names, versions and numbers.
 */
export function containsPromptText(haystack: string, prompts: readonly string[]): boolean {
  for (const text of prompts) {
    for (let i = 0; i + WINDOW <= text.length; i += STRIDE) {
      const part = text.slice(i, i + WINDOW)
      if (part.trim().length < WINDOW / 2) continue
      if (haystack.includes(part)) return true
    }
  }
  return false
}

/** Valid http(s) references only, once each: one odd link must never fail the whole report. */
function referencesForReport(references: readonly ReportReference[]): ReportReference[] {
  const seen = new Set<string>()
  const out: ReportReference[] = []
  for (const r of references) {
    const parsed = reportReferenceSchema.safeParse({
      ...r,
      title: clip(r.title),
      host: r.host.slice(0, MAX_HOST),
    })
    if (!parsed.success || !isHttp(r.url) || seen.has(r.url)) continue
    seen.add(r.url)
    out.push(parsed.data)
  }
  return out.slice(0, MAX_REPORT_REFERENCES)
}

export function buildReport(
  input: ReportInput,
  opts: { promptTexts?: readonly string[] } = {},
): Report {
  const seen = new Set<string>()
  const pexelsCredits = input.clips.filter((c) => {
    if (seen.has(c.pageUrl)) return false
    seen.add(c.pageUrl)
    return true
  })
  const report = reportSchema.parse({
    jobId: input.jobId,
    itemId: input.itemId,
    pipeline: 'studio-craft',
    profile: input.profile,
    promptSet: input.promptSet,
    kitVersion: input.kitVersion,
    prompts: input.prompts,
    stages: input.stages,
    llm: llmRowsFromCalls(input.meter.calls),
    totalUsd: input.meter.spentUsd,
    fallbacks: input.fallbacks.map((f) => ({ sceneId: f.id, reason: clip(f.reason) })),
    gateReasons: unique(input.gateReasons),
    warnings: unique(input.warnings),
    pexelsCredits: pexelsCredits.map((c) => ({
      creator: c.creator,
      creatorUrl: c.creatorUrl,
      pageUrl: c.pageUrl,
    })),
    references: referencesForReport(input.references ?? []),
    ...(input.voice ? { voice: input.voice } : {}),
    ...(input.video ? { video: input.video } : {}),
    ...(input.poster ? { poster: input.poster } : {}),
  })
  if (opts.promptTexts && containsPromptText(JSON.stringify(report), opts.promptTexts)) {
    throw new Error('the report would carry prompt text')
  }
  return report
}
