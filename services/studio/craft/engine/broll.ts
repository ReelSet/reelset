import { mkdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import pino from 'pino'
import type { BrollPick, StudioCraftJob } from '../../contract/job'
import { httpsParts, mapLimit, type MediaCtx, type SkippedMedia } from './images'

type Grade = StudioCraftJob['profile']['stages']['broll']['grade']

/** Same filters as the skia director's GRADES, so a clip looks the same however it was graded. */
export const GRADES: Record<Grade, string> = {
  lime: 'format=gray,eq=contrast=1.3:brightness=0.03,format=rgb24,colorchannelmixer=rr=0.8:gg=0.98:bb=0.3',
  warm: 'eq=contrast=1.12:saturation=0.85:brightness=-0.03,colorbalance=rs=-0.03:bs=0.05:rm=0.04:bm=-0.03',
  dim: 'eq=saturation=0.45:contrast=1.08:brightness=-0.05',
  none: '',
}

const MB = 1024 * 1024
export const MAX_CLIP_BYTES = 25 * MB
export const MAX_CLIP_SECONDS = 12
const MIN_CLIP_SECONDS = 1
const DOWNLOAD_ATTEMPTS = 3
const DEFAULT_CONCURRENCY = 4
const BROLL_SIZE = [720, 1280] as const
const BROLL_HOST = 'videos.pexels.com'
const MAX_ABOUT_CHARS = 300

// Thresholds and filter chains ported from reel/media.py.
const MIN_LUMA = 38
const MIN_SHARPNESS = 1.8
const QUALITY_SAMPLE_FPS = 2
const QUALITY_SECONDS = 6
const QUALITY_SIZE = [360, 640] as const
const LAPLACIAN = "0m='0 -1 0 -1 4 -1 0 -1 0':0rdiv=1:0bias=0"
const SIGNATURE_SIZE = [9, 8] as const
const SAME_LOOK_BITS = 12
const YAVG = /lavfi\.signalstats\.YAVG=([0-9]+(?:\.[0-9]+)?)/g

export type BrollConfig = StudioCraftJob['profile']['stages']['broll']
export type BrollCtx = MediaCtx

export type BrollInput = { picks: BrollPick[]; config: BrollConfig }

export type StudioClip = {
  id: string
  /** Relative to assetsDir. */
  file: string
  seconds: number
  width: number
  height: number
  grade: Grade
  about?: string
  creator: string
  creatorUrl: string
  pageUrl: string
}

export type BrollOutput = { clips: StudioClip[]; skipped: SkippedMedia[] }

export function isPexelsVideoUrl(url: string): boolean {
  const parsed = httpsParts(url)
  return parsed !== null && parsed.hostname === BROLL_HOST
}

/** Words from a Pexels video page slug; nothing else from the page reaches a prompt. */
export function pexelsAbout(pageUrl: string): string {
  let parsed: URL
  try {
    parsed = new URL(pageUrl)
  } catch {
    return ''
  }
  if (parsed.protocol !== 'https:' || !/(^|\.)pexels\.com$/.test(parsed.hostname)) return ''
  const m = /^\/video\/([^/]+)\/?$/.exec(parsed.pathname)
  if (!m) return ''
  return m[1]!
    .toLowerCase()
    .replace(/-?\d+$/, '')
    .replace(/[^a-z0-9-]/g, '')
    .split('-')
    .filter(Boolean)
    .join(' ')
    .slice(0, MAX_ABOUT_CHARS)
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2
}

/** Why a stock clip is unusable as a backdrop, or null. No samples means the scan could not run: keep. */
export function assessClip(luma: number[], sharpness: number[]): string | null {
  if (luma.length && median(luma) < MIN_LUMA)
    return `too dark (luma ${median(luma).toFixed(1)} < ${MIN_LUMA})`
  if (sharpness.length && median(sharpness) < MIN_SHARPNESS)
    return `too blurry (edge energy ${median(sharpness).toFixed(2)} < ${MIN_SHARPNESS})`
  return null
}

function qualityArgs(src: string, seconds: number, extra: string): string[] {
  const [w, h] = QUALITY_SIZE
  const chain =
    `fps=${QUALITY_SAMPLE_FPS},scale=${w}:${h}:force_original_aspect_ratio=increase,crop=${w}:${h}` +
    `${extra},signalstats,metadata=print:key=lavfi.signalstats.YAVG`
  return [
    '-hide_banner',
    '-nostats',
    '-t',
    seconds.toFixed(2),
    '-i',
    src,
    '-an',
    '-vf',
    chain,
  ].concat(['-f', 'null', '-'])
}

function dhash(gray: Buffer, width: number, height: number): bigint {
  let bits = 0n
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width - 1; x++)
      bits = (bits << 1n) | (gray[y * width + x]! > gray[y * width + x + 1]! ? 1n : 0n)
  return bits
}

