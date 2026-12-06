import { createHash } from 'node:crypto'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import {
  TRACE_FILE,
  TRACE_MAX_BYTES,
  TRACE_STRING_MAX,
  TRACE_VERSION,
  capString,
  type RunTrace,
  type TraceCall,
  type TracePromptRef,
  type TraceVoiceAttempt,
} from '../../contract/trace'
import type { StudioCraftJob } from '../../contract/job'
import type { FactLedger, StudioScript } from '../../pipeline/shared'
import { QWEN_TAKES, sceneSpeech } from '../../pipeline/speech'
import type { LlmContent } from './llm'
import type { TokenUsage } from './meter'
import type { SynthFn, SynthRequest, Timeline } from './voice'

const WINDOW = 40
const SAMPLES = 16
const MIN_WHOLE = 12
const SHRINK_STEPS = [TRACE_STRING_MAX, 50_000, 10_000, 2_000]

export const sha256Hex = (value: string) => createHash('sha256').update(value).digest('hex')

type PromptText = { ref: TracePromptRef; content: string }

/**
 * Which prompt rows went into `haystack`: a row counts when a run of its own text shows up in
 * it. Rows are templates, so windows that hold a placeholder are skipped. A cheap attribution,
 * not a proof; it is only ever used to label a call in the trace.
 */
export function matchPrompts(haystack: string, prompts: readonly PromptText[]): TracePromptRef[] {
  const out: TracePromptRef[] = []
  for (const { ref, content } of prompts) {
    if (hasRun(haystack, content)) out.push(ref)
  }
  return out
}

function hasRun(haystack: string, content: string): boolean {
  const body = content.trim()
  if (body.length < MIN_WHOLE) return false
  if (body.length < WINDOW) return haystack.includes(body)
  const step = Math.max(8, Math.floor((body.length - WINDOW) / SAMPLES))
  for (let i = 0; i + WINDOW <= body.length; i += step) {
    const part = body.slice(i, i + WINDOW)
    if (/[{}$]/.test(part) || part.trim().length < WINDOW / 2) continue
    if (haystack.includes(part)) return true
  }
  return false
}

/** Splits consecutive segments into takes of about equal length: the Qwen service's `group_parts`. */
export function groupTakes(lengths: readonly number[], chunks: number): number[][] {
  const n = lengths.length
  if (n === 0) return []
  const wanted = Math.max(1, Math.min(chunks, n))
  const total = lengths.reduce((sum, len) => sum + len, 0)
  const groups: number[][] = []
  let current: number[] = []
  let done = 0
  for (let i = 0; i < n; i++) {
    current.push(i)
    done += lengths[i]!
    const leftParts = n - i - 1
    const leftGroups = wanted - groups.length - 1
    const target = (total * (groups.length + 1)) / wanted
    const closest = leftParts > 0 && done + lengths[i + 1]! / 2 >= target
    if (leftGroups > 0 && (closest || leftParts === leftGroups)) {
      groups.push(current)
      current = []
    }
  }
  if (current.length > 0) groups.push(current)
  return groups
}

export const codePoints = (value: string) => [...value].length

type Capped<T> = { value: T; cut: boolean }

function capDeep<T>(value: T, max: number): Capped<T> {
  let cut = false
  const walk = (node: unknown): unknown => {
    if (typeof node === 'string') {
      if (node.length > max) cut = true
      return capString(node, max)
    }
    if (Array.isArray(node)) return node.map(walk)
    if (node && typeof node === 'object') {
      return Object.fromEntries(Object.entries(node).map(([k, v]) => [k, walk(v)]))
    }
    return node
  }
  return { value: walk(value) as T, cut }
}

export type TraceInit = {
  job: StudioCraftJob
  now?: () => Date
}

export type CallInput = {
  stage: string
  role: string
  label: string | null
  model: string
  apiModel: string | null
  system: string
  content: LlmContent
  reply: string | null
  error: string | null
  usage: TokenUsage
  usd: number
  ms: number
  attempts: number
  stop: string | null
}

/** A user message that carries images becomes its text blocks, with a marker for each image. */
export function contentText(content: LlmContent): string {
  if (typeof content === 'string') return content
  return content
    .map((block) => {
      if (block.type === 'text') return block.text
      if (block.type === 'image') return '[image]'
      return `[${block.type}]`
    })
    .join('\n\n')
}

/**
 * Collects one run's trace as the stages work. Every metered model call lands here once, in
 * order; the stages add their research, script and voice. It never throws into a stage: the
 * trace is for people, so a problem in here must not fail a reel.
 */
export class TraceCollector {
  /** The stage that is running now: set by the runner, read when a call is recorded. */
  stage = 'job'
  private readonly now: () => Date
  private readonly prompts: PromptText[]
  private readonly systems = new Map<string, string>()
  private readonly systemMatches = new Map<string, TracePromptRef[]>()
  private readonly calls: TraceCall[] = []
  private readonly trace: RunTrace

