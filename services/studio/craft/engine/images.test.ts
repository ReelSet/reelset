import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import pino from 'pino'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  createDownloader,
  defaultExec,
  isGlobalIp,
  youtubeId,
  runImages,
  type Downloader,
  type Exec,
  type ImagesConfig,
  type ImagesCtx,
  type ImagesInput,
} from './images'
import { LlmCallError } from './llm'
import { BudgetExceededError } from './meter'

const silent = pino({ level: 'silent' })
const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})
function tmp(): string {
  const dir = mkdtempSync(join(tmpdir(), 'studio-images-'))
  dirs.push(dir)
  return dir
}

type Spec = { w: number; h: number; codec?: string; gray?: number[] }
const MB = 1024 * 1024

/** 32x32 luma whose 8x8 block hash is row `i` of a Hadamard matrix: any two rows differ by 32 bits. */
function pat(i: number, flip: number[] = []): number[] {
  const parity = (n: number) => n.toString(2).replace(/0/g, '').length % 2
  return Array.from({ length: 1024 }, (_, p) => {
    const k = Math.floor(Math.floor(p / 32) / 4) * 8 + Math.floor((p % 32) / 4)
    const bright = parity(i & k) === 0
    return bright !== flip.includes(k) ? 220 : 40
  })
}
const FLAT = Array.from({ length: 1024 }, () => 128)

const spec = (over: Partial<Spec> = {}, id = 1): Spec => ({
  w: 800,
  h: 600,
  gray: pat(id),
  ...over,
})
const body = (s: Spec, pad = 0) =>
  Buffer.concat([Buffer.from(JSON.stringify(s)), Buffer.alloc(pad, 32)])

/** ffprobe and ffmpeg stand-ins: the "image" is a JSON spec, the "JPEG" a marker file. */
function fakeExec(calls: string[][] = []): Exec {
  return async (file, args) => {
    calls.push([file, ...args])
    const last = args[args.length - 1]!
    const input = file === 'ffprobe' ? last : args[args.lastIndexOf('-i') + 1]!
    const s = JSON.parse(readFileSync(input, 'utf8')) as Spec
    if (file === 'ffprobe') {
      return {
        stdout: Buffer.from(
          JSON.stringify({
            streams: [{ width: s.w, height: s.h, codec_name: s.codec ?? 'mjpeg' }],
          }),
        ),
        stderr: '',
      }
    }
    if (last === '-') return { stdout: Buffer.from(s.gray ?? FLAT), stderr: '' }
    writeFileSync(last, `JPEG ${s.w}x${s.h}`)
    return { stdout: Buffer.alloc(0), stderr: '' }
  }
}

function setup(
  files: Record<string, Buffer | null>,
  over: Partial<ImagesCtx> = {},
): { ctx: ImagesCtx; dir: string; downloads: string[]; calls: string[][] } {
  const dir = tmp()
  const downloads: string[] = []
  const calls: string[][] = []
  const download: Downloader = async (url, opts) => {
    downloads.push(url)
    expect(opts.accept).toBe('image/')
    expect(opts.maxBytes).toBe(8 * MB)
    return files[url] ?? null
  }
  const ctx: ImagesCtx = {
    jobId: 'job1',
    itemId: 'item1',
    assetsDir: dir,
    exec: fakeExec(calls),
    download,
    logger: silent,
    callRole: vi.fn(async () => ({ text: 'A factual note.' })),
    prompt: vi.fn((slot: string) => `PROMPT:${slot}`),
    ...over,
  }
  return { ctx, dir, downloads, calls }
}

const config = (over: Partial<ImagesConfig> = {}): ImagesConfig => ({
  screenshot: false,
  caption: false,
  ...over,
})
const input = (urls: string[], over: Partial<ImagesInput> = {}): ImagesInput => ({
  source: 'github',
  canonicalUrl: 'https://example.com/post',
  title: 'A post',
  images: urls.map((url) => ({ url })),
  config: config(),
  ...over,
})
const u = (n: string) => `https://img.example.com/${n}.png`

