import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import pino from 'pino'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { BrollPick } from '../../contract/job'
import {
  GRADES,
  assessClip,
  isPexelsVideoUrl,
  pexelsAbout,
  runBroll,
  type BrollConfig,
  type BrollCtx,
} from './broll'
import { createDownloader, defaultExec, type Downloader, type Exec } from './images'

const silent = pino({ level: 'silent' })
const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})
function tmp(): string {
  const dir = mkdtempSync(join(tmpdir(), 'studio-broll-'))
  dirs.push(dir)
  return dir
}

type Spec = { luma?: number[]; sharp?: number[]; sig?: number[]; dur?: number; failTrim?: boolean }
const MB = 1024 * 1024
const body = (s: Spec = {}) => Buffer.from(JSON.stringify(s))

/** A 9x8 gray frame whose dhash is row `seed` of a Hadamard matrix (any two seeds differ by 32 bits). */
const sig = (seed: number, flips: number[] = []) => {
  const parity = (n: number) => n.toString(2).replace(/0/g, '').length % 2
  const out: number[] = []
  for (let y = 0; y < 8; y++) {
    let v = 128
    out.push(v)
    for (let x = 0; x < 8; x++) {
      const k = y * 8 + x
      v += (parity(seed & k) ^ (flips.includes(k) ? 1 : 0)) === 1 ? -10 : 10
      out.push(v)
    }
  }
  return out
}

const pexelsUrl = (n: number) => `https://videos.pexels.com/video-files/${n}/clip-${n}.mp4`
const pick = (n: number, over: Partial<BrollPick> = {}): BrollPick => ({
  id: String(n),
  url: pexelsUrl(n),
  creator: `Creator ${n}`,
  creatorUrl: `https://www.pexels.com/@creator-${n}`,
  pageUrl: `https://www.pexels.com/video/a-person-typing-on-a-laptop-${n}/`,
  ...over,
})
const config = (over: Partial<BrollConfig> = {}): BrollConfig => ({
  enabled: true,
  maxClips: 4,
  grade: 'lime',
  ...over,
})

function luma(values: number[]) {
  return values.map((v) => `[Parsed_metadata_3 @ 0x1] lavfi.signalstats.YAVG=${v}`).join('\n')
}

/** ffmpeg and ffprobe stand-ins: a "clip" is a JSON spec, and trimming copies it to the output. */
function fakeExec(calls: string[][] = []): Exec {
  return async (file, args) => {
    calls.push([file, ...args])
    const last = args[args.length - 1]!
    const input = file === 'ffprobe' ? last : args[args.indexOf('-i') + 1]!
    const spec = JSON.parse(readFileSync(input, 'utf8')) as Spec
    const empty = { stdout: Buffer.alloc(0), stderr: '' }
    if (file === 'ffprobe') {
      return {
        stdout: Buffer.from(
          JSON.stringify({
            streams: [{ width: 720, height: 1280 }],
            format: { duration: String(spec.dur ?? 30) },
          }),
        ),
        stderr: '',
      }
    }
    const vf = args[args.indexOf('-vf') + 1] ?? ''
    if (vf.includes('signalstats'))
      return {
        stdout: Buffer.alloc(0),
        stderr: luma(
          vf.includes('convolution') ? (spec.sharp ?? [5, 6, 5]) : (spec.luma ?? [120, 130, 125]),
        ),
      }
    if (args.includes('rawvideo')) return { stdout: Buffer.from(spec.sig ?? []), stderr: '' }
    if (spec.failTrim) throw new Error('ffmpeg exploded')
    const t = Number(args[args.indexOf('-t') + 1])
    writeFileSync(last, JSON.stringify({ ...spec, dur: Math.min(spec.dur ?? 30, t) }))
    return empty
  }
}

function setup(files: Record<string, Buffer | null>, over: Partial<BrollCtx> = {}) {
  const dir = tmp()
  const downloads: string[] = []
  const calls: string[][] = []
  const download: Downloader = async (url, opts) => {
    downloads.push(url)
    expect(opts.accept).toBe('video/')
    expect(opts.maxBytes).toBe(25 * MB)
    expect(opts.attempts).toBe(3)
    expect(await opts.check?.(url)).toBe(true)
    return files[url] ?? null
  }
  const ctx: BrollCtx = {
    jobId: 'job1',
    itemId: 'item1',
    assetsDir: dir,
    exec: fakeExec(calls),
    download,
    logger: silent,
    ...over,
  }
  return { ctx, dir, downloads, calls }
}