  constructor(init: TraceInit) {
    const { job } = init
    this.now = init.now ?? (() => new Date())
    this.prompts = [
      ...Object.entries(job.prompts).flatMap(([slot, p]) =>
        p
          ? [
              {
                ref: { slot, name: p.name, version: p.version, sha256: p.sha256 },
                content: p.content,
              },
            ]
          : [],
      ),
      ...Object.values(job.scriptPrompts).map((p) => ({
        ref: { slot: 'script', name: p.name, version: p.version, sha256: p.sha256 },
        content: p.content,
      })),
    ]
    const roles: RunTrace['inputs']['roles'] = {}
    for (const [role, cfg] of Object.entries(job.profile.roles)) {
      if (!cfg) continue
      roles[role] = {
        model: cfg.model,
        apiModel: job.models[cfg.model]?.apiModel ?? null,
        maxTokens: cfg.maxTokens,
        effort: cfg.effort ?? null,
        thinking: cfg.thinking ?? null,
      }
    }
    this.trace = {
      v: TRACE_VERSION,
      jobId: job.jobId,
      itemId: job.itemId,
      createdAt: this.now().toISOString(),
      inputs: {
        title: job.title,
        source: job.source,
        canonicalUrl: job.canonicalUrl,
        profile: job.profileRef,
        promptSet: job.promptSet,
        kitVersion: job.profile.kit.version,
        roles,
        evidence: job.evidence ?? null,
        angle: job.angle
          ? { hook: job.angle.hook ?? null, summary: job.angle.summary ?? null }
          : null,
        mentions: (job.mentions ?? []).map((m) => ({
          source: m.source,
          url: m.url,
          title: m.title ?? null,
        })),
        images: job.images.length,
        broll: job.broll.length,
        prompts: this.prompts.map((p) => p.ref),
      },
      research: { evidence: { requested: [], chunks: [] }, background: [], ledger: null },
      plan: null,
      hook: null,
      systems: {},
      calls: [],
      script: null,
      gate: null,
      fallbacks: [],
      voice: null,
      truncated: false,
    }
  }

  get callCount(): number {
    return this.calls.length
  }

  recordCall(input: CallInput): void {
    try {
      const systemSha = sha256Hex(input.system)
      if (!this.systems.has(systemSha)) {
        this.systems.set(systemSha, input.system)
        this.systemMatches.set(systemSha, matchPrompts(input.system, this.prompts))
      }
      const user = contentText(input.content)
      const fromUser = matchPrompts(user, this.prompts)
      const seen = new Set<string>()
      const prompts = [...(this.systemMatches.get(systemSha) ?? []), ...fromUser].filter((ref) => {
        const key = `${ref.slot}:${ref.name}@${ref.version}`
        if (seen.has(key)) return false
        seen.add(key)
        return true
      })
      this.calls.push({
        seq: this.calls.length + 1,
        stage: this.stage,
        role: input.role,
        label: input.label,
        model: input.model,
        apiModel: input.apiModel,
        systemSha,
        user,
        reply: input.reply,
        error: input.error,
        prompts,
        usage: input.usage,
        usd: input.usd,
        ms: input.ms,
        attempts: input.attempts,
        stop: input.stop,
        at: this.now().toISOString(),
      })
    } catch {
      // the trace must never fail a call
    }
  }

  setEvidence(
    requested: RunTrace['research']['evidence']['requested'],
    chunks: {
      id: string
      source: string
      label?: string
      sourceUrl?: string
      text: string
    }[],
  ): void {
    this.trace.research.evidence = {
      requested,
      chunks: chunks.map((c) => ({
        id: c.id,
        source: c.source,
        label: c.label ?? null,
        sourceUrl: c.sourceUrl ?? null,
        text: c.text,
      })),
    }
  }

  addBackground(call: RunTrace['research']['background'][number]): void {
    this.trace.research.background.push(call)
  }

  setPlan(plan: unknown): void {
    this.trace.plan = plan ?? null
  }

  setHook(chosen: string, strategy: string | null): void {
    this.trace.hook = { chosen, strategy }
  }

  setLedger(ledger: Pick<FactLedger, 'facts' | 'documents'>): void {
    this.trace.research.ledger = {
      facts: ledger.facts.map((f) => ({
        id: f.id,
        kind: f.kind,
        claim: f.claim,
        quote: f.quote,
        sourceUrl: f.sourceUrl,
        counterweight: f.counterweight === true,
      })),
      documents: ledger.documents.map((d) => ({ url: d.url, title: d.title, kind: d.kind })),
    }
  }

  setScript(
    script: Pick<StudioScript, 'title' | 'chapters' | 'caption' | 'scenes'>,
    gate: { ok: boolean; reasons: string[]; warnings: string[] },
  ): void {
    this.trace.script = {
      title: script.title,
      chapters: script.chapters,
      caption: script.caption,
      scenes: script.scenes.map((s) => ({
        id: s.id,
        theme: s.theme ?? null,
        chapter: s.chapter ?? null,
        text: s.text,
        facts: s.facts ?? [],
      })),
    }
    this.trace.gate = { ok: gate.ok, reasons: gate.reasons, warnings: gate.warnings }
  }