describe('runImages: collecting', () => {
  it('keeps the worker order, skips junk and near duplicates, and numbers the files', async () => {
    const { ctx, dir } = setup({
      [u('a')]: body(spec({}, 1)),
      [u('tiny')]: body(spec({ w: 100, h: 100 }, 2)),
      [u('banner')]: body(spec({ w: 3000, h: 300 }, 3)),
      [u('blank')]: body(spec({ gray: FLAT })),
      [u('dup')]: body(spec({ gray: pat(1, [9]) })),
      [u('gone')]: null,
      [u('b')]: body(spec({ w: 1600, h: 900 }, 2)),
      [u('bigGif')]: body(spec({ codec: 'gif' }, 4), 6 * MB),
      [u('c')]: body(spec({}, 4)),
    })
    const out = await runImages(
      ctx,
      input(['a', 'tiny', 'banner', 'blank', 'dup', 'gone', 'b', 'bigGif', 'c'].map(u)),
    )
    expect(out.images.map((i) => i.url)).toEqual([u('a'), u('b'), u('c')])
    expect(out.images.map((i) => i.file)).toEqual(['img0.jpg', 'img6.jpg', 'img8.jpg'])
    expect(out.images[1]).toMatchObject({ width: 1280, height: 720, kind: 'figure' })
    expect(out.skipped.map((s) => s.reason)).toEqual([
      'too small',
      'extreme aspect ratio',
      'blank',
      'near-duplicate',
      'download failed',
      'gif over 5 MB',
    ])
    expect(existsSync(join(dir, 'img0.jpg'))).toBe(true)
    expect(existsSync(join(dir, 'img1.jpg'))).toBe(false)
    expect(existsSync(join(dir, 'img0.raw'))).toBe(false)
  })

  it('keeps at most six and skips repeated urls without downloading them twice', async () => {
    const files: Record<string, Buffer> = {}
    for (let i = 1; i <= 7; i++) files[u(`p${i}`)] = body(spec({}, i))
    const { ctx, downloads } = setup(files)
    const urls = [1, 2, 3, 4, 5, 6, 7].map((i) => u(`p${i}`))
    const out = await runImages(ctx, input([urls[0]!, ...urls]))
    expect(out.images).toHaveLength(6)
    expect(out.images.map((i) => i.url)).toEqual(urls.slice(0, 6))
    expect(downloads.filter((d) => d === urls[0])).toHaveLength(1)
    expect(out.skipped.at(-1)?.reason).toBe('over the limit')
  })

  it('keeps the alt text and a kind the worker gave', async () => {
    const { ctx } = setup({ [u('a')]: body(spec()) })
    const out = await runImages(ctx, {
      ...input([]),
      images: [{ url: u('a'), alt: 'A diagram', kind: 'og' }],
    })
    expect(out.images[0]).toMatchObject({ alt: 'A diagram', kind: 'og' })
  })

  it('returns nothing, without error, when no image is usable', async () => {
    const { ctx } = setup({})
    const out = await runImages(ctx, input([u('a')]))
    expect(out.images).toEqual([])
  })
})

