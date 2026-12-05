import type Anthropic from '@anthropic-ai/sdk'
import { execFile } from 'node:child_process'
import { mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { lookup as dnsLookup } from 'node:dns/promises'
import { isIP } from 'node:net'
import { join } from 'node:path'
import pino, { type Logger } from 'pino'
import type { JobImage, PromptSlot, StudioCraftJob } from '../../contract/job'
import { BudgetExceededError } from './meter'
import { MissingKeyError, UnknownRoleError, VisionUnsupportedError, type LlmResult } from './llm'

const MB = 1024 * 1024

export type ExecResult = { stdout: Buffer; stderr: string }
export type Exec = (
  file: 'ffmpeg' | 'ffprobe',
  args: string[],
  opts?: { timeoutMs?: number },
) => Promise<ExecResult>

export const FFMPEG_TIMEOUT_MS = 90_000

export class ExecError extends Error {
  constructor(
    readonly file: string,
    cause: unknown,
    stderr: Buffer | string,
  ) {
    const tail = stderr.toString().trim().slice(-300)
    super(`${file} failed${tail ? `: ${tail}` : ''}`, { cause })
    this.name = 'ExecError'
  }
}

export const defaultExec: Exec = (file, args, opts) =>
  new Promise((resolve, reject) => {
    execFile(
      file,
      args,
      { encoding: 'buffer', maxBuffer: 64 * MB, timeout: opts?.timeoutMs ?? FFMPEG_TIMEOUT_MS },
      (err, stdout, stderr) => {
        if (err) reject(new ExecError(file, err, stderr))
        else resolve({ stdout, stderr: stderr.toString('utf8') })
      },
    )
  })

export type DownloadOptions = {
  maxBytes: number
  /** Content-Type prefix the reply must start with, like `image/`. */
  accept: string
  attempts?: number
  /** Runs on the url and on every redirect target before it is fetched. Default: public https. */
  check?: (url: string) => boolean | Promise<boolean>
}
export type Downloader = (url: string, opts: DownloadOptions) => Promise<Buffer | null>

export type DownloaderDeps = {
  fetch?: typeof fetch
  lookup?: (host: string) => Promise<string[]>
  sleep?: (ms: number) => Promise<void>
  logger?: Logger
  timeoutMs?: number
}

const MAX_REDIRECTS = 3
const FETCH_TIMEOUT_MS = 10_000
const RETRY_BACKOFF_MS = [1000, 2000]
const USER_AGENT = 'reelset-studio/1'

function parseV4(ip: string): number | null {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip)
  if (!m) return null
  const parts = m.slice(1).map(Number)
  if (parts.some((p) => p > 255)) return null
  return ((parts[0]! << 24) | (parts[1]! << 16) | (parts[2]! << 8) | parts[3]!) >>> 0
}

const V4_BLOCKED: [string, number][] = [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 3],
]

function v4Global(n: number): boolean {
  return !V4_BLOCKED.some(([base, bits]) => {
    const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0
    return (n & mask) >>> 0 === (parseV4(base)! & mask) >>> 0
  })
}

function parseV6(input: string): bigint | null {
  let s = input.toLowerCase()
  const zone = s.indexOf('%')
  if (zone >= 0) s = s.slice(0, zone)
  const dotted = /^(.*:)(\d+\.\d+\.\d+\.\d+)$/.exec(s)
  if (dotted) {
    const v4 = parseV4(dotted[2]!)
    if (v4 === null) return null
    s = `${dotted[1]}${(v4 >>> 16).toString(16)}:${(v4 & 0xffff).toString(16)}`
  }
  const halves = s.split('::')
  if (halves.length > 2) return null
  const head = halves[0] ? halves[0].split(':') : []
  const tail = halves.length === 2 && halves[1] ? halves[1].split(':') : []
  let groups: string[]
  if (halves.length === 1) {
    groups = head
  } else {
    const fill = 8 - head.length - tail.length
    if (fill < 1) return null
    groups = [...head, ...Array<string>(fill).fill('0'), ...tail]
  }
  if (groups.length !== 8 || groups.some((g) => !/^[0-9a-f]{1,4}$/.test(g))) return null
  return groups.reduce((acc, g) => (acc << 16n) | BigInt(parseInt(g, 16)), 0n)
}

