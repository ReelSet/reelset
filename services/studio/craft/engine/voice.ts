import { execFile } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import type { Logger } from 'pino'
import { z } from 'zod'
import type { CraftProfileConfig } from '../../contract/job'
import type { Reference } from '../../pipeline/speech'

export const FPS = 30
/** Silence after the last word of a scene, before the next one starts. */
export const TAIL_FRAMES = 14
export const END_HOLD_FRAMES = 36
export const REFERENCES_FRAMES = 135
export const MAX_REEL_SECONDS = 150
const SYNTH_TIMEOUT_MS = 8 * 60_000
/** Whole-voice retry: the engine's "no audio" spells last minutes, so the second try waits. */
export const VOICE_RETRY_DELAY_MS = 30_000
const STDERR_TAIL_LINES = 3
const STDERR_LINE_CHARS = 200
const SCENE_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,39}$/

export type VoiceErrorCode =
  | 'unsupported'
  | 'bad_scene'
  | 'synth_failed'
  | 'missing_scene'
  | 'no_words'
  | 'bad_words'
  | 'too_long'

export class VoiceError extends Error {
  constructor(
    readonly code: VoiceErrorCode,
    message: string,
    /** The engine failed on its own, so another attempt may work (not a timeout or a bad answer). */
    readonly transient = false,
  ) {
    super(message)
    this.name = 'VoiceError'
  }
}

const wordSchema = z.object({
  text: z.string(),
  box: z.boolean(),
  chunk: z.number().int().min(0),
  start: z.number().int().min(0),
  end: z.number().int().min(0),
})

const synthAnswerSchema = z.object({
  scenes: z.array(z.object({ id: z.string(), mp3: z.string(), words: z.array(wordSchema) })),
})

export type SynthRequest = {
  voice: string
  rate: string
  /** Where the per-scene `<id>.mp3` files go. */
  outDir: string
  fps: number
  scenes: { id: string; text: string }[]
}
export type SynthScene = z.infer<typeof synthAnswerSchema>['scenes'][number]
export type SynthAnswer = {
  scenes: SynthScene[]
  /** What the engine billed for this voice, when it bills (the Qwen GPU). */
  gpuUsd?: number
  /** The length of the voiced audio when the engine reports it. */
  audioSeconds?: number
}
export type SynthFn = (req: SynthRequest) => Promise<SynthAnswer>

export type RunPython = (
  file: string,
  args: string[],
  stdin: string,
  opts: { timeoutMs: number },
) => Promise<{ stdout: string; stderr: string }>

const defaultRun: RunPython = (file, args, stdin, opts) =>
  new Promise((resolve, reject) => {
    const child = execFile(
      file,
      args,
      { timeout: opts.timeoutMs, maxBuffer: 16 * 1024 * 1024, killSignal: 'SIGKILL' },
      (err, stdout, stderr) => {
        if (err) reject(Object.assign(err, { stderr }))
        else resolve({ stdout, stderr })
      },
    )
    child.stdin?.end(stdin)
  })

const clipLine = (line: string) =>
  line.length > STDERR_LINE_CHARS ? `${line.slice(0, STDERR_LINE_CHARS)}…` : line

/** The last lines of the voice process's progress output: file names and counts, clipped. */
const tailLines = (stderr: string) =>
  stderr.split('\n').filter(Boolean).slice(-STDERR_TAIL_LINES).map(clipLine)

export const EDGE_SCRIPT = fileURLToPath(new URL('./edge_voice.py', import.meta.url))

/** The edge-tts synth: the box venv's python runs edge_voice.py once for every scene of the reel. */
export function createEdgeSynth(
  opts: {
    python?: string
    script?: string
    run?: RunPython
    logger?: Logger
    timeoutMs?: number
  } = {},
): SynthFn {
  const run = opts.run ?? defaultRun
  const python = opts.python ?? 'python3'
  const script = opts.script ?? EDGE_SCRIPT
  return async (req) => {
    let stdout: string
    try {
      const out = await run(python, ['-I', script], JSON.stringify({ ...req, parallel: 2 }), {
        timeoutMs: opts.timeoutMs ?? SYNTH_TIMEOUT_MS,
      })
      stdout = out.stdout
      for (const line of out.stderr.split('\n').filter(Boolean))
        opts.logger?.debug({ line: clipLine(line) }, 'edge voice')
    } catch (err) {
      const killed = (err as { killed?: boolean }).killed === true
      const stderr = (err as { stderr?: unknown }).stderr
      opts.logger?.warn(
        { killed, stderrTail: tailLines(typeof stderr === 'string' ? stderr : '') },
        'the voice process failed',
      )
      throw new VoiceError(
        'synth_failed',
        killed ? 'the voice process timed out' : 'the voice process failed',
        !killed,
      )
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(stdout)
    } catch {
      throw new VoiceError('synth_failed', 'the voice process did not answer with JSON')
    }
    const answer = synthAnswerSchema.safeParse(parsed)
    if (!answer.success)
      throw new VoiceError('synth_failed', 'the voice answer has the wrong shape')
    return answer.data
  }
}

export type TimelineWord = z.infer<typeof wordSchema>
export type Timeline = {
  fps: number
  durationInFrames: number
  scenes: { id: string; from: number; durationInFrames: number; words: TimelineWord[] }[]
  references?: Reference[]
  referencesFrom?: number
}

export type VoiceInput = {
  script: { scenes: { id: string; text: string }[] }
  references: Reference[]
  config: CraftProfileConfig['voice']
  audioDir: string
  maxSeconds?: number
}

/** `qwen` is the optional Qwen synth; it is absent when the box has no Qwen address or token. */
export type VoiceDeps = { synth: SynthFn; qwen?: SynthFn; logger: Logger }