describe('runImages: screenshot', () => {
  const shot = (s: Spec) => vi.fn(async () => body(s))

  it('adds the page screenshot after the images when it is on and there is room', async () => {
    const screenshot = shot(spec({ w: 1280, h: 800 }, 5))
    const { ctx } = setup({ [u('a')]: body(spec()) }, { screenshot })
    const out = await runImages(ctx, input([u('a')], { config: config({ screenshot: true }) }))
    expect(screenshot).toHaveBeenCalledWith('https://example.com/post')
    expect(out.images.map((i) => i.kind)).toEqual(['figure', 'screenshot'])
    expect(out.screenshot).toBe('taken')
  })

  it('skips the screenshot silently when no crawler is wired in', async () => {
    const levels: number[] = []
    const logger = pino(
      { level: 'debug' },
      { write: (l: string) => void levels.push(JSON.parse(l).level) },
    )
    const { ctx } = setup({ [u('a')]: body(spec()) }, { logger })
    const out = await runImages(ctx, input([u('a')], { config: config({ screenshot: true }) }))
    expect(out.screenshot).toBe('off')
    expect(out.skipped).toEqual([])
    expect(out.images.map((i) => i.kind)).toEqual(['figure'])
    expect(levels.filter((l) => l >= 40)).toEqual([])
  })

  it('does not call the crawler when screenshots are off', async () => {
    const screenshot = shot(spec())
    const { ctx } = setup({ [u('a')]: body(spec()) }, { screenshot })
    const out = await runImages(ctx, input([u('a')]))
    expect(screenshot).not.toHaveBeenCalled()
    expect(out.screenshot).toBe('off')
  })

  it.each([
    ['no crawler is wired in', undefined],
    ['the crawler returns nothing', vi.fn(async () => null)],
    [
      'the crawler throws',
      vi.fn(async () => {
        throw new Error('chrome crashed')
      }),
    ],
    ['the screenshot is junk', vi.fn(async () => body(spec({ gray: FLAT })))],
  ])('is not an error when %s', async (_name, screenshot) => {
    const { ctx } = setup({ [u('a')]: body(spec()) }, { screenshot })
    const out = await runImages(ctx, input([u('a')], { config: config({ screenshot: true }) }))
    expect(out.images.map((i) => i.url)).toEqual([u('a')])
    expect(out.screenshot).not.toBe('taken')
  })

  it('skips the crawler when the images already fill the limit', async () => {
    const files: Record<string, Buffer> = {}
    for (let i = 1; i <= 6; i++) files[u(`p${i}`)] = body(spec({}, i))
    const screenshot = shot(spec({}, 7))
    const { ctx } = setup(files, { screenshot })
    const urls = [1, 2, 3, 4, 5, 6].map((i) => u(`p${i}`))
    const out = await runImages(ctx, input(urls, { config: config({ screenshot: true }) }))
    expect(screenshot).not.toHaveBeenCalled()
    expect(out.images).toHaveLength(6)
  })

  it('drops a screenshot that looks like an image already kept', async () => {
    const screenshot = shot(spec({ gray: pat(1, [3]) }))
    const { ctx } = setup({ [u('a')]: body(spec({}, 1)) }, { screenshot })
    const out = await runImages(ctx, input([u('a')], { config: config({ screenshot: true }) }))
    expect(out.images).toHaveLength(1)
    expect(out.screenshot).toBe('failed')
  })
})

describe('runImages: youtube thumbnail', () => {
  const yt = (over: Partial<ImagesInput> = {}) =>
    input([], {
      source: 'youtube',
      canonicalUrl: 'https://www.youtube.com/watch?v=abcDEF12345',
      ...over,
    })
  const max = 'https://i.ytimg.com/vi/abcDEF12345/maxresdefault.jpg'
  const hq = 'https://i.ytimg.com/vi/abcDEF12345/hqdefault.jpg'

  it('uses the maxres thumbnail when there is no image', async () => {
    const { ctx, downloads } = setup({ [max]: body(spec({ w: 1280, h: 720 })) })
    const out = await runImages(ctx, yt())
    expect(downloads).toEqual([max])
    expect(out.images).toMatchObject([{ url: max, kind: 'thumbnail' }])
  })

  it('falls back to hqdefault when maxres is missing', async () => {
    const { ctx, downloads } = setup({ [hq]: body(spec({ w: 480, h: 360 })) })
    const out = await runImages(ctx, yt())
    expect(downloads).toEqual([max, hq])
    expect(out.images[0]!.url).toBe(hq)
  })

  it('falls back when maxres is only the small placeholder', async () => {
    const { ctx } = setup({
      [max]: body(spec({ w: 120, h: 90 })),
      [hq]: body(spec({ w: 480, h: 360 })),
    })
    const out = await runImages(ctx, yt())
    expect(out.images[0]!.url).toBe(hq)
  })

  it('leaves real images alone and ignores other sources', async () => {
    const { ctx, downloads } = setup({ [u('a')]: body(spec()) })
    await runImages(ctx, yt({ images: [{ url: u('a') }] }))
    expect(downloads).toEqual([u('a')])

    const other = setup({})
    await runImages(other.ctx, input([], { source: 'news' }))
    expect(other.downloads).toEqual([])
  })

  it('reads the video id from the url shapes youtube uses', () => {
    expect(youtubeId('https://www.youtube.com/watch?v=abcDEF12345&t=3')).toBe('abcDEF12345')
    expect(youtubeId('https://youtu.be/abcDEF12345?si=x')).toBe('abcDEF12345')
    expect(youtubeId('https://www.youtube.com/shorts/abcDEF12345')).toBe('abcDEF12345')
    expect(youtubeId('https://www.youtube.com/embed/abcDEF12345')).toBe('abcDEF12345')
    expect(youtubeId('https://example.com/watch?v=abcDEF12345')).toBeNull()
    expect(youtubeId('https://www.youtube.com/watch?v=../../x')).toBeNull()
  })
})

