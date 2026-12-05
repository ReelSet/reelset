import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  buildEncodeArgs,
  buildLoudnormMeasureArgs,
  buildPosterArgs,
  buildStripArgs,
  EncodeError,
  encodeReel,
  type Exec,
  parseLoudnorm,
} from './encode.js'

let dir: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'encode-'))
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

const flag = (args: string[], name: string) => args[args.indexOf(name) + 1]

type Call = { file: string; args: string[] }

const probeJson = (over: Record<string, unknown> = {}) =>
  JSON.stringify({
    format: { duration: '97.30' },
    streams: [
      { codec_type: 'video', codec_name: 'h264', pix_fmt: 'yuv420p', width: 1080, height: 1920 },
      { codec_type: 'audio', codec_name: 'aac', sample_rate: '48000', channels: 2 },
    ],
    ...over,
  })

/** Fake ffmpeg: writes the last argument, sized by the crf it sees. */
const loudnormJson = (over: Record<string, string> = {}) =>
  JSON.stringify({
    input_i: '-21.52',
    input_tp: '-4.10',
    input_lra: '5.20',
    input_thresh: '-31.90',
    output_i: '-14.60',
    output_tp: '-1.50',
    output_lra: '4.00',
    output_thresh: '-24.80',
    normalization_type: 'dynamic',
    target_offset: '0.60',
    ...over,
  })

const isMeasure = (args: string[]) => args.some((a) => a.includes('print_format=json'))

function fakeExec(opts: {
  sizes: Record<number, number>
  probe?: (path: string) => string
  measure?: string
}) {
  const calls: Call[] = []
  const exec: Exec = async (file, args) => {
    calls.push({ file, args })
    if (file === 'ffmpeg' && isMeasure(args)) {
      return {
        stdout: '',
        stderr: `[Parsed_loudnorm_0 @ 0x1]\n${opts.measure ?? loudnormJson()}\n`,
      }
    }
    if (file === 'ffprobe') {
      const path = args[args.length - 1]!
      return { stdout: opts.probe ? opts.probe(path) : probeJson() }
    }
    const out = args[args.length - 1]!
    const crf = Number(flag(args, '-crf'))
    const size = Number.isFinite(crf) ? (opts.sizes[crf] ?? 1) : 10
    writeFileSync(out, Buffer.alloc(size))
    return { stdout: '' }
  }
  return { exec, calls }
}

const encodeCalls = (calls: Call[]) =>
  calls.filter((c) => c.file === 'ffmpeg' && c.args.includes('-crf'))

const req = (over: Record<string, unknown> = {}) => ({
  input: join(dir, 'reel.mp4'),
  out: join(dir, 'final.mp4'),
  poster: join(dir, 'poster.jpg'),
  strip: join(dir, 'strip.jpg'),
  crf: 24,
  maxBytes: 1000,
  ...over,
})

describe('buildEncodeArgs', () => {
  const args = buildEncodeArgs({ input: 'in.mp4', out: 'o.mp4', crf: 24 })

  it('is single-pass CRF x264 yuv420p with faststart', () => {
    expect(flag(args, '-c:v')).toBe('libx264')
    expect(flag(args, '-crf')).toBe('24')
    expect(flag(args, '-pix_fmt')).toBe('yuv420p')
    expect(flag(args, '-movflags')).toBe('+faststart')
    expect(flag(args, '-preset')).toBe('medium')
  })

  it('has no bitrate target, no two-pass and no tight rate cap', () => {
    for (const bad of ['-b:v', '-maxrate', '-bufsize', '-pass', '-passlogfile']) {
      expect(args).not.toContain(bad)
    }
  })

  it('forces AAC-LC 128 kbps 48 kHz stereo and keeps the audio optional', () => {
    expect(flag(args, '-c:a')).toBe('aac')
    expect(flag(args, '-b:a')).toBe('128k')
    expect(flag(args, '-ar')).toBe('48000')
    expect(flag(args, '-ac')).toBe('2')
    expect(args).toContain('0:a:0?')
  })

  it('reads the input first and writes the output last', () => {
    expect(flag(args, '-i')).toBe('in.mp4')
    expect(args[args.length - 1]).toBe('o.mp4')
    expect(args).toContain('-y')
    expect(args).toContain('-nostdin')
  })
})