const V6_BLOCKED: [bigint, number][] = [
  [0n, 128],
  [1n, 128],
  [0x100n << 112n, 64],
  [0x2001n << 112n, 23],
  [0x20010db8n << 96n, 32],
  [0x2002n << 112n, 16],
  [0xfc00n << 112n, 7],
  [0xfe80n << 112n, 10],
  [0xffn << 120n, 8],
]

/** True only for globally routable addresses: no loopback, private, link-local or metadata targets. */
export function isGlobalIp(ip: string): boolean {
  const kind = isIP(ip)
  if (kind === 4) return v4Global(parseV4(ip)!)
  if (kind !== 6) return false
  const n = parseV6(ip)
  if (n === null) return false
  if (n >> 32n === 0xffffn) return v4Global(Number(n & 0xffffffffn))
  if (n >> 32n === (0x64ff9bn << 64n) >> 32n) return v4Global(Number(n & 0xffffffffn))
  return !V6_BLOCKED.some(([base, bits]) => n >> BigInt(128 - bits) === base >> BigInt(128 - bits))
}

export function httpsParts(url: string): URL | null {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return null
  }
  if (parsed.protocol !== 'https:' || !parsed.hostname) return null
  if (parsed.username || parsed.password) return null
  if (parsed.port && parsed.port !== '443') return null
  return parsed
}

const defaultLookup = async (host: string): Promise<string[]> =>
  (await dnsLookup(host, { all: true })).map((a) => a.address)

/** https to a host whose every address is globally routable. */
export async function isPublicHttpsUrl(
  url: string,
  lookup: (host: string) => Promise<string[]> = defaultLookup,
): Promise<boolean> {
  const parsed = httpsParts(url)
  if (!parsed) return false
  const host = parsed.hostname.replace(/^\[|\]$/g, '')
  if (isIP(host)) return isGlobalIp(host)
  try {
    const addresses = await lookup(host)
    return addresses.length > 0 && addresses.every(isGlobalIp)
  } catch {
    return false
  }
}

class TransientHttp extends Error {}

function isTransient(err: unknown): boolean {
  if (err instanceof TransientHttp) return true
  const name = (err as { name?: string }).name
  return err instanceof TypeError || name === 'TimeoutError' || name === 'AbortError'
}

async function readLimited(res: Response, limit: number): Promise<Buffer | null> {
  const declared = Number(res.headers.get('content-length'))
  if (Number.isFinite(declared) && declared > limit) {
    await res.body?.cancel()
    return null
  }
  if (!res.body) return null
  const chunks: Buffer[] = []
  let total = 0
  const reader = res.body.getReader()
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    total += value.byteLength
    if (total > limit) {
      await reader.cancel()
      return null
    }
    chunks.push(Buffer.from(value))
  }
  return Buffer.concat(chunks)
}

