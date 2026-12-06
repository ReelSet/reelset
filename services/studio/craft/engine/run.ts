import { join } from 'node:path'
import type { Logger } from 'pino'
import type { Report, ResolvedPrompt, StudioCraftJob } from '../../contract/job'
import type { StudioScript } from '../../pipeline/shared'
import type { Reference, ReferenceLink } from '../../pipeline/speech'
import { slotPrompts, type AuthorReel, type AuthorResult } from './author'
import type { Assembled, Finalized } from './assemble'
import type { BrollOutput } from './broll'
import type { ImagesOutput } from './images'
import { createLlm, type Llm, type LlmOptions } from './llm'
import { BudgetExceededError } from './meter'
import { RecordingMeter, buildReport, containsPromptText } from './report'
import { TraceCollector } from './trace'
import type { VoiceOutput } from './voice'

export const FINAL_VIDEO = join('out', 'final.mp4')
export const POSTER = join('out', 'poster.jpg')

const MAX_REASON = 300
const MAX_LOGGED_MESSAGE = 200
const CODE = /^[a-z][a-z_]{0,29}$/

/** The job as the box runs it: the shared contract plus the profile name and the script prompts. */
export type RunJob = StudioCraftJob & {
  profileRef: string
  scriptPrompts: Record<string, ResolvedPrompt>
}

export type TracedLlm = {
  callRole(
    role: Parameters<Llm['callRole']>[0],
    content: Parameters<Llm['callRole']>[1],
    meta?: { label?: string },
  ): ReturnType<Llm['callRole']>
}

export type StageCtx = {
  job: RunJob
  jobDir: string
  /** Folders the stages fill; assemble moves them into the project's public/. */
  assets: { root: string; audio: string; media: string; broll: string }
  log: Logger
  meter: RecordingMeter
  /** The run trace: what the stages add to it is what the admin panel shows. */
  trace: TraceCollector
  /**
   * A model client with this shared system text; every call is metered against the job budget
   * and recorded once in the trace, under the call's `label` when the caller has one.
   */
  makeLlm: (system: string) => TracedLlm
  /** The craft prompt rows by slot. */
  slots: ReturnType<typeof slotPrompts>
  /** The script pipeline's prompt rows by name. */
  scriptPrompts: Record<string, string>
  signal: AbortSignal
}

export type ScriptResult = {
  script: StudioScript
  references: Reference[]
  /** The same pages with their urls: what the report hands to the website. */
  referenceLinks: ReferenceLink[]
  /** Reference title to full URL, for the end card. */
  urls: Map<string, string>
  /** The fact ledger as plain lines, for the honesty lint. */
  facts: string
  end: { name: string; subtitle: string }
  gate: { ok: boolean; reasons: string[]; warnings: string[] }
}

export type EncodeOutput = {
  bytes: number
  durationSec: number
  width: number
  height: number
  crf: number
  posterBytes: number
}

export type Stages = {
  script(ctx: StageCtx): Promise<ScriptResult>
  voice(ctx: StageCtx, script: ScriptResult): Promise<VoiceOutput>
  images(ctx: StageCtx): Promise<ImagesOutput>
  broll(ctx: StageCtx): Promise<BrollOutput>
  assemble(
    ctx: StageCtx,
    input: { script: ScriptResult; voice: VoiceOutput; images: ImagesOutput; broll: BrollOutput },
  ): Promise<Assembled>
  author(ctx: StageCtx, input: { reel: AuthorReel; assembled: Assembled }): Promise<AuthorResult>
  finalize(
    ctx: StageCtx,
    input: { authored: AuthorResult; assembled: Assembled },
  ): Promise<Finalized>
  render(ctx: StageCtx): Promise<void>
  encode(ctx: StageCtx): Promise<EncodeOutput>
}

export type RunDeps = {
  stages: Stages
  logger: Logger
  env?: Record<string, string | undefined>
  now?: () => number
  createLlm?: (opts: LlmOptions) => Pick<Llm, 'callRole'>
}

export type RunOutcome =
  | { state: 'done'; report: Report; video: string; poster: string }
  | { state: 'gated'; reasons: string[]; report: Report }
  | { state: 'failed'; reasons: string[]; report: Report | null }

class AbortedError extends Error {
  constructor() {
    super('the job was aborted')
    this.name = 'AbortedError'
  }
}

/** Why a stage failed, as a short id: the stage plus a code or the error's class. */
function reasonFor(stage: string, err: unknown): string {
  if (err instanceof AbortedError) return 'aborted'
  const code = (err as { code?: unknown } | null)?.code
  if (typeof code === 'string' && CODE.test(code)) return `${stage}:${code}`
  return `${stage}:${err instanceof Error ? err.name : 'Error'}`
}

const clip = (text: string, max = MAX_REASON) => (text.length > max ? text.slice(0, max) : text)