describe('loudness', () => {
  const measured = {
    input_i: -21.52,
    input_tp: -4.1,
    input_lra: 5.2,
    input_thresh: -31.9,
    target_offset: 0.6,
  }

  it('measures with the -14 / -1.5 / 11 target and prints json, reading only the first audio', () => {
    const a = buildLoudnormMeasureArgs({ input: 'in.mp4' })
    expect(flag(a, '-i')).toBe('in.mp4')
    expect(flag(a, '-af')).toBe('loudnorm=I=-14:TP=-1.5:LRA=11:print_format=json')
    expect(flag(a, '-map')).toBe('0:a:0')
    expect(a).toContain('-vn')
    expect(a.slice(-3)).toEqual(['-f', 'null', '-'])
  })

  it('applies the measured values as a linear second pass and keeps AAC 128k 48 kHz stereo', () => {
    const a = buildEncodeArgs({ input: 'in.mp4', out: 'o.mp4', crf: 24, loudness: measured })
    const af = flag(a, '-af')!
    expect(af).toContain('loudnorm=I=-14:TP=-1.5:LRA=11')
    expect(af).toContain('measured_I=-21.52')
    expect(af).toContain('measured_TP=-4.1')
    expect(af).toContain('measured_LRA=5.2')
    expect(af).toContain('measured_thresh=-31.9')
    expect(af).toContain('offset=0.6')
    expect(af).toContain('linear=true')
    expect(flag(a, '-c:a')).toBe('aac')
    expect(flag(a, '-b:a')).toBe('128k')
    expect(flag(a, '-ar')).toBe('48000')
    expect(flag(a, '-ac')).toBe('2')
    expect(flag(a, '-crf')).toBe('24')
  })

  it('adds no audio filter when there is nothing to apply', () => {
    expect(buildEncodeArgs({ input: 'in.mp4', out: 'o.mp4', crf: 24 })).not.toContain('-af')
  })

  it('parses the json block out of ffmpeg stderr noise', () => {
    const stderr = `ffmpeg version x\n[Parsed_loudnorm_0 @ 0x1]\n${loudnormJson()}\n`
    expect(parseLoudnorm(stderr)).toEqual(measured)
  })

  it('returns null for silent audio and throws when the block is missing', () => {
    expect(parseLoudnorm(loudnormJson({ input_i: '-inf', input_thresh: '-inf' }))).toBeNull()
    expect(() => parseLoudnorm('nothing here')).toThrow(EncodeError)
  })
})

describe('buildPosterArgs and buildStripArgs', () => {
  it('seeks before the input and writes exactly one jpeg frame', () => {
    const a = buildPosterArgs({ input: 'f.mp4', out: 'p.jpg', atSec: 1.5 })
    expect(a.indexOf('-ss')).toBeLessThan(a.indexOf('-i'))
    expect(flag(a, '-ss')).toBe('1.500')
    expect(flag(a, '-frames:v')).toBe('1')
    expect(a[a.length - 1]).toBe('p.jpg')
  })

  it('tiles the requested number of frames across the whole duration', () => {
    const a = buildStripArgs({ input: 'f.mp4', out: 's.jpg', durationSec: 100, frames: 12 })
    const vf = flag(a, '-vf')!
    expect(vf).toContain('fps=0.120000')
    expect(vf).toContain('tile=6x2')
    expect(flag(a, '-frames:v')).toBe('1')
    expect(a[a.length - 1]).toBe('s.jpg')
  })
})