/** A bounded, SSRF-guarded GET: checks every redirect hop, caps size, retries transient failures. Never throws. */
export function createDownloader(deps: DownloaderDeps = {}): Downloader {
  const fetchFn = deps.fetch ?? fetch
  const lookup = deps.lookup ?? defaultLookup
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)))
  const log = (deps.logger ?? pino({ name: 'studio-download' })).child({ stage: 'download' })
  const timeoutMs = deps.timeoutMs ?? FETCH_TIMEOUT_MS

  return async (url, opts) => {
    const check = opts.check ?? ((u: string) => isPublicHttpsUrl(u, lookup))
    const attempts = opts.attempts ?? 1
    const host = (() => {
      try {
        return new URL(url).hostname
      } catch {
        return 'invalid'
      }
    })()
    for (let attempt = 1; attempt <= attempts; attempt++) {
      try {
        let current = url
        for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
          if (!(await check(current))) {
            log.warn({ host: new URL(current, url).hostname || host }, 'download refused')
            return null
          }
          const res = await fetchFn(current, {
            redirect: 'manual',
            headers: { 'user-agent': USER_AGENT, accept: `${opts.accept}*` },
            signal: AbortSignal.timeout(timeoutMs),
          })
          const location = res.headers.get('location')
          if (res.status >= 300 && res.status < 400 && location) {
            await res.body?.cancel()
            current = new URL(location, current).toString()
            continue
          }
          if (res.status === 429 || res.status >= 500) {
            await res.body?.cancel()
            throw new TransientHttp(`status ${res.status}`)
          }
          if (!res.ok) {
            await res.body?.cancel()
            log.warn({ host, status: res.status }, 'download failed')
            return null
          }
          const type = (res.headers.get('content-type') ?? '').toLowerCase()
          if (!type.startsWith(opts.accept)) {
            await res.body?.cancel()
            log.warn({ host, type: type.slice(0, 40) }, 'download refused: content type')
            return null
          }
          const data = await readLimited(res, opts.maxBytes)
          if (!data) log.warn({ host, maxBytes: opts.maxBytes }, 'download refused: too large')
          return data
        }
        log.warn({ host }, 'download refused: too many redirects')
        return null
      } catch (err) {
        if (attempt < attempts && isTransient(err)) {
          log.warn({ host, attempt }, 'download retry')
          await sleep(RETRY_BACKOFF_MS[Math.min(attempt - 1, RETRY_BACKOFF_MS.length - 1)]!)
          continue
        }
        log.warn({ host, attempt, err: (err as Error).message }, 'download failed')
        return null
      }
    }
    return null
  }
}

/** Runs `fn` over `items` with at most `limit` in flight; results keep input order. */
export async function mapLimit<T, R>(
  items: T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const out = new Array<R>(items.length)
  let next = 0
  let failed = false
  const worker = async () => {
    while (!failed && next < items.length) {
      const i = next++
      try {
        out[i] = await fn(items[i]!, i)
      } catch (err) {
        failed = true
        throw err
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker))
  return out
}

export type MediaCtx = {
  jobId: string
  itemId: string
  /** Folder the stage writes its files into, created when missing. */
  assetsDir: string
  exec: Exec
  download: Downloader
  logger?: Logger
  concurrency?: number
}

export type SkippedMedia = { index: number; reason: string; host?: string }

export type ImageKind = 'og' | 'thumbnail' | 'figure' | 'screenshot' | 'avatar'

export type ImagesCtx = MediaCtx & {
  callRole: (
    role: 'imageCaption',
    content: Anthropic.Messages.ContentBlockParam[],
  ) => Promise<Pick<LlmResult, 'text'>>
  prompt: (slot: PromptSlot, vars: Record<string, string>) => string
  /** The box research crawler: page bytes as an image, or null. Without one the stage skips the screenshot quietly. */
  screenshot?: (url: string) => Promise<Buffer | null>
}

export type ImagesConfig = {
  screenshot: boolean
  /** Ask the imageCaption role for one note per image. */
  caption: boolean
  limit?: number
}

export type ImagesInput = {
  source: StudioCraftJob['source']
  canonicalUrl: string
  title: string
  images: (JobImage & { kind?: ImageKind })[]
  config: ImagesConfig
}

export type StudioImage = {
  /** Relative to assetsDir. */
  file: string
  url: string
  kind: ImageKind
  width: number
  height: number
  alt?: string
  note?: string
}

export type ImagesOutput = {
  images: StudioImage[]
  skipped: SkippedMedia[]
  screenshot: 'off' | 'skipped' | 'unavailable' | 'taken' | 'failed'
  captioned: number
}

export const MAX_SOURCE_IMAGES = 6
export const MAX_DOWNLOAD_BYTES = 8 * MB
const MAX_GIF_BYTES = 5 * MB
const MIN_WIDTH = 240
const MIN_HEIGHT = 140
const MAX_ASPECT = 5
const MAX_SIDE = 1280
const HASH_DISTANCE = 5
const MIN_STDDEV = 4
const SAMPLE = 32
const DEFAULT_CONCURRENCY = 4
const MAX_NOTE_CHARS = 400
const YOUTUBE_ID = /^[A-Za-z0-9_-]{11}$/

export function youtubeId(url: string): string | null {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return null
  }
  const host = parsed.hostname.replace(/^www\./, '')
  let id: string | null = null
  if (host === 'youtu.be') id = parsed.pathname.split('/')[1] ?? null
  else if (host === 'youtube.com' || host === 'm.youtube.com') {
    const m = /^\/(?:shorts|embed|live)\/([^/]+)/.exec(parsed.pathname)
    id = m ? m[1]! : parsed.pathname === '/watch' ? parsed.searchParams.get('v') : null
  }
  return id && YOUTUBE_ID.test(id) ? id : null
}