const MAX_TRACE_ERROR = 500
const NO_USAGE = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }

/**
 * Runs one job through the engine stages in their fixed order: script (and its truth gate), voice,
 * images, b-roll, assemble, author (and its gate), render and encode. It never throws: every
 * outcome is `done`, `gated` (with the reasons) or `failed`, each with the report of what ran.
 */
export async function runJob(
  input: { job: RunJob; jobDir: string; signal: AbortSignal },
  deps: RunDeps,
): Promise<RunOutcome> {
  const { job, jobDir, signal } = input
  const now = deps.now ?? Date.now
  const log = deps.logger.child({
    jobId: job.jobId,
    itemId: job.itemId,
    pipeline: 'studio-craft',
    profile: job.profileRef,
  })
  const meter = new RecordingMeter(job.profile.budget.perReelUsd, job.models, () => new Date(now()))
  const trace = new TraceCollector({ job, now: () => new Date(now()) })
  const promptTexts = [
    ...Object.values(job.prompts).flatMap((p) => (p ? [p.content] : [])),
    ...Object.values(job.scriptPrompts).map((p) => p.content),
  ]
  const safeMessage = (err: unknown): string => {
    const text = err instanceof Error ? err.message : String(err)
    return containsPromptText(text, promptTexts)
      ? '[withheld: carries prompt text]'
      : clip(text, MAX_LOGGED_MESSAGE)
  }

  const stagesDone: { name: string; ms: number; ok: boolean }[] = []
  const warnings: string[] = []
  const gateReasons: string[] = []
  let fallbacks: { id: string; reason: string }[] = []
  let clips: Finalized['usedClips'] = []
  let references: ReferenceLink[] = []
  let voiceSummary: Report['voice']
  let video: Report['video']
  let poster: Report['poster']

  let slots: StageCtx['slots'] | null = null
  const prompts = () => [
    ...(slots?.promptRefs ?? []),
    ...Object.values(job.scriptPrompts).map((p) => ({
      slot: 'script',
      name: p.name,
      version: p.version,
      sha256: p.sha256,
    })),
  ]

  const report = (): Report | null => {
    try {
      return buildReport(
        {
          jobId: job.jobId,
          itemId: job.itemId,
          profile: job.profileRef,
          promptSet: job.promptSet,
          kitVersion: job.profile.kit.version,
          prompts: prompts(),
          stages: stagesDone,
          meter,
          gateReasons,
          warnings,
          fallbacks,
          clips,
          references,
          voice: voiceSummary,
          video,
          poster,
        },
        { promptTexts },
      )
    } catch (err) {
      log.error({ err: safeMessage(err) }, 'report could not be built')
      return null
    }
  }

  const finishFailed = (reasons: string[]): RunOutcome => ({
    state: 'failed',
    reasons: reasons.map((r) => clip(r)),
    report: report(),
  })
  const finishGated = (reasons: string[]): RunOutcome => {
    const built = report()
    const clipped = reasons.map((r) => clip(r))
    return built
      ? { state: 'gated', reasons: clipped, report: built }
      : finishFailed(['report:unbuildable'])
  }

  try {
    slots = slotPrompts(job.prompts)
  } catch (err) {
    log.warn({ err: safeMessage(err) }, 'prompts rejected')
    return finishFailed([reasonFor('prompts', err)])
  }

  const root = join(jobDir, '.assets')
  const ctx: StageCtx = {
    job,
    jobDir,
    assets: {
      root,
      audio: join(root, 'audio'),
      media: join(root, 'media'),
      broll: join(root, 'broll'),
    },
    log,
    meter,
    trace,
    makeLlm: (system) => {
      const llm = (deps.createLlm ?? createLlm)({
        jobId: job.jobId,
        roles: job.profile.roles,
        models: job.models,
        system,
        meter,
        env: deps.env,
        logger: log,
      })
      return {
        async callRole(role, content, meta) {
          const model = job.profile.roles[role]?.model ?? role
          const base = {
            stage: trace.stage,
            role,
            label: meta?.label ?? null,
            model,
            apiModel: job.models[model]?.apiModel ?? null,
            system,
            content,
          }
          const started = Date.now()
          try {
            const out = await llm.callRole(role, content)
            trace.recordCall({
              ...base,
              reply: out.text,
              error: null,
              usage: out.usage,
              usd: out.usd,
              ms: Date.now() - started,
              attempts: out.attempts,
              stop: out.stop,
            })
            return out
          } catch (err) {
            const detail = err instanceof Error ? `${err.name}: ${err.message}` : String(err)
            trace.recordCall({
              ...base,
              reply: null,
              error: clip(detail, MAX_TRACE_ERROR),
              usage: NO_USAGE,
              usd: 0,
              ms: Date.now() - started,
              attempts: 0,
              stop: null,
            })
            throw err
          }
        },
      }
    },
    slots,
    scriptPrompts: Object.fromEntries(
      Object.entries(job.scriptPrompts).map(([name, p]) => [name, p.content]),
    ),
    signal,
  }

  async function stage<T>(
    name: string,
    fn: () => Promise<T>,
    ok?: (out: T) => boolean,
  ): Promise<T> {
    if (signal.aborted) throw new AbortedError()
    const started = now()
    const slot = { name, ms: 0, ok: false }
    stagesDone.push(slot)
    log.info({ stage: name }, 'stage start')
    try {
      const out = await fn()
      slot.ms = now() - started
      slot.ok = ok ? ok(out) : true
      log.info({ stage: name, ms: slot.ms, ok: slot.ok }, 'stage done')
      return out
    } catch (err) {
      slot.ms = now() - started
      log.warn(
        { stage: name, ms: slot.ms, errName: (err as Error)?.name, err: safeMessage(err) },
        'stage failed',
      )
      throw err
    }
  }

  let current = 'job'
  const at = async <T>(name: string, fn: () => Promise<T>, ok?: (out: T) => boolean) => {
    current = name
    trace.stage = name
    return stage(name, fn, ok)
  }

  try {
    const script = await at(
      'script',
      () => deps.stages.script(ctx),
      (s) => s.gate.ok,
    )
    warnings.push(...script.gate.warnings)
    trace.setScript(script.script, script.gate)
    if (!script.gate.ok) {
      gateReasons.push(...script.gate.reasons)
      log.warn({ reasons: script.gate.reasons }, 'script gate stopped the job')
      return finishGated(script.gate.reasons)
    }

    references = script.referenceLinks

    const voice = await at('voice', () => deps.stages.voice(ctx, script))
    voiceSummary = {
      engine: voice.engine,
      fallbackUsed: voice.fallbackUsed,
      gpuUsd: voice.gpuUsd,
      seconds: voice.audioSeconds,
    }
    if (voice.fallbackUsed) warnings.push('voice-fallback-edge')

    const images = await at('images', () => deps.stages.images(ctx))
    if (images.skipped.length > 0) warnings.push(`images-skipped:${images.skipped.length}`)
    if (job.profile.stages.screenshot && ['unavailable', 'failed'].includes(images.screenshot)) {
      warnings.push(`screenshot-${images.screenshot}`)
    }

    const broll = await at('broll', () => deps.stages.broll(ctx))
    if (broll.skipped.length > 0) warnings.push(`broll-skipped:${broll.skipped.length}`)

    const assembled = await at('assemble', () =>
      deps.stages.assemble(ctx, { script, voice, images, broll }),
    )
    warnings.push(...assembled.warnings)

    const authored = await at(
      'author',
      () => deps.stages.author(ctx, { reel: assembled.reel, assembled }),
      (a) => a.gate.ok,
    )
    fallbacks = authored.report.fallbacks
    trace.setFallbacks(fallbacks)
    const max = job.profile.gate.maxFallbackScenes
    const reasons = [...authored.gate.reasons]
    if (authored.gate.fallbackCount > max) {
      reasons.push(`gate:fallbacks:${authored.gate.fallbackCount}>${max}`)
    }
    if (!authored.gate.ok || authored.gate.fallbackCount > max) {
      const unique = [...new Set(reasons)]
      gateReasons.push(...unique)
      log.warn({ reasons: unique }, 'author gate stopped the job')
      return finishGated(unique)
    }

    await at('render', async () => {
      const finalized = await deps.stages.finalize(ctx, { authored, assembled })
      clips = finalized.usedClips
      await deps.stages.render(ctx)
    })
    const encoded = await at('encode', () => deps.stages.encode(ctx))
    video = {
      bytes: encoded.bytes,
      durationSec: encoded.durationSec,
      width: encoded.width,
      height: encoded.height,
      crf: encoded.crf,
    }
    poster = { bytes: encoded.posterBytes }

    const built = report()
    if (!built) return finishFailed(['report:unbuildable'])
    try {
      const saved = await trace.write(jobDir)
      log.info({ ...saved, calls: trace.callCount }, 'trace written')
    } catch (err) {
      log.warn({ errName: (err as Error)?.name }, 'trace could not be written')
    }
    log.info({ totalUsd: +built.totalUsd.toFixed(4), bytes: encoded.bytes }, 'job done')
    return {
      state: 'done',
      report: built,
      video: join(jobDir, FINAL_VIDEO),
      poster: join(jobDir, POSTER),
    }
  } catch (err) {
    if (err instanceof BudgetExceededError) {
      log.warn({ spentUsd: +err.spentUsd.toFixed(4), budgetUsd: err.budgetUsd }, 'budget spent')
      gateReasons.push('budget')
      return finishGated(['budget'])
    }
    return finishFailed([reasonFor(current, err)])
  }
}