function distance(a: bigint, b: bigint): number {
  return (a ^ b).toString(2).replace(/0/g, '').length
}

export function trimArgs(src: string, dest: string, seconds: number, grade: Grade): string[] {
  const [w, h] = BROLL_SIZE
  const filter = [
    `scale=${w}:${h}:force_original_aspect_ratio=increase`,
    `crop=${w}:${h}`,
    'fps=30',
    ...(GRADES[grade] ? [GRADES[grade]] : []),
  ].join(',')
  return [
    ...['-y', '-hide_banner', '-loglevel', 'error', '-i', src, '-t', seconds.toFixed(2), '-an'],
    ...['-vf', filter, '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '28'],
    ...['-pix_fmt', 'yuv420p', '-movflags', '+faststart', dest],
  ]
}

type Probe = { seconds: number; width: number; height: number }
type Made = { ok: true; clip: StudioClip; hash: bigint | null } | { ok: false; reason: string }

export async function runBroll(ctx: BrollCtx, input: BrollInput): Promise<BrollOutput> {
  const { config, picks } = input
  const log = (ctx.logger ?? pino({ name: 'studio-broll' })).child({
    jobId: ctx.jobId,
    itemId: ctx.itemId,
    stage: 'broll',
  })
  if (!config.enabled || config.maxClips <= 0 || picks.length === 0) {
    log.info({ enabled: config.enabled, picks: picks.length }, 'broll skipped')
    return { clips: [], skipped: [] }
  }
  await mkdir(ctx.assetsDir, { recursive: true })

  const concurrency = Math.max(1, ctx.concurrency ?? DEFAULT_CONCURRENCY)
  const kept: StudioClip[] = []
  const keptHashes: bigint[] = []
  const skipped: SkippedMedia[] = []
  const skip = (index: number, reason: string) => {
    skipped.push({ index, reason })
    log.info({ index, reason }, 'broll clip skipped')
  }

  async function probe(path: string): Promise<Probe> {
    const res = await ctx.exec('ffprobe', [
      ...['-v', 'error', '-select_streams', 'v:0'],
      ...['-show_entries', 'stream=width,height:format=duration', '-of', 'json', path],
    ])
    const data = JSON.parse(res.stdout.toString('utf8')) as {
      streams?: { width?: number; height?: number }[]
      format?: { duration?: string | number }
    }
    const seconds = Number(data.format?.duration)
    const width = Number(data.streams?.[0]?.width)
    const height = Number(data.streams?.[0]?.height)
    if (!(seconds > 0) || !(width > 0) || !(height > 0)) throw new Error('no video stream')
    return { seconds, width, height }
  }

  async function measure(args: string[]): Promise<number[]> {
    try {
      const res = await ctx.exec('ffmpeg', args)
      return [...res.stderr.matchAll(YAVG)].map((m) => Number(m[1]))
    } catch (err) {
      log.warn({ err: (err as Error).message }, 'clip quality scan failed')
      return []
    }
  }

  async function signature(path: string, seconds: number): Promise<bigint | null> {
    const [w, h] = SIGNATURE_SIZE
    try {
      const res = await ctx.exec('ffmpeg', [
        ...['-hide_banner', '-loglevel', 'error', '-ss', (seconds / 2).toFixed(2), '-i', path],
        ...['-frames:v', '1', '-vf', `scale=${w}:${h},format=gray`, '-f', 'rawvideo', '-'],
      ])
      return res.stdout.length < w * h ? null : dhash(res.stdout, w, h)
    } catch (err) {
      log.warn({ err: (err as Error).message }, 'clip signature failed')
      return null
    }
  }

  type Vetted = { ok: true; seconds: number } | { ok: false; reason: string }

  const rawPath = (index: number) => join(ctx.assetsDir, `broll${index}.src`)

  async function vet(index: number, pick: BrollPick): Promise<Vetted> {
    const raw = rawPath(index)
    try {
      const bytes = await ctx.download(pick.url, {
        maxBytes: MAX_CLIP_BYTES,
        accept: 'video/',
        attempts: DOWNLOAD_ATTEMPTS,
        check: isPexelsVideoUrl,
      })
      if (!bytes) return { ok: false, reason: 'download failed' }
      await writeFile(raw, bytes)
      let source: Probe
      try {
        source = await probe(raw)
      } catch {
        await rm(raw, { force: true })
        return { ok: false, reason: 'undecodable' }
      }
      if (source.seconds < MIN_CLIP_SECONDS) {
        await rm(raw, { force: true })
        return { ok: false, reason: 'too short' }
      }
      const seconds = Math.min(source.seconds, MAX_CLIP_SECONDS)
      const sample = Math.min(seconds, QUALITY_SECONDS)
      const [luma, sharpness] = await Promise.all([
        measure(qualityArgs(raw, sample, '')),
        measure(qualityArgs(raw, sample, `,format=gray,convolution=${LAPLACIAN}`)),
      ])
      const why = assessClip(luma, sharpness)
      if (why) {
        await rm(raw, { force: true })
        return { ok: false, reason: why }
      }
      return { ok: true, seconds }
    } catch (err) {
      log.warn({ index, err: (err as Error).message }, 'clip failed')
      await rm(raw, { force: true })
      return { ok: false, reason: 'failed' }
    }
  }

  /** One at a time and in pick order: encodes are the heavy step on a small box. */
  async function encode(index: number, pick: BrollPick, seconds: number): Promise<Made> {
    const raw = rawPath(index)
    const file = `broll${index}.mp4`
    const out = join(ctx.assetsDir, file)
    try {
      let made: Probe
      try {
        await ctx.exec('ffmpeg', trimArgs(raw, out, seconds, config.grade))
        made = await probe(out)
      } catch (err) {
        log.warn({ index, err: (err as Error).message }, 'clip trim failed')
        await rm(out, { force: true })
        return { ok: false, reason: 'trim failed' }
      }
      const about = pexelsAbout(pick.pageUrl) || pick.about?.replace(/\s+/g, ' ').trim()
      return {
        ok: true,
        hash: await signature(out, made.seconds),
        clip: {
          id: pick.id,
          file,
          seconds: Math.round(Math.min(made.seconds, MAX_CLIP_SECONDS) * 100) / 100,
          width: made.width,
          height: made.height,
          grade: config.grade,
          ...(about ? { about: about.slice(0, MAX_ABOUT_CHARS) } : {}),
          creator: pick.creator,
          creatorUrl: pick.creatorUrl,
          pageUrl: pick.pageUrl,
        },
      }
    } finally {
      await rm(raw, { force: true })
    }
  }

  const seen = new Set<string>()
  const queue: { index: number; pick: BrollPick }[] = []
  picks.forEach((pick, index) => {
    if (seen.has(pick.url)) skip(index, 'duplicate url')
    else {
      seen.add(pick.url)
      queue.push({ index, pick })
    }
  })

  while (kept.length < config.maxClips && queue.length > 0) {
    const wave = queue.splice(0, Math.min(concurrency, config.maxClips - kept.length))
    const vetted = await mapLimit(wave, concurrency, ({ index, pick }) => vet(index, pick))
    const made: Made[] = []
    for (const [i, v] of vetted.entries()) {
      const { index, pick } = wave[i]!
      made.push(v.ok ? await encode(index, pick, v.seconds) : v)
    }
    for (const [i, result] of made.entries()) {
      const index = wave[i]!.index
      if (!result.ok) {
        skip(index, result.reason)
        await rm(join(ctx.assetsDir, `broll${index}.mp4`), { force: true })
      } else if (
        result.hash !== null &&
        keptHashes.some((h) => distance(h, result.hash!) <= SAME_LOOK_BITS)
      ) {
        skip(index, 'looks like an earlier clip')
        await rm(join(ctx.assetsDir, result.clip.file), { force: true })
      } else {
        if (result.hash !== null) keptHashes.push(result.hash)
        kept.push(result.clip)
      }
    }
  }

  skipped.sort((a, b) => a.index - b.index)
  log.info({ kept: kept.length, skipped: skipped.length, grade: config.grade }, 'broll done')
  return { clips: kept, skipped }
}