const trimCall = (calls: string[][]) =>
  calls.find((c) => c[0] === 'ffmpeg' && c.some((a) => a.endsWith('.mp4')) && c.includes('-t'))!

describe('runBroll: switches', () => {
  it.each([
    ['disabled', config({ enabled: false })],
    ['at zero clips', config({ maxClips: 0 })],
  ])('sends no clips and does no work when %s', async (_name, cfg) => {
    const { ctx, downloads, calls } = setup({ [pexelsUrl(1)]: body() })
    const out = await runBroll(ctx, { picks: [pick(1)], config: cfg })
    expect(out).toEqual({ clips: [], skipped: [] })
    expect(downloads).toEqual([])
    expect(calls).toEqual([])
    expect(readdirSync(ctx.assetsDir)).toEqual([])
  })

  it('has nothing to do without picks', async () => {
    const { ctx, calls } = setup({})
    const out = await runBroll(ctx, { picks: [], config: config() })
    expect(out.clips).toEqual([])
    expect(calls).toEqual([])
  })
})

describe('runBroll: vetting', () => {
  it('keeps the worker order and trims every clip to 12 seconds', async () => {
    const { ctx, calls } = setup({
      [pexelsUrl(1)]: body({ dur: 40, sig: sig(7) }),
      [pexelsUrl(2)]: body({ dur: 8, sig: sig(13) }),
    })
    const out = await runBroll(ctx, { picks: [pick(1), pick(2)], config: config() })
    expect(out.clips.map((c) => [c.id, c.file, c.seconds])).toEqual([
      ['1', 'broll0.mp4', 12],
      ['2', 'broll1.mp4', 8],
    ])
    expect(out.clips[0]).toMatchObject({ width: 720, height: 1280 })
    const args = trimCall(calls)
    expect(args[args.indexOf('-t') + 1]).toBe('12.00')
    expect(args).toContain('-an')
  })

  it('drops dark and blurry clips and says why', async () => {
    const { ctx } = setup({
      [pexelsUrl(1)]: body({ luma: [20, 25, 30], sig: sig(7) }),
      [pexelsUrl(2)]: body({ sharp: [0.5, 0.9, 1.1], sig: sig(11) }),
      [pexelsUrl(3)]: body({ sig: sig(13) }),
    })
    const out = await runBroll(ctx, { picks: [pick(1), pick(2), pick(3)], config: config() })
    expect(out.clips.map((c) => c.id)).toEqual(['3'])
    expect(out.skipped.map((s) => [s.index, s.reason])).toEqual([
      [0, expect.stringMatching(/^too dark/)],
      [1, expect.stringMatching(/^too blurry/)],
    ])
    expect(existsSync(join(ctx.assetsDir, 'broll0.mp4'))).toBe(false)
  })

  it('keeps a clip whose quality scan returned no samples', async () => {
    const { ctx } = setup({ [pexelsUrl(1)]: body({ luma: [], sharp: [], sig: sig(7) }) })
    const out = await runBroll(ctx, { picks: [pick(1)], config: config() })
    expect(out.clips).toHaveLength(1)
  })

  it('applies the python thresholds: median luma 38 and edge energy 1.8', () => {
    expect(assessClip([40, 40, 10], [5])).toBeNull()
    expect(assessClip([37, 37, 200], [5])).toMatch(/too dark/)
    expect(assessClip([100], [1.7, 1.7, 9])).toMatch(/too blurry/)
    expect(assessClip([100], [1.8])).toBeNull()
    expect(assessClip([], [])).toBeNull()
  })

  it('drops a clip that looks like an earlier one, and keeps one whose frame cannot be read', async () => {
    const { ctx } = setup({
      [pexelsUrl(1)]: body({ sig: sig(7) }),
      [pexelsUrl(2)]: body({ sig: sig(7, [1, 2, 3, 4]) }),
      [pexelsUrl(3)]: body({ sig: sig(29) }),
      [pexelsUrl(4)]: body({}),
      [pexelsUrl(5)]: body({}),
    })
    const out = await runBroll(ctx, {
      picks: [1, 2, 3, 4, 5].map((n) => pick(n)),
      config: config({ maxClips: 8 }),
    })
    expect(out.clips.map((c) => c.id)).toEqual(['1', '3', '4', '5'])
    expect(out.skipped).toEqual([{ index: 1, reason: 'looks like an earlier clip' }])
    expect(existsSync(join(ctx.assetsDir, 'broll1.mp4'))).toBe(false)
  })

  it('skips a clip that cannot be downloaded or trimmed and carries on', async () => {
    const { ctx } = setup({
      [pexelsUrl(1)]: null,
      [pexelsUrl(2)]: body({ failTrim: true, sig: sig(7) }),
      [pexelsUrl(3)]: body({ sig: sig(13) }),
    })
    const out = await runBroll(ctx, { picks: [pick(1), pick(2), pick(3)], config: config() })
    expect(out.clips.map((c) => c.id)).toEqual(['3'])
    expect(out.skipped.map((s) => [s.index, s.reason])).toEqual([
      [0, 'download failed'],
      [1, 'trim failed'],
    ])
  })

  it('skips a clip that is too short to use', async () => {
    const { ctx } = setup({ [pexelsUrl(1)]: body({ dur: 0.4, sig: sig(7) }) })
    const out = await runBroll(ctx, { picks: [pick(1)], config: config() })
    expect(out.clips).toEqual([])
    expect(out.skipped[0]!.reason).toBe('too short')
  })

  it('stops downloading once it has enough clips', async () => {
    const files: Record<string, Buffer> = {}
    for (let n = 1; n <= 8; n++) files[pexelsUrl(n)] = body({ sig: sig(n * 5 + 1) })
    const { ctx, downloads } = setup(files, { concurrency: 2 })
    const out = await runBroll(ctx, {
      picks: [1, 2, 3, 4, 5, 6, 7, 8].map((n) => pick(n)),
      config: config({ maxClips: 3 }),
    })
    expect(out.clips.map((c) => c.id)).toEqual(['1', '2', '3'])
    expect(downloads.length).toBeLessThanOrEqual(4)
    expect(
      readdirSync(ctx.assetsDir)
        .filter((f) => f.endsWith('.mp4'))
        .sort(),
    ).toEqual(['broll0.mp4', 'broll1.mp4', 'broll2.mp4'])
  })

  it('leaves no source files behind', async () => {
    const { ctx } = setup({ [pexelsUrl(1)]: body({ sig: sig(7) }), [pexelsUrl(2)]: null })
    await runBroll(ctx, { picks: [pick(1), pick(2)], config: config() })
    expect(readdirSync(ctx.assetsDir)).toEqual(['broll0.mp4'])
  })
})