describe('encodeReel', () => {
  it('encodes once at the profile crf when the file is under the ceiling', async () => {
    const { exec, calls } = fakeExec({ sizes: { 24: 900 } })
    const r = await encodeReel({ exec }, req())
    const encodes = calls.filter((c) => c.file === 'ffmpeg' && c.args.includes('-crf'))
    expect(encodes).toHaveLength(1)
    expect(flag(encodes[0]!.args, '-crf')).toBe('24')
    expect(r).toMatchObject({ bytes: 900, crf: 24, reencoded: false, durationSec: 97.3 })
    expect(statSync(join(dir, 'final.mp4')).size).toBe(900)
    expect(existsSync(join(dir, 'final.part.mp4'))).toBe(false)
  })

  it('measures the input once and applies the same values to every encode', async () => {
    const { exec, calls } = fakeExec({ sizes: { 24: 1200, 26: 800 } })
    const r = await encodeReel({ exec }, req())
    const measures = calls.filter((c) => c.file === 'ffmpeg' && isMeasure(c.args))
    expect(measures).toHaveLength(1)
    expect(flag(measures[0]!.args, '-i')).toBe(req().input)
    expect(calls.indexOf(measures[0]!)).toBeLessThan(calls.indexOf(encodeCalls(calls)[0]!))
    const afs = encodeCalls(calls).map((c) => flag(c.args, '-af'))
    expect(afs).toHaveLength(2)
    expect(afs[0]).toContain('measured_I=-21.52')
    expect(afs[1]).toBe(afs[0])
    expect(r.inputLufs).toBe(-21.52)
  })

  it('skips measuring and filtering when the input has no audio', async () => {
    const noAudio = probeJson({
      streams: [
        { codec_type: 'video', codec_name: 'h264', pix_fmt: 'yuv420p', width: 1080, height: 1920 },
      ],
    })
    const { exec, calls } = fakeExec({ sizes: { 24: 900 }, probe: () => noAudio })
    const r = await encodeReel({ exec }, req())
    expect(calls.some((c) => isMeasure(c.args))).toBe(false)
    expect(encodeCalls(calls)[0]!.args).not.toContain('-af')
    expect(r.inputLufs).toBeNull()
  })

  it('encodes silent audio without a filter instead of failing', async () => {
    const { exec, calls } = fakeExec({
      sizes: { 24: 900 },
      measure: loudnormJson({ input_i: '-inf', input_thresh: '-inf' }),
    })
    const r = await encodeReel({ exec }, req())
    expect(encodeCalls(calls)[0]!.args).not.toContain('-af')
    expect(r.inputLufs).toBeNull()
  })

  it('fails with ffmpeg_failed when the measurement itself fails', async () => {
    const exec: Exec = async (file, args) => {
      if (file === 'ffprobe') return { stdout: probeJson() }
      if (isMeasure(args)) throw Object.assign(new Error('boom'), { stderr: 'no such filter' })
      return { stdout: '' }
    }
    const err = await encodeReel({ exec }, req()).catch((e) => e)
    expect(err).toBeInstanceOf(EncodeError)
    expect(err.code).toBe('ffmpeg_failed')
  })

  it('accepts a file exactly at the ceiling', async () => {
    const { exec } = fakeExec({ sizes: { 24: 1000 } })
    expect((await encodeReel({ exec }, req())).reencoded).toBe(false)
  })

  it('re-encodes once at crf+2 from the original input when the first pass is over', async () => {
    const { exec, calls } = fakeExec({ sizes: { 24: 1200, 26: 800 } })
    const r = await encodeReel({ exec }, req())
    const encodes = calls.filter((c) => c.file === 'ffmpeg' && c.args.includes('-crf'))
    expect(encodes.map((c) => flag(c.args, '-crf'))).toEqual(['24', '26'])
    expect(encodes.map((c) => flag(c.args, '-i'))).toEqual([req().input, req().input])
    expect(r).toMatchObject({ bytes: 800, crf: 26, reencoded: true })
    expect(statSync(join(dir, 'final.mp4')).size).toBe(800)
  })

  it('fails with too_large when crf+2 is still over, and leaves no output behind', async () => {
    const { exec, calls } = fakeExec({ sizes: { 24: 1200, 26: 1100, 28: 500 } })
    const err = await encodeReel({ exec }, req()).catch((e) => e)
    expect(err).toBeInstanceOf(EncodeError)
    expect(err.code).toBe('too_large')
    expect(err.detail).toMatchObject({ bytes: 1100, maxBytes: 1000, crf: 26 })
    const encodes = calls.filter((c) => c.file === 'ffmpeg' && c.args.includes('-crf'))
    expect(encodes).toHaveLength(2)
    expect(existsSync(join(dir, 'final.mp4'))).toBe(false)
    expect(existsSync(join(dir, 'final.part.mp4'))).toBe(false)
    expect(existsSync(join(dir, 'poster.jpg'))).toBe(false)
  })

  it('caps crf+2 at 51', async () => {
    const { exec, calls } = fakeExec({ sizes: { 50: 1200, 51: 900 } })
    await encodeReel({ exec }, req({ crf: 50 }))
    const crfs = calls.filter((c) => c.args.includes('-crf')).map((c) => flag(c.args, '-crf'))
    expect(crfs).toEqual(['50', '51'])
  })

  it('does not replace an existing final file when the encode fails', async () => {
    writeFileSync(join(dir, 'final.mp4'), 'previous')
    const { exec } = fakeExec({ sizes: { 24: 5000, 26: 5000 } })
    await expect(encodeReel({ exec }, req())).rejects.toThrow()
    expect(readFileSync(join(dir, 'final.mp4'), 'utf8')).toBe('previous')
  })

  it('produces the poster and the QA strip from the encoded file', async () => {
    const { exec, calls } = fakeExec({ sizes: { 24: 900 } })
    const r = await encodeReel({ exec }, req({ posterAtSec: 2, stripFrames: 12 }))
    const poster = calls.find((c) => c.args[c.args.length - 1] === req().poster)!
    const strip = calls.find((c) => c.args[c.args.length - 1] === req().strip)!
    expect(flag(poster.args, '-i')).toBe(req().out)
    expect(flag(poster.args, '-ss')).toBe('2.000')
    expect(flag(strip.args, '-i')).toBe(req().out)
    expect(flag(strip.args, '-vf')).toContain('tile=')
    expect(existsSync(req().poster)).toBe(true)
    expect(existsSync(req().strip)).toBe(true)
    expect(r.poster).toBe(req().poster)
    expect(r.strip).toBe(req().strip)
  })

  it('keeps the poster time inside very short clips', async () => {
    const { exec, calls } = fakeExec({
      sizes: { 24: 900 },
      probe: () => probeJson({ format: { duration: '0.50' } }),
    })
    await encodeReel({ exec }, req({ posterAtSec: 3 }))
    const poster = calls.find((c) => c.args[c.args.length - 1] === req().poster)!
    expect(Number(flag(poster.args, '-ss'))).toBeLessThan(0.5)
  })

  it('rejects an output that is not 48 kHz AAC H.264 yuv420p', async () => {
    const bad = (path: string) =>
      path.endsWith('final.part.mp4')
        ? probeJson({
            streams: [
              {
                codec_type: 'video',
                codec_name: 'h264',
                pix_fmt: 'yuv420p',
                width: 1080,
                height: 1920,
              },
              { codec_type: 'audio', codec_name: 'aac', sample_rate: '96000', channels: 2 },
            ],
          })
        : probeJson()
    const { exec } = fakeExec({ sizes: { 24: 900 }, probe: bad })
    const err = await encodeReel({ exec }, req()).catch((e) => e)
    expect(err).toBeInstanceOf(EncodeError)
    expect(err.code).toBe('encode_invalid')
    expect(existsSync(join(dir, 'final.mp4'))).toBe(false)
  })

  it('fails with bad_input when the input has no video or no duration', async () => {
    const { exec } = fakeExec({
      sizes: {},
      probe: () => probeJson({ streams: [], format: { duration: 'N/A' } }),
    })
    const err = await encodeReel({ exec }, req()).catch((e) => e)
    expect(err).toBeInstanceOf(EncodeError)
    expect(err.code).toBe('bad_input')
  })

  it('wraps an ffmpeg failure without leaking more than a short stderr tail', async () => {
    const exec: Exec = async (file) => {
      if (file === 'ffprobe') return { stdout: probeJson() }
      throw Object.assign(new Error('Command failed'), { stderr: 'x'.repeat(5000) })
    }
    const err = await encodeReel({ exec }, req()).catch((e) => e)
    expect(err).toBeInstanceOf(EncodeError)
    expect(err.code).toBe('ffmpeg_failed')
    expect(err.message.length).toBeLessThan(700)
  })
})