describe('runImages: notes', () => {
  it('asks imageCaption once per kept image, with the picture and the pinned task prompt', async () => {
    const callRole = vi.fn(async () => ({ text: '  A latency chart,\n  p99 at 40 ms.  ' }))
    const prompt = vi.fn(() => 'TASK TEXT')
    const { ctx, dir } = setup(
      {
        [u('a')]: body(spec({}, 1)),
        [u('b')]: body(spec({}, 2)),
        [u('c')]: body(spec({ w: 50 }, 3)),
      },
      { callRole, prompt },
    )
    const out = await runImages(
      ctx,
      input([u('a'), u('b'), u('c')], { config: config({ caption: true }) }),
    )
    expect(callRole).toHaveBeenCalledTimes(2)
    expect(prompt).toHaveBeenCalledWith('imageCaptionTask', { title: 'A post', alt: '' })
    const [role, content] = callRole.mock.calls[0] as unknown as [string, any[]]
    expect(role).toBe('imageCaption')
    expect(content[0]).toEqual({
      type: 'image',
      source: {
        type: 'base64',
        media_type: 'image/jpeg',
        data: readFileSync(join(dir, 'img0.jpg')).toString('base64'),
      },
    })
    expect(content[1]).toEqual({ type: 'text', text: 'TASK TEXT' })
    expect(out.images.map((i) => i.note)).toEqual([
      'A latency chart, p99 at 40 ms.',
      expect.any(String),
    ])
    expect(out.captioned).toBe(2)
  })

  it('does not call the model when notes are off', async () => {
    const callRole = vi.fn(async () => ({ text: 'x' }))
    const { ctx } = setup({ [u('a')]: body(spec()) }, { callRole })
    const out = await runImages(ctx, input([u('a')]))
    expect(callRole).not.toHaveBeenCalled()
    expect(out.images[0]!.note).toBeUndefined()
  })

  it('keeps an image whose note failed, and moves on', async () => {
    const callRole = vi
      .fn()
      .mockRejectedValueOnce(new LlmCallError('boom', 500))
      .mockResolvedValueOnce({ text: 'Second.' })
    const { ctx } = setup(
      { [u('a')]: body(spec({}, 1)), [u('b')]: body(spec({}, 2)) },
      { callRole },
    )
    const out = await runImages(ctx, input([u('a'), u('b')], { config: config({ caption: true }) }))
    expect(out.images).toHaveLength(2)
    expect(out.images.filter((i) => i.note === 'Second.')).toHaveLength(1)
    expect(out.images.filter((i) => i.note === undefined)).toHaveLength(1)
    expect(out.captioned).toBe(1)
  })

  it('lets a spent budget stop the stage', async () => {
    const callRole = vi.fn().mockRejectedValue(new BudgetExceededError('imageCaption', 1.2, 1))
    const { ctx } = setup({ [u('a')]: body(spec()) }, { callRole })
    await expect(
      runImages(ctx, input([u('a')], { config: config({ caption: true }) })),
    ).rejects.toBeInstanceOf(BudgetExceededError)
  })

  it('passes the alt text into the task variables', async () => {
    const prompt = vi.fn(() => 'T')
    const { ctx } = setup({ [u('a')]: body(spec()) }, { prompt })
    await runImages(ctx, {
      ...input([], { config: config({ caption: true }) }),
      images: [{ url: u('a'), alt: 'Release chart' }],
    })
    expect(prompt).toHaveBeenCalledWith('imageCaptionTask', {
      title: 'A post',
      alt: 'Release chart',
    })
  })
})