type Candidate = JobImage & { kind?: ImageKind }
type Prepared = {
  index: number
  cand: Candidate
  kind: ImageKind
  raw: string
  width: number
  height: number
  hash: bigint
}
type Attempt = { ok: true; prepared: Prepared } | { ok: false; reason: string }

function hostOf(url: string): string | undefined {
  try {
    return new URL(url).hostname
  } catch {
    return undefined
  }
}

function popcount(n: bigint): number {
  return n.toString(2).replace(/0/g, '').length
}

function describeLuma(gray: Buffer): { stddev: number; hash: bigint } {
  const cell = SAMPLE / 8
  const blocks: number[] = []
  for (let by = 0; by < 8; by++)
    for (let bx = 0; bx < 8; bx++) {
      let sum = 0
      for (let y = 0; y < cell; y++)
        for (let x = 0; x < cell; x++) sum += gray[(by * cell + y) * SAMPLE + bx * cell + x]!
      blocks.push(sum / (cell * cell))
    }
  const mean = blocks.reduce((a, b) => a + b, 0) / 64
  let hash = 0n
  blocks.forEach((b, i) => {
    if (b >= mean) hash |= 1n << BigInt(i)
  })
  const all = Array.from(gray.subarray(0, SAMPLE * SAMPLE))
  const m = all.reduce((a, b) => a + b, 0) / all.length
  const variance = all.reduce((a, b) => a + (b - m) ** 2, 0) / all.length
  return { stddev: Math.sqrt(variance), hash }
}

/** Alpha is flattened onto white; animated formats keep the first frame. */
function flattenArgs(raw: string, w: number, h: number, tail: string[]): string[] {
  return [
    '-y',
    '-v',
    'error',
    '-f',
    'lavfi',
    '-i',
    `color=c=white:s=${w}x${h}`,
    '-i',
    raw,
    '-filter_complex',
    `[1:v]scale=${w}:${h}:flags=lanczos,format=rgba[im];[0:v][im]overlay=shortest=1:format=auto,${tail[0]}`,
    '-frames:v',
    '1',
    ...tail.slice(1),
  ]
}

const even = (n: number) => Math.max(2, 2 * Math.round(n / 2))