export type VoiceOutput = {
  timeline: Timeline
  engine: 'edge' | 'qwen'
  fallbackUsed: boolean
  /** The reel's length. */
  seconds: number
  /** The voiced audio's length: what the engine billed by. */
  audioSeconds: number
  gpuUsd: number
}

/** The edge voice a Qwen profile falls back to: its own voice name is a Qwen one. */
export const EDGE_FALLBACK_VOICE = 'en-US-AndrewMultilingualNeural'

function buildTimeline(input: VoiceInput, answer: SynthAnswer): Timeline {
  const byId = new Map(answer.scenes.map((s) => [s.id, s]))
  const scenes: Timeline['scenes'] = []
  let cursor = 0
  for (const s of input.script.scenes) {
    const voiced = byId.get(s.id)
    if (!voiced) throw new VoiceError('missing_scene', `the voice has no audio for scene ${s.id}`)
    if (voiced.words.length === 0)
      throw new VoiceError('no_words', `scene ${s.id} has no timed words`)
    for (const w of voiced.words) {
      if (w.end < w.start)
        throw new VoiceError('bad_words', `scene ${s.id} has a word that ends before it starts`)
    }
    const frames = Math.max(...voiced.words.map((w) => w.end)) + TAIL_FRAMES
    scenes.push({ id: s.id, from: cursor, durationInFrames: frames, words: voiced.words })
    cursor += frames
  }
  const last = scenes[scenes.length - 1]
  if (!last) throw new VoiceError('no_words', 'the script has no scenes')
  last.durationInFrames += END_HOLD_FRAMES
  cursor += END_HOLD_FRAMES

  const timeline: Timeline = { fps: FPS, durationInFrames: cursor, scenes }
  if (input.references.length > 0) {
    timeline.references = input.references
    timeline.referencesFrom = cursor
    timeline.durationInFrames = cursor + REFERENCES_FRAMES
  }
  return timeline
}

type Voiced = { timeline: Timeline; answer: SynthAnswer }

async function voiceWith(
  synth: SynthFn,
  input: VoiceInput,
  voice: { voice: string; rate: string },
): Promise<Voiced> {
  const answer = await synth({
    voice: voice.voice,
    rate: voice.rate,
    outDir: input.audioDir,
    fps: FPS,
    scenes: input.script.scenes.map((s) => ({ id: s.id, text: s.text })),
  })
  return { answer, timeline: buildTimeline(input, answer) }
}

/**
 * Voices a script and lays the clips out on one clock: each scene ends a short tail after its last
 * word, the last one holds for the end card, and a references card may follow. A Qwen profile
 * voices the whole script at once; when that fails and the profile names `fallback: 'edge'`, edge
 * voices every scene instead.
 */
export async function runVoice(input: VoiceInput, deps: VoiceDeps): Promise<VoiceOutput> {
  const log = deps.logger.child({ stage: 'voice' })
  const { config } = input
  for (const s of input.script.scenes) {
    if (!SCENE_ID.test(s.id))
      throw new VoiceError('bad_scene', 'a scene id is not a safe file name')
  }

  const started = Date.now()
  let engine: VoiceOutput['engine'] = config.engine
  let fallbackUsed = false
  let voiced: Voiced
  if (config.engine === 'qwen') {
    try {
      if (!deps.qwen) throw new VoiceError('unsupported', 'the Qwen voice is not configured')
      voiced = await voiceWith(deps.qwen, input, config)
    } catch (err) {
      if (config.fallback !== 'edge') throw err
      log.warn(
        { err: err instanceof Error ? err.message : String(err) },
        'qwen voice failed, using edge for the whole job',
      )
      engine = 'edge'
      fallbackUsed = true
      voiced = await voiceWith(deps.synth, input, { voice: EDGE_FALLBACK_VOICE, rate: config.rate })
    }
  } else {
    voiced = await voiceWith(deps.synth, input, config)
  }

  const { timeline, answer } = voiced
  const seconds = timeline.durationInFrames / FPS
  if (seconds > (input.maxSeconds ?? MAX_REEL_SECONDS)) {
    throw new VoiceError('too_long', `the reel runs ${Math.round(seconds)} s`)
  }
  const gpuUsd = engine === 'qwen' ? (answer.gpuUsd ?? 0) : 0
  log.info(
    {
      engine,
      fallbackUsed,
      scenes: timeline.scenes.length,
      words: timeline.scenes.reduce((n, s) => n + s.words.length, 0),
      seconds: +seconds.toFixed(1),
      gpuUsd,
      ms: Date.now() - started,
    },
    'voice done',
  )
  return {
    timeline,
    engine,
    fallbackUsed,
    seconds,
    audioSeconds: answer.audioSeconds ?? seconds,
    gpuUsd,
  }
}

export type VoiceRetry = {
  delayMs?: number
  sleep?: (ms: number) => Promise<void>
  signal?: AbortSignal
}

/**
 * One more whole-voice attempt after a pause when the engine itself failed. The script result is
 * already in memory, so the retry costs no model calls.
 */
export async function runVoiceWithRetry(
  input: VoiceInput,
  deps: VoiceDeps,
  retry: VoiceRetry = {},
): Promise<VoiceOutput> {
  try {
    return await runVoice(input, deps)
  } catch (err) {
    if (!(err instanceof VoiceError) || !err.transient) throw err
    const delayMs = retry.delayMs ?? VOICE_RETRY_DELAY_MS
    deps.logger.warn({ stage: 'voice', delayMs }, 'voice failed, trying the whole voice once more')
    await (retry.sleep ?? ((ms) => new Promise<void>((r) => setTimeout(r, ms))))(delayMs)
    if (retry.signal?.aborted) throw new Error('the job was aborted')
    return runVoice(input, deps)
  }
}