describe('createDownloader', () => {
  const PUBLIC = ['93.184.216.34']
  const lookup = vi.fn(async (host: string) =>
    host === 'intranet.example' ? ['10.0.0.5'] : PUBLIC,
  )
  const png = (init: ResponseInit = {}, data = 'bytes') =>
    new Response(data, { status: 200, headers: { 'content-type': 'image/png' }, ...init })
  const opts = (over = {}) => ({ maxBytes: 100, accept: 'image/', ...over })
  const make = (fn: (...a: any[]) => Promise<Response>, over = {}) => {
    const fetchMock = vi.fn(fn)
    const sleep = vi.fn(async () => {})
    const dl = createDownloader({
      fetch: fetchMock as unknown as typeof fetch,
      lookup,
      sleep,
      logger: silent,
      ...over,
    })
    return { dl, fetchMock, sleep }
  }

  it('returns the bytes of a public https image and never follows redirects itself', async () => {
    const { dl, fetchMock } = make(async () => png())
    const got = await dl('https://img.example.com/a.png', opts())
    expect(got?.toString()).toBe('bytes')
    expect(fetchMock.mock.calls[0]![1]).toMatchObject({ redirect: 'manual' })
  })

  it.each([
    ['http', 'http://img.example.com/a.png'],
    ['credentials', 'https://user:pw@img.example.com/a.png'],
    ['a port', 'https://img.example.com:8443/a.png'],
    ['a loopback literal', 'https://127.0.0.1/a.png'],
    ['a metadata literal', 'https://169.254.169.254/latest'],
    ['an ipv6 loopback', 'https://[::1]/a.png'],
    ['a host that resolves to a private address', 'https://intranet.example/a.png'],
    ['not a url', 'nonsense'],
  ])('refuses %s before any request', async (_name, url) => {
    const { dl, fetchMock } = make(async () => png())
    expect(await dl(url, opts())).toBeNull()
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('follows a redirect to another public host and checks every hop', async () => {
    const { dl, fetchMock } = make(async (url: string) =>
      url.includes('short')
        ? new Response(null, {
            status: 302,
            headers: { location: 'https://cdn.example.com/a.png' },
          })
        : png(),
    )
    expect(await dl('https://short.example.com/x', opts())).not.toBeNull()
    expect(fetchMock.mock.calls.map((c) => c[0])).toEqual([
      'https://short.example.com/x',
      'https://cdn.example.com/a.png',
    ])
  })

  it('blocks a redirect into a private host and a redirect loop', async () => {
    const hop = make(
      async () =>
        new Response(null, { status: 302, headers: { location: 'https://intranet.example/' } }),
    )
    expect(await hop.dl('https://a.example.com/x', opts())).toBeNull()
    expect(hop.fetchMock).toHaveBeenCalledTimes(1)

    const loop = make(
      async () =>
        new Response(null, { status: 302, headers: { location: 'https://a.example.com/x' } }),
    )
    expect(await loop.dl('https://a.example.com/x', opts())).toBeNull()
    expect(loop.fetchMock.mock.calls.length).toBeLessThanOrEqual(4)
  })

  it('refuses the wrong content type and oversize bodies', async () => {
    expect(
      await make(async () => png({ headers: { 'content-type': 'text/html' } })).dl(
        'https://a.example.com/x',
        opts(),
      ),
    ).toBeNull()
    expect(
      await make(async () =>
        png({ headers: { 'content-type': 'image/png', 'content-length': '5000' } }),
      ).dl('https://a.example.com/x', opts()),
    ).toBeNull()
    const streamed = make(async () => png({}, 'x'.repeat(500)))
    expect(await streamed.dl('https://a.example.com/x', opts())).toBeNull()
  })

  it('retries a 503 and gives up on a 404 at once', async () => {
    const flaky = make(async () => new Response('', { status: 503 }))
    flaky.fetchMock.mockResolvedValueOnce(new Response('', { status: 503 }))
    flaky.fetchMock.mockResolvedValueOnce(png())
    expect(await flaky.dl('https://a.example.com/x', opts({ attempts: 3 }))).not.toBeNull()
    expect(flaky.sleep).toHaveBeenCalledTimes(1)

    const gone = make(async () => new Response('', { status: 404 }))
    expect(await gone.dl('https://a.example.com/x', opts({ attempts: 3 }))).toBeNull()
    expect(gone.fetchMock).toHaveBeenCalledTimes(1)
  })

  it('retries a network error and then returns null instead of throwing', async () => {
    const down = make(async () => {
      throw new TypeError('fetch failed')
    })
    expect(await down.dl('https://a.example.com/x', opts({ attempts: 2 }))).toBeNull()
    expect(down.fetchMock).toHaveBeenCalledTimes(2)
  })

  it('accepts a custom url check', async () => {
    const { dl, fetchMock } = make(async () => png())
    expect(await dl('https://a.example.com/x', opts({ check: () => false }))).toBeNull()
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('knows which addresses are global', () => {
    for (const ip of ['93.184.216.34', '8.8.8.8', '2606:4700:4700::1111'])
      expect(isGlobalIp(ip)).toBe(true)
    for (const ip of [
      '10.1.2.3',
      '172.16.0.1',
      '192.168.1.1',
      '127.0.0.1',
      '169.254.169.254',
      '100.64.0.1',
      '0.0.0.0',
      '224.0.0.1',
      '::1',
      '::',
      'fe80::1',
      'fd00::1',
      '::ffff:10.0.0.1',
      '2001:db8::1',
      'not an ip',
    ])
      expect(isGlobalIp(ip)).toBe(false)
  })
})

describe.skipIf(!process.env.REAL_FFMPEG)('runImages with real ffmpeg', () => {
  const make = (args: string[], out: string) => {
    execFileSync('ffmpeg', ['-y', '-v', 'error', ...args, out])
    return readFileSync(out)
  }

  it('re-encodes a bounded jpeg, rejects a blank one and drops a near duplicate', async () => {
    const work = tmp()
    mkdirSync(join(work, 'src'))
    const photo = make(
      ['-f', 'lavfi', '-i', 'testsrc2=s=1920x1080', '-frames:v', '1'],
      join(work, 'src/a.png'),
    )
    const blank = make(
      ['-f', 'lavfi', '-i', 'color=c=gray:s=640x480', '-frames:v', '1'],
      join(work, 'src/b.png'),
    )
    const files: Record<string, Buffer> = {
      [u('a')]: photo,
      [u('blank')]: blank,
      [u('copy')]: photo,
    }
    const assets = join(work, 'assets')
    mkdirSync(assets)
    const out = await runImages(
      {
        jobId: 'j',
        itemId: 'i',
        assetsDir: assets,
        exec: defaultExec,
        download: async (url) => files[url] ?? null,
        logger: silent,
        callRole: async () => ({ text: '' }),
        prompt: () => '',
      },
      input([u('a'), u('blank'), u('copy')]),
    )
    expect(out.images).toHaveLength(1)
    expect(out.images[0]).toMatchObject({ width: 1280, height: 720, file: 'img0.jpg' })
    expect(out.skipped.map((s) => s.reason)).toEqual(['blank', 'near-duplicate'])
    const probe = execFileSync('ffprobe', [
      '-v',
      'error',
      '-show_entries',
      'stream=width,height,codec_name',
      '-of',
      'csv=p=0',
      join(assets, 'img0.jpg'),
    ])
      .toString()
      .trim()
    expect(probe).toBe('mjpeg,1280,720')
  })
})
