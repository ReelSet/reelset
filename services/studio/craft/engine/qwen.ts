import { rm, writeFile, mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import {
  narrateWithQwen,
  sceneSpeech,
  speechProblems,
  type QwenNarration,
} from '../../pipeline/speech'
import { defaultExec, type Exec } from './images'
import { TAIL_FRAMES, VoiceError, type SynthAnswer, type SynthFn, type SynthRequest } from './voice'

export const QWEN_REQUEST_TIMEOUT_MS = 240_000
/** Quiet audio kept before a scene's first word, so its onset is not cut. */
const LEAD_SECONDS = 0.12
const MIN_CLIP_SECONDS = 0.2
const NARRATION_FILE = '_narration.mp3'
const TOKEN_RE = /\*?\{[^}]*\}\S*|\S+/g
const BRACE_RE = /\{([^|}]*)\|([^}]*)\}/g

const timedWordsSchema = z.array(
  z.object({ text: z.string(), start: z.number().min(0), end: z.number().min(0) }),
)

export type QwenSynthOptions = {
  url: string
  token: string
  fetchImpl?: typeof fetch
  exec?: Exec
  timeoutMs?: number
}

type ScriptToken = { text: string; box: boolean; chunk: number; spoken: number }
type Span = { start: number; end: number }

const wordCount = (text: string) => text.split(/\s+/).filter(Boolean).length

/** The script words of one scene as the edge voice reads them: "/" starts a chunk, "@pose" is skipped. */
export function scriptTokens(text: string): ScriptToken[] {
  const tokens: ScriptToken[] = []
  let chunk = 0
  for (const raw of text.match(TOKEN_RE) ?? []) {
    if (raw === '/') {
      chunk += 1
      continue
    }
    if (raw.startsWith('@')) continue
    const shown = raw.replaceAll('*', '').replace(BRACE_RE, (_all, shown: string) => shown)
    tokens.push({
      text: shown,
      box: raw.startsWith('*'),
      chunk,
      spoken: wordCount(sceneSpeech(raw)),
    })
  }
  return tokens
}

/** One timed span per script token; a token the voice does not say sits where the last one ended. */
function spansFor(tokens: ScriptToken[], timed: Span[], where: string): Span[] {
  const spans: Span[] = []
  let at = 0
  let last = timed[0]?.start ?? 0
  for (const t of tokens) {
    if (t.spoken === 0) {
      spans.push({ start: last, end: last })
      continue
    }
    const first = timed[at]!
    const end = timed[at + t.spoken - 1]!
    if (end.end < first.start)
      throw new VoiceError('bad_words', `${where} has a word that runs backwards`)
    spans.push({ start: first.start, end: end.end })
    at += t.spoken
    last = end.end
  }
  return spans
}

type ScenePlan = { id: string; tokens: ScriptToken[]; timed: Span[] }

function planScenes(req: SynthRequest, narration: QwenNarration): ScenePlan[] {
  const parsed = timedWordsSchema.safeParse(narration.words)
  if (!parsed.success)
    throw new VoiceError('bad_words', 'the Qwen word timings have the wrong shape')
  const plans: ScenePlan[] = []
  let at = 0
  for (const scene of req.scenes) {
    const tokens = scriptTokens(scene.text)
    const count = tokens.reduce((n, t) => n + t.spoken, 0)
    const timed = parsed.data.slice(at, at + count)
    if (count === 0 || timed.length !== count) {
      throw new VoiceError('bad_words', `the Qwen words do not cover scene ${scene.id}`)
    }
    plans.push({ id: scene.id, tokens, timed })
    at += count
  }
  if (at !== parsed.data.length)
    throw new VoiceError('bad_words', 'the Qwen words and the script differ in length')
  return plans
}

/** Where each scene's clip is cut: halfway through the pause to its neighbours, never past the tail. */
function clipSpans(plans: ScenePlan[], totalSeconds: number, fps: number): Span[] {
  const tailSeconds = TAIL_FRAMES / fps
  return plans.map((plan, i) => {
    const first = plan.timed[0]!.start
    const end = plan.timed[plan.timed.length - 1]!.end
    const prev = plans[i - 1]?.timed.at(-1)?.end
    const next = plans[i + 1]?.timed[0]?.start
    const lo = prev === undefined ? 0 : (prev + first) / 2
    const hi = next === undefined ? Math.max(totalSeconds, end) : (end + next) / 2
    const clip = { start: Math.max(lo, first - LEAD_SECONDS), end: Math.min(hi, end + tailSeconds) }
    // Overlapping or out-of-range timings would cut a silent clip that ffmpeg still accepts.
    if (clip.end - clip.start < MIN_CLIP_SECONDS || end > totalSeconds + 1)
      throw new VoiceError('bad_words', `the Qwen timings for scene ${plan.id} are out of range`)
    return clip
  })
}

/**
 * The Qwen synth: one request voices the whole script, then each scene's part of the narration is
 * cut into its own `<id>.mp3` with word times in frames from that clip's start, which is the shape
 * the edge synth answers with.
 */
export function createQwenSynth(opts: QwenSynthOptions): SynthFn {
  const exec = opts.exec ?? defaultExec
  return async (req: SynthRequest): Promise<SynthAnswer> => {
    const segments = req.scenes.map((s) => sceneSpeech(s.text))
    if (segments.some((s) => !s)) throw new VoiceError('no_words', 'a scene has nothing to say')
    const problems = speechProblems(segments)
    if (problems.length > 0) throw new VoiceError('synth_failed', problems.join('; '))

    let narration: QwenNarration
    try {
      narration = await narrateWithQwen({
        url: opts.url,
        token: opts.token,
        segments,
        voice: req.voice,
        fetchImpl: opts.fetchImpl,
        timeoutMs: opts.timeoutMs ?? QWEN_REQUEST_TIMEOUT_MS,
      })
    } catch (err) {
      const name = err instanceof Error ? err.name : 'Error'
      throw new VoiceError('synth_failed', `the Qwen service failed (${name})`)
    }
    const plans = planScenes(req, narration)
    const clips = clipSpans(plans, narration.seconds, req.fps)

    await mkdir(req.outDir, { recursive: true })
    const source = join(req.outDir, NARRATION_FILE)
    await writeFile(source, narration.audio)
    try {
      const scenes: SynthAnswer['scenes'] = []
      for (const [i, plan] of plans.entries()) {
        const clip = clips[i]!
        const mp3 = `${plan.id}.mp3`
        await exec('ffmpeg', [
          ...['-y', '-v', 'error', '-i', source],
          ...['-ss', clip.start.toFixed(3), '-to', clip.end.toFixed(3)],
          ...['-c:a', 'libmp3lame', '-q:a', '3', join(req.outDir, mp3)],
        ])
        const spans = spansFor(plan.tokens, plan.timed, `scene ${plan.id}`)
        const frame = (seconds: number) => Math.max(0, Math.round((seconds - clip.start) * req.fps))
        scenes.push({
          id: plan.id,
          mp3,
          words: plan.tokens.map((t, k) => ({
            text: t.text,
            box: t.box,
            chunk: t.chunk,
            start: frame(spans[k]!.start),
            end: frame(spans[k]!.end),
          })),
        })
      }
      return { scenes, gpuUsd: narration.costUsd, audioSeconds: narration.seconds }
    } finally {
      await rm(source, { force: true })
    }
  }
}
