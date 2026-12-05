import { execFile } from 'node:child_process'
import { rename, rm, stat } from 'node:fs/promises'
import { promisify } from 'node:util'
import { CodedError, type FailureCode } from './errors.js'
import type { Logger } from './log.js'

const execFileP = promisify(execFile)

export type Exec = (
  file: string,
  args: string[],
  opts?: { timeoutMs?: number },
) => Promise<{ stdout: string; stderr?: string }>

export const defaultExec: Exec = async (file, args, opts) => {
  const { stdout, stderr } = await execFileP(file, args, {
    timeout: opts?.timeoutMs,
    maxBuffer: 8 * 1024 * 1024,
    killSignal: 'SIGKILL',
  })
  return { stdout, stderr }
}

export class EncodeError extends CodedError {
  constructor(code: FailureCode, message: string, status = 422, detail = {}) {
    super(code, message, status, detail)
  }
}

const MAX_CRF = 51
const STRIP_COLS = 6
const STRIP_TILE_WIDTH = 270

const LOUDNORM_TARGET = 'loudnorm=I=-14:TP=-1.5:LRA=11'

export type Loudness = {
  input_i: number
  input_tp: number
  input_lra: number
  input_thresh: number
  target_offset: number
}

export function buildLoudnormMeasureArgs(a: { input: string }) {
  return [
    '-hide_banner',
    '-nostats',
    '-nostdin',
    '-i',
    a.input,
    '-map',
    '0:a:0',
    '-vn',
    '-af',
    `${LOUDNORM_TARGET}:print_format=json`,
    '-f',
    'null',
    '-',
  ]
}

/** The json block loudnorm prints on stderr; null when the audio is silent and has no loudness. */
export function parseLoudnorm(stderr: string): Loudness | null {
  const start = stderr.lastIndexOf('{')
  const end = stderr.lastIndexOf('}')
  if (start < 0 || end < start) {
    throw new EncodeError('ffmpeg_failed', 'loudnorm measurement missing', 500)
  }
  let data: Record<string, string>
  try {
    data = JSON.parse(stderr.slice(start, end + 1)) as Record<string, string>
  } catch {
    throw new EncodeError('ffmpeg_failed', 'loudnorm measurement unreadable', 500)
  }
  const keys = ['input_i', 'input_tp', 'input_lra', 'input_thresh', 'target_offset'] as const
  const values = keys.map((k) => Number(data[k]))
  if (values.some((v) => !Number.isFinite(v))) return null
  const [input_i, input_tp, input_lra, input_thresh, target_offset] = values as [
    number,
    number,
    number,
    number,
    number,
  ]
  return { input_i, input_tp, input_lra, input_thresh, target_offset }
}

function loudnormApply(m: Loudness) {
  return (
    `${LOUDNORM_TARGET}:measured_I=${m.input_i}:measured_TP=${m.input_tp}:` +
    `measured_LRA=${m.input_lra}:measured_thresh=${m.input_thresh}:offset=${m.target_offset}:` +
    'linear=true'
  )
}

export function buildEncodeArgs(a: {
  input: string
  out: string
  crf: number
  loudness?: Loudness | null
}) {
  return [
    '-v',
    'error',
    '-nostdin',
    '-y',
    '-i',
    a.input,
    '-map',
    '0:v:0',
    '-map',
    '0:a:0?',
    '-c:v',
    'libx264',
    '-preset',
    'medium',
    '-crf',
    String(a.crf),
    '-pix_fmt',
    'yuv420p',
    ...(a.loudness ? ['-af', loudnormApply(a.loudness)] : []),
    '-c:a',
    'aac',
    '-b:a',
    '128k',
    '-ar',
    '48000',
    '-ac',
    '2',
    '-movflags',
    '+faststart',
    a.out,
  ]
}

export function buildPosterArgs(a: { input: string; out: string; atSec: number }) {
  return [
    '-v',
    'error',
    '-nostdin',
    '-y',
    '-ss',
    a.atSec.toFixed(3),
    '-i',
    a.input,
    '-an',
    '-frames:v',
    '1',
    '-q:v',
    '2',
    a.out,
  ]
}

export function buildStripArgs(a: {
  input: string
  out: string
  durationSec: number
  frames: number
}) {
  const rows = Math.max(1, Math.ceil(a.frames / STRIP_COLS))
  const fps = (a.frames / a.durationSec).toFixed(6)
  return [
    '-v',
    'error',
    '-nostdin',
    '-y',
    '-i',
    a.input,
    '-an',
    '-vf',
    `fps=${fps},scale=${STRIP_TILE_WIDTH}:-2,tile=${STRIP_COLS}x${rows}:padding=4:color=red`,
    '-frames:v',
    '1',
    '-q:v',
    '3',
    a.out,
  ]
}

type Probe = {
  durationSec: number
  video: { codec: string; pixFmt: string; width: number; height: number } | null
  audio: { codec: string; sampleRate: number; channels: number } | null
}

async function probe(exec: Exec, path: string): Promise<Probe> {
  const { stdout } = await exec('ffprobe', [
    '-v',
    'error',
    '-print_format',
    'json',
    '-show_format',
    '-show_streams',
    path,
  ])
  const j = JSON.parse(stdout) as {
    format?: { duration?: string }
    streams?: Array<Record<string, string | number>>
  }
  const v = j.streams?.find((s) => s.codec_type === 'video')
  const a = j.streams?.find((s) => s.codec_type === 'audio')
  return {
    durationSec: Number(j.format?.duration) || 0,
    video: v
      ? {
          codec: String(v.codec_name),
          pixFmt: String(v.pix_fmt),
          width: Number(v.width),
          height: Number(v.height),
        }
      : null,
    audio: a
      ? {
          codec: String(a.codec_name),
          sampleRate: Number(a.sample_rate),
          channels: Number(a.channels),
        }
      : null,
  }
}