export async function runImages(ctx: ImagesCtx, input: ImagesInput): Promise<ImagesOutput> {
  const log = (ctx.logger ?? pino({ name: 'studio-images' })).child({
    jobId: ctx.jobId,
    itemId: ctx.itemId,
    stage: 'images',
  })
  const limit = input.config.limit ?? MAX_SOURCE_IMAGES
  const concurrency = ctx.concurrency ?? DEFAULT_CONCURRENCY
  const skipped: SkippedMedia[] = []
  const kept: Prepared[] = []
  let nextIndex = input.images.length
  let screenshotState: ImagesOutput['screenshot'] = input.config.screenshot ? 'failed' : 'off'

  await mkdir(ctx.assetsDir, { recursive: true })

  const skip = (index: number, reason: string, url?: string) => {
    skipped.push({ index, reason, ...(url && hostOf(url) ? { host: hostOf(url)! } : {}) })
    log.info({ index, reason, host: url ? hostOf(url) : undefined }, 'image skipped')
  }

  async function prepare(index: number, cand: Candidate, bytes: Buffer): Promise<Attempt> {
    const raw = join(ctx.assetsDir, `img${index}.raw`)
    try {
      await writeFile(raw, bytes)
      const probe = await ctx.exec('ffprobe', [
        '-v',
        'error',
        '-select_streams',
        'v:0',
        '-show_entries',
        'stream=width,height,codec_name',
        '-of',
        'json',
        raw,
      ])
      const stream = (JSON.parse(probe.stdout.toString('utf8')) as { streams?: any[] }).streams?.[0]
      const width = Number(stream?.width)
      const height = Number(stream?.height)
      if (!(width > 0) || !(height > 0)) throw new Error('no video stream')
      if (stream.codec_name === 'gif' && (await stat(raw)).size > MAX_GIF_BYTES)
        return reject(raw, 'gif over 5 MB')
      if (width < MIN_WIDTH || height < MIN_HEIGHT) return reject(raw, 'too small')
      if (width > height * MAX_ASPECT || height > width * MAX_ASPECT)
        return reject(raw, 'extreme aspect ratio')
      const sample = await ctx.exec('ffmpeg', [
        ...flattenArgs(raw, SAMPLE, SAMPLE, ['format=gray', '-f', 'rawvideo', '-']),
      ])
      if (sample.stdout.length < SAMPLE * SAMPLE) throw new Error('no frame')
      const { stddev, hash } = describeLuma(sample.stdout)
      if (stddev < MIN_STDDEV) return reject(raw, 'blank')
      return {
        ok: true,
        prepared: { index, cand, kind: cand.kind ?? 'figure', raw, width, height, hash },
      }
    } catch (err) {
      log.info({ index, err: (err as Error).message }, 'image not decodable')
      return reject(raw, 'undecodable')
    }
  }

  async function reject(raw: string, reason: string): Promise<Attempt> {
    await rm(raw, { force: true })
    return { ok: false, reason }
  }

  function admit(p: Prepared): string | null {
    if (kept.some((k) => popcount(k.hash ^ p.hash) <= HASH_DISTANCE)) return 'near-duplicate'
    if (kept.length >= limit) return 'over the limit'
    kept.push(p)
    return null
  }

  async function drop(p: Prepared) {
    await rm(p.raw, { force: true })
  }

  async function take(index: number, cand: Candidate, bytes: Buffer): Promise<boolean> {
    const attempt = await prepare(index, cand, bytes)
    if (!attempt.ok) {
      skip(index, attempt.reason, cand.url)
      return false
    }
    const why = admit(attempt.prepared)
    if (why) {
      skip(index, why, cand.url)
      await drop(attempt.prepared)
      return false
    }
    return true
  }

  const seen = new Set<string>()
  const candidates = input.images
    .map((cand, index) => ({ cand, index }))
    .filter(({ cand, index }) => {
      const key = cand.url.split('#')[0]!
      if (seen.has(key)) {
        skip(index, 'duplicate url', cand.url)
        return false
      }
      seen.add(key)
      return true
    })

  const prepared = await mapLimit(candidates, concurrency, async ({ cand, index }) => {
    const bytes = await ctx.download(cand.url, { maxBytes: MAX_DOWNLOAD_BYTES, accept: 'image/' })
    if (!bytes) return { index, attempt: { ok: false, reason: 'download failed' } as Attempt, cand }
    return { index, attempt: await prepare(index, cand, bytes), cand }
  })
  for (const { index, attempt, cand } of prepared) {
    if (!attempt.ok) {
      skip(index, attempt.reason, cand.url)
      continue
    }
    const why = admit(attempt.prepared)
    if (why) {
      skip(index, why, cand.url)
      await drop(attempt.prepared)
    }
  }

  if (kept.length === 0 && input.source === 'youtube') {
    const id = youtubeId(input.canonicalUrl)
    for (const name of id ? ['maxresdefault', 'hqdefault'] : []) {
      const url = `https://i.ytimg.com/vi/${id}/${name}.jpg`
      const index = nextIndex++
      const bytes = await ctx.download(url, { maxBytes: MAX_DOWNLOAD_BYTES, accept: 'image/' })
      if (!bytes) {
        skip(index, 'download failed', url)
        continue
      }
      if (await take(index, { url, kind: 'thumbnail' }, bytes)) {
        log.info({ name }, 'using the video thumbnail')
        break
      }
    }
  }

  if (input.config.screenshot) {
    if (kept.length >= limit) screenshotState = 'skipped'
    else if (!ctx.screenshot) screenshotState = 'off'
    else {
      const index = nextIndex++
      let bytes: Buffer | null = null
      try {
        bytes = await ctx.screenshot(input.canonicalUrl)
      } catch (err) {
        log.warn({ err: (err as Error).message }, 'page screenshot failed')
      }
      if (bytes && (await take(index, { url: input.canonicalUrl, kind: 'screenshot' }, bytes)))
        screenshotState = 'taken'
      else if (!bytes) skip(index, 'screenshot unavailable')
    }
  }

  const images = (
    await mapLimit(kept, concurrency, async (p): Promise<StudioImage | null> => {
      const file = `img${p.index}.jpg`
      try {
        const scale = Math.min(1, MAX_SIDE / Math.max(p.width, p.height))
        const w = even(p.width * scale)
        const h = even(p.height * scale)
        await ctx.exec(
          'ffmpeg',
          flattenArgs(p.raw, w, h, ['format=yuvj420p', '-q:v', '3', join(ctx.assetsDir, file)]),
        )
        return {
          file,
          url: p.cand.url,
          kind: p.kind,
          width: w,
          height: h,
          ...(p.cand.alt ? { alt: p.cand.alt } : {}),
        }
      } catch (err) {
        skip(p.index, 'encode failed', p.cand.url)
        log.warn({ index: p.index, err: (err as Error).message }, 'image encode failed')
        return null
      } finally {
        await rm(p.raw, { force: true })
      }
    })
  ).filter((i): i is StudioImage => i !== null)

  let captioned = 0
  if (input.config.caption) {
    await mapLimit(images, concurrency, async (image) => {
      const note = await caption(ctx, log, input.title, image)
      if (note) {
        image.note = note
        captioned++
      }
    })
  }

  skipped.sort((a, b) => a.index - b.index)
  log.info(
    { kept: images.length, skipped: skipped.length, screenshot: screenshotState, captioned },
    'images done',
  )
  return { images, skipped, screenshot: screenshotState, captioned }
}

async function caption(
  ctx: ImagesCtx,
  log: Logger,
  title: string,
  image: StudioImage,
): Promise<string | undefined> {
  const data = (await readFile(join(ctx.assetsDir, image.file))).toString('base64')
  const task = ctx.prompt('imageCaptionTask', { title, alt: image.alt ?? '' })
  try {
    const reply = await ctx.callRole('imageCaption', [
      { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data } },
      { type: 'text', text: task },
    ])
    const note = reply.text.replace(/\s+/g, ' ').trim().slice(0, MAX_NOTE_CHARS)
    return note || undefined
  } catch (err) {
    if (
      err instanceof BudgetExceededError ||
      err instanceof MissingKeyError ||
      err instanceof VisionUnsupportedError ||
      err instanceof UnknownRoleError
    )
      throw err
    log.warn({ file: image.file, err: (err as Error).name }, 'image note failed')
    return undefined
  }
}
