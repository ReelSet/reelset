import {
  llmRowsFromCalls,
  reportSchema,
  type ModelCard,
  type Report,
  type ReportCall,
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
  video?: NonNullable<Report['video']>
  poster?: NonNullable<Report['poster']>
}

const clip = (text: string) => (text.length > MAX_TEXT ? text.slice(0, MAX_TEXT) : text)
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
    ...(input.video ? { video: input.video } : {}),
    ...(input.poster ? { poster: input.poster } : {}),
  })
  if (opts.promptTexts && containsPromptText(JSON.stringify(report), opts.promptTexts)) {
    throw new Error('the report would carry prompt text')
  }
  return report
}