  setFallbacks(fallbacks: { id: string; reason: string }[]): void {
    this.trace.fallbacks = fallbacks.map((f) => ({ sceneId: f.id, reason: f.reason }))
  }

  addVoiceAttempt(attempt: TraceVoiceAttempt): void {
    this.voiceAttempts.push(attempt)
  }

  private readonly voiceAttempts: TraceVoiceAttempt[] = []

  setVoice(
    timeline: Timeline,
    result: {
      engine: 'qwen' | 'edge'
      fallbackUsed: boolean
      gpuUsd: number
      audioSeconds: number
    },
    config: { voice: string; rate: string },
  ): void {
    const used = [...this.voiceAttempts].reverse().find((a) => a.ok && a.engine === result.engine)
    this.trace.voice = {
      engine: result.engine,
      voice: used?.voice ?? config.voice,
      rate: used?.rate ?? config.rate,
      fallbackUsed: result.fallbackUsed,
      gpuUsd: result.gpuUsd,
      audioSeconds: result.audioSeconds,
      fps: timeline.fps,
      durationInFrames: timeline.durationInFrames,
      attempts: this.voiceAttempts,
      clips: timeline.scenes.map((s) => ({
        sceneId: s.id,
        from: s.from,
        durationInFrames: s.durationInFrames,
        words: s.words.length,
      })),
    }
  }

  /** The trace so far, with every string capped. A voice that never finished still shows its attempts. */
  build(max: number = TRACE_STRING_MAX): RunTrace {
    const full: RunTrace = {
      ...this.trace,
      systems: Object.fromEntries(this.systems),
      calls: this.calls,
      voice: this.trace.voice ?? null,
    }
    const { value, cut } = capDeep(full, max)
    return { ...value, truncated: cut || value.truncated }
  }

  /** The JSON to store: strings shrink step by step until it fits the byte cap. */
  serialize(): { json: string; bytes: number; sha256: string; truncated: boolean } {
    let json = ''
    let truncated = false
    for (const step of SHRINK_STEPS) {
      const built = this.build(step)
      truncated = built.truncated
      json = JSON.stringify(built)
      if (Buffer.byteLength(json) <= TRACE_MAX_BYTES) break
    }
    return { json, bytes: Buffer.byteLength(json), sha256: sha256Hex(json), truncated }
  }

  /** Writes `trace.json` in the job dir; returns what the log may say about it. */
  async write(jobDir: string): Promise<{ bytes: number; sha256: string; truncated: boolean }> {
    const { json, ...info } = this.serialize()
    await writeFile(join(jobDir, TRACE_FILE), json, { mode: 0o600 })
    return info
  }
}

const MAX_VOICE_ERROR = 300

/** The segments and takes a synth is handed, as the engine itself derives them from the scenes. */
function voiceRequestView(engine: 'qwen' | 'edge', req: SynthRequest) {
  if (engine === 'edge') {
    return { segments: req.scenes.map((s) => ({ sceneId: s.id, text: s.text })), takes: null }
  }
  const segments = req.scenes.map((s) => ({ sceneId: s.id, text: sceneSpeech(s.text) }))
  const lengths = segments.map((s) => codePoints(s.text.trim()))
  const takes = groupTakes(lengths, QWEN_TAKES.maxTakes).map((group) => ({
    scenes: group.map((i) => segments[i]!.sceneId),
    chars: group.reduce((sum, i) => sum + lengths[i]!, 0),
  }))
  return { segments, takes }
}

/** Wraps a synth so each try, failed or not, lands in the trace with what it was given. */
export function tapSynth(trace: TraceCollector, engine: 'qwen' | 'edge', synth: SynthFn): SynthFn {
  return async (req) => {
    const started = Date.now()
    let view: ReturnType<typeof voiceRequestView>
    try {
      view = voiceRequestView(engine, req)
    } catch {
      view = { segments: [], takes: null }
    }
    const attempt = { engine, voice: req.voice, rate: req.rate, ...view }
    try {
      const answer = await synth(req)
      trace.addVoiceAttempt({
        ...attempt,
        ok: true,
        error: null,
        ms: Date.now() - started,
        gpuUsd: answer.gpuUsd ?? 0,
        audioSeconds: answer.audioSeconds ?? null,
      })
      return answer
    } catch (err) {
      const detail = err instanceof Error ? `${err.name}: ${err.message}` : String(err)
      trace.addVoiceAttempt({
        ...attempt,
        ok: false,
        error: detail.slice(0, MAX_VOICE_ERROR),
        ms: Date.now() - started,
        gpuUsd: 0,
        audioSeconds: null,
      })
      throw err
    }
  }
}