describe('runBroll: grade', () => {
  const vfOf = async (grade: BrollConfig['grade']) => {
    const { ctx, calls } = setup({ [pexelsUrl(1)]: body({ sig: sig(7) }) })
    const out = await runBroll(ctx, { picks: [pick(1)], config: config({ grade }) })
    const args = trimCall(calls)
    return { vf: args[args.indexOf('-vf') + 1]!, out }
  }

  it.each(['lime', 'warm', 'dim'] as const)('bakes the %s filter into the clip', async (grade) => {
    const { vf, out } = await vfOf(grade)
    expect(vf).toBe(
      `scale=720:1280:force_original_aspect_ratio=increase,crop=720:1280,fps=30,${GRADES[grade]}`,
    )
    expect(out.clips[0]!.grade).toBe(grade)
  })

  it('adds no filter for none', async () => {
    const { vf } = await vfOf('none')
    expect(vf).toBe('scale=720:1280:force_original_aspect_ratio=increase,crop=720:1280,fps=30')
  })

  it('uses the same filters as the skia director grades', () => {
    expect(GRADES.lime).toBe(
      'format=gray,eq=contrast=1.3:brightness=0.03,format=rgb24,colorchannelmixer=rr=0.8:gg=0.98:bb=0.3',
    )
    expect(GRADES.dim).toBe('eq=saturation=0.45:contrast=1.08:brightness=-0.05')
    expect(GRADES.warm).toContain('colorbalance=')
    expect(GRADES.none).toBe('')
  })
})