function checkEncoded(p: Probe) {
  const bad: string[] = []
  if (p.video?.codec !== 'h264') bad.push('video is not h264')
  if (p.video?.pixFmt !== 'yuv420p') bad.push('pixel format is not yuv420p')
  if (p.audio) {
    if (p.audio.codec !== 'aac') bad.push('audio is not aac')
    if (p.audio.sampleRate !== 48000) bad.push(`audio is ${p.audio.sampleRate} Hz, not 48000`)
    if (p.audio.channels < 1 || p.audio.channels > 2) bad.push('audio is not mono or stereo')
  }
  return bad
}

const tail = (e: unknown) => {
  const err = e as { stderr?: string; message?: string }
  return (err.stderr || err.message || String(e)).trim().slice(-300)
}

async function ff(exec: Exec, args: string[], timeoutMs: number | undefined, what: string) {
  try {
    await exec('ffmpeg', args, { timeoutMs })
  } catch (e) {
    throw new EncodeError('ffmpeg_failed', `${what} failed: ${tail(e)}`, 500)
  }
}

export type EncodeRequest = {
  input: string
  out: string
  poster: string
  strip: string
  crf: number
  maxBytes: number
  posterAtSec?: number
  stripFrames?: number
  timeoutMs?: number
}

export type EncodeResult = {
  out: string
  bytes: number
  crf: number
  reencoded: boolean
  inputLufs: number | null
  durationSec: number
  width: number
  height: number
  poster: string
  strip: string
}

async function measureLoudness(
  exec: Exec,
  input: string,
  timeoutMs: number | undefined,
): Promise<Loudness | null> {
  try {
    const { stderr } = await exec('ffmpeg', buildLoudnormMeasureArgs({ input }), { timeoutMs })
    return parseLoudnorm(stderr ?? '')
  } catch (e) {
    if (e instanceof EncodeError) throw e
    throw new EncodeError('ffmpeg_failed', `loudness measurement failed: ${tail(e)}`, 500)
  }
}

const partName = (out: string) =>
  /\.mp4$/i.test(out) ? out.replace(/\.mp4$/i, '.part.mp4') : `${out}.part.mp4`

/**
 * Single-pass x264 CRF with two-pass loudnorm (-14 LUFS, -1.5 dBTP): the audio is measured once
 * and the same values are applied to every encode. `maxBytes` is a ceiling, not a target: over it, the original is re-encoded
 * once at crf+2, and a second miss fails with `too_large`. The final file only appears on success.
 */
export async function encodeReel(
  deps: { exec: Exec; log?: Logger; ids?: Record<string, string> },
  req: EncodeRequest,
): Promise<EncodeResult> {
  const { exec, log } = deps
  const ids = deps.ids ?? {}
  const src = await probe(exec, req.input)
  if (!src.video || !(src.durationSec > 0)) {
    throw new EncodeError('bad_input', 'input has no video stream or no duration', 400)
  }
  const loudness = src.audio ? await measureLoudness(exec, req.input, req.timeoutMs) : null
  if (src.audio) {
    log?.info('loudness measured', {
      ...ids,
      stage: 'encode',
      inputLufs: loudness?.input_i ?? null,
      normalised: loudness !== null,
    })
  }
  const part = partName(req.out)
  try {
    let crf = req.crf
    let reencoded = false
    let bytes = 0
    for (;;) {
      await ff(
        exec,
        buildEncodeArgs({ input: req.input, out: part, crf, loudness }),
        req.timeoutMs,
        'encode',
      )
      bytes = (await stat(part)).size
      log?.info('encoded', { ...ids, stage: 'encode', crf, bytes, maxBytes: req.maxBytes })
      if (bytes <= req.maxBytes) break
      if (reencoded || crf >= MAX_CRF) {
        log?.error('too large after re-encode', { ...ids, stage: 'encode', crf, bytes })
        throw new EncodeError(
          'too_large',
          `encoded file is ${bytes} bytes, ceiling ${req.maxBytes}`,
          422,
          {
            bytes,
            maxBytes: req.maxBytes,
            crf,
          },
        )
      }
      log?.warn('over the ceiling, re-encoding once', { ...ids, stage: 'encode', crf, bytes })
      crf = Math.min(MAX_CRF, crf + 2)
      reencoded = true
    }
    const bad = checkEncoded(await probe(exec, part))
    if (bad.length) throw new EncodeError('encode_invalid', bad.join('; '), 500)
    await rename(part, req.out)

    const atSec = Math.min(req.posterAtSec ?? 1, Math.max(0, src.durationSec - 0.1))
    await ff(
      exec,
      buildPosterArgs({ input: req.out, out: req.poster, atSec }),
      req.timeoutMs,
      'poster',
    )
    await ff(
      exec,
      buildStripArgs({
        input: req.out,
        out: req.strip,
        durationSec: src.durationSec,
        frames: req.stripFrames ?? 12,
      }),
      req.timeoutMs,
      'qa strip',
    )
    return {
      out: req.out,
      bytes,
      crf,
      reencoded,
      inputLufs: loudness?.input_i ?? null,
      durationSec: src.durationSec,
      width: src.video.width,
      height: src.video.height,
      poster: req.poster,
      strip: req.strip,
    }
  } finally {
    await rm(part, { force: true })
  }
}