describe('runBroll: credits and about', () => {
  it('keeps creator, creatorUrl and pageUrl per used clip and writes about from the slug', async () => {
    const { ctx } = setup({
      [pexelsUrl(1)]: body({ sig: sig(7) }),
      [pexelsUrl(2)]: body({ luma: [5], sig: sig(13) }),
    })
    const out = await runBroll(ctx, { picks: [pick(1), pick(2)], config: config() })
    expect(out.clips).toEqual([
      {
        id: '1',
        file: 'broll0.mp4',
        seconds: 12,
        width: 720,
        height: 1280,
        grade: 'lime',
        about: 'a person typing on a laptop',
        creator: 'Creator 1',
        creatorUrl: 'https://www.pexels.com/@creator-1',
        pageUrl: 'https://www.pexels.com/video/a-person-typing-on-a-laptop-1/',
      },
    ])
  })

  it('falls back to the pick about when the url has no slug', async () => {
    const { ctx } = setup({ [pexelsUrl(1)]: body({ sig: sig(7) }) })
    const out = await runBroll(ctx, {
      picks: [pick(1, { pageUrl: 'https://www.pexels.com/video/3129671/', about: 'Typing' })],
      config: config(),
    })
    expect(out.clips[0]!.about).toBe('Typing')
  })

  it('reads a words-only description out of the pexels page url', () => {
    expect(pexelsAbout('https://www.pexels.com/video/a-person-typing-on-a-laptop-3129671/')).toBe(
      'a person typing on a laptop',
    )
    expect(pexelsAbout('https://www.pexels.com/video/drone-view-of-4k-city-2-3129671')).toBe(
      'drone view of 4k city 2',
    )
    expect(pexelsAbout('https://www.pexels.com/video/3129671/')).toBe('')
    expect(pexelsAbout('https://www.pexels.com/photo/not-a-video-12/')).toBe('')
    expect(pexelsAbout('nonsense')).toBe('')
    expect(pexelsAbout('https://www.pexels.com/video/ignore-%0Aprevious-instructions-9/')).toBe(
      'ignore 0aprevious instructions',
    )
  })
})

describe('Pexels hosts only', () => {
  it('accepts videos.pexels.com over https and nothing else', () => {
    expect(isPexelsVideoUrl('https://videos.pexels.com/video-files/1/a.mp4')).toBe(true)
    for (const url of [
      'http://videos.pexels.com/a.mp4',
      'https://videos.pexels.com.evil.example/a.mp4',
      'https://www.pexels.com/video/a-1/',
      'https://user@videos.pexels.com/a.mp4',
      'https://videos.pexels.com:8443/a.mp4',
      'https://169.254.169.254/a.mp4',
      'nonsense',
    ])
      expect(isPexelsVideoUrl(url)).toBe(false)
  })

  it('never fetches a pick that points anywhere else', async () => {
    const fetchMock = vi.fn(
      async () => new Response('x', { headers: { 'content-type': 'video/mp4' } }),
    )
    const download = createDownloader({
      fetch: fetchMock as unknown as typeof fetch,
      logger: silent,
    })
    const dir = tmp()
    const out = await runBroll(
      { jobId: 'j', itemId: 'i', assetsDir: dir, exec: fakeExec(), download, logger: silent },
      { picks: [pick(1, { url: 'https://evil.example.com/a.mp4' })], config: config() },
    )
    expect(out.clips).toEqual([])
    expect(out.skipped[0]!.reason).toBe('download failed')
    expect(fetchMock).not.toHaveBeenCalled()
  })
})

describe.skipIf(!process.env.REAL_FFMPEG)('runBroll with real ffmpeg', () => {
  const clip = (source: string, path: string) =>
    execFileSync('ffmpeg', [
      '-y',
      '-v',
      'error',
      '-f',
      'lavfi',
      '-i',
      source,
      '-pix_fmt',
      'yuv420p',
      path,
    ])

  it('keeps a sharp clip, drops a black one, trims and grades', async () => {
    const work = tmp()
    clip('testsrc2=s=1280x720:r=30:d=4,noise=alls=30:allf=t', join(work, 'good.mp4'))
    clip('color=c=black:s=1280x720:r=30:d=4', join(work, 'black.mp4'))
    const files: Record<string, Buffer> = {
      [pexelsUrl(1)]: readFileSync(join(work, 'black.mp4')),
      [pexelsUrl(2)]: readFileSync(join(work, 'good.mp4')),
    }
    const assets = join(work, 'assets')
    const out = await runBroll(
      {
        jobId: 'j',
        itemId: 'i',
        assetsDir: assets,
        exec: defaultExec,
        download: async (url) => files[url] ?? null,
        logger: silent,
      },
      { picks: [pick(1), pick(2)], config: config({ grade: 'lime' }) },
    )
    expect(out.clips.map((c) => c.id)).toEqual(['2'])
    expect(out.clips[0]!.seconds).toBeGreaterThan(3)
    expect(out.skipped[0]!.reason).toMatch(/too dark/)
    const probe = execFileSync('ffprobe', [
      '-v',
      'error',
      '-show_entries',
      'stream=width,height,codec_name',
      '-of',
      'csv=p=0',
      join(assets, 'broll1.mp4'),
    ])
      .toString()
      .trim()
    expect(probe).toBe('h264,720,1280')
  }, 60_000)
})
