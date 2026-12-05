import { createHash } from 'node:crypto'
import { mkdir, readdir, rename, rm, stat } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { bundle } from '@remotion/bundler'
import {
  ensureBrowser,
  getCompositions,
  makeCancelSignal,
  openBrowser,
  renderFrames,
  renderMedia,
  renderStill,
} from '@remotion/renderer'
import { UserError } from './errors.js'
import type { Logger } from './log.js'

type Browser = Awaited<ReturnType<typeof openBrowser>>
export type Composition = Awaited<ReturnType<typeof getCompositions>>[number]

type Bundle = {
  sig: string
  serveUrl: string
  dir: string
  comps: Map<string, Composition>
  usedAt: number
}

export type StudioConfig = {
  bundler: 'webpack' | 'rspack'
  maxBundles: number
  recycleAfter: number
  renderConcurrency: number
  sheetConcurrency: number
  gl: string | null
}

const BROWSER_GONE =
  /Target closed|Session closed|browser has disconnected|Protocol error|ECONNRESET/i
const STALE_BUNDLE = /before initialization|is not defined|Cannot find module|is not a function/i
const WATCHED = ['src', 'public']

async function walk(dir: string, rel: string, out: string[]) {
  let entries
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch {
    return
  }
  for (const e of entries) {
    const abs = join(dir, e.name)
    const r = `${rel}/${e.name}`
    if (e.isDirectory()) await walk(abs, r, out)
    else {
      const s = await stat(abs).catch(() => null)
      if (s) out.push(`${r}:${s.mtimeMs}:${s.size}`)
    }
  }
}

/** Fingerprint of every file under src/ and public/; any edit, add or delete changes it. */
export async function signature(project: string) {
  const parts: string[] = []
  for (const d of WATCHED) await walk(join(project, d), d, parts)
  parts.sort()
  return createHash('sha1').update(parts.join('\n')).digest('hex')
}

export class Studio {
  private browser: Browser | null = null
  private bundles = new Map<string, Bundle>()
  private building = new Map<string, Promise<Bundle>>()
  private tasksSinceOpen = 0

  constructor(
    private readonly cfg: StudioConfig,
    private readonly log: Logger,
  ) {}

  async start() {
    const t0 = Date.now()
    await ensureBrowser()
    await this.getBrowser()
    this.log.info('browser ready', { ms: Date.now() - t0 })
  }

  async stop() {
    await this.browser?.close({ silent: true }).catch(() => undefined)
    this.browser = null
  }

  stats() {
    return { bundles: [...this.bundles.keys()].map((p) => basename(p)), browser: !!this.browser }
  }

  private async getBrowser() {
    if (this.browser && this.tasksSinceOpen >= this.cfg.recycleAfter) {
      this.log.info('recycling browser', { tasks: this.tasksSinceOpen })
      await this.stop()
    }
    if (!this.browser) {
      this.browser = await openBrowser('chrome', {
        chromiumOptions: this.cfg.gl ? { gl: this.cfg.gl as never } : {},
        logLevel: 'error',
      })
      this.tasksSinceOpen = 0
    }
    this.tasksSinceOpen++
    return this.browser
  }

  private async build(project: string, sig: string): Promise<Bundle> {
    const t0 = Date.now()
    const dir = join(project, '.bundle', `b-${Date.now()}`)
    await mkdir(dir, { recursive: true })
    const opts = {
      entryPoint: join(project, 'src', 'index.ts'),
      rootDir: project,
      outDir: dir,
      publicDir: join(project, 'public'),
      symlinkPublicDir: true,
      enableCaching: true,
      onProgress: () => undefined,
    }
    let serveUrl: string
    try {
      serveUrl = await bundle({ ...opts, rspack: this.cfg.bundler === 'rspack' })
    } catch (err) {
      if (this.cfg.bundler !== 'rspack') throw err
      this.log.warn('rspack bundle failed, retrying with webpack', {
        job: basename(project),
        err: (err instanceof Error ? err.message : String(err)).slice(0, 200),
      })
      serveUrl = await bundle({ ...opts, rspack: false })
    }
    const comps = await getCompositions(serveUrl, {
      puppeteerInstance: await this.getBrowser(),
      logLevel: 'error',
    })
    const prev = this.bundles.get(project)
    if (prev) await rm(prev.dir, { recursive: true, force: true })
    const b: Bundle = {
      sig,
      serveUrl,
      dir,
      comps: new Map(comps.map((c) => [c.id, c])),
      usedAt: Date.now(),
    }
    this.bundles.set(project, b)
    this.log.info('bundled', {
      job: basename(project),
      ms: Date.now() - t0,
      comps: comps.length,
      bundler: this.cfg.bundler,
    })
    await this.evict()
    return b
  }

  private async evict() {
    if (this.bundles.size <= this.cfg.maxBundles) return
    const oldest = [...this.bundles.entries()].sort((a, b) => a[1].usedAt - b[1].usedAt)[0]
    if (!oldest) return
    this.bundles.delete(oldest[0])
    await rm(oldest[1].dir, { recursive: true, force: true })
    this.log.info('evicted bundle', { job: basename(oldest[0]) })
  }

  /** Returns a bundle that matches the files on disk right now, rebuilding only if they changed. */
  async bundleFor(project: string): Promise<{ b: Bundle; rebundled: boolean }> {
    const inflight = this.building.get(project)
    if (inflight) return { b: await inflight, rebundled: true }
    const sig = await signature(project)
    const cached = this.bundles.get(project)
    if (cached && cached.sig === sig) {
      cached.usedAt = Date.now()
      return { b: cached, rebundled: false }
    }
    const p = this.build(project, sig).finally(() => this.building.delete(project))
    this.building.set(project, p)
    const b = await p
    b.usedAt = Date.now()
    return { b, rebundled: true }
  }

  private comp(b: Bundle, id: string) {
    const c = b.comps.get(id)
    if (!c) {
      const known = [...b.comps.keys()].slice(0, 40).join(', ')
      throw new UserError(`unknown composition "${id}". known: ${known}`)
    }
    return c
  }

  /**
   * Runs one render with the current bundle. A crash caused by a file saved mid-bundle or a dead
   * browser gets exactly one retry with a fresh bundle / browser.
   */
  private async withRetry<T>(
    project: string,
    fn: (b: Bundle, browser: Browser) => Promise<T>,
  ): Promise<{ result: T; rebundled: boolean }> {
    let { b, rebundled } = await this.bundleFor(project)
    try {
      return { result: await fn(b, await this.getBrowser()), rebundled }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      if (err instanceof UserError) throw err
      if (BROWSER_GONE.test(msg)) {
        this.log.warn('browser died, reopening', { job: basename(project), err: msg.slice(0, 200) })
        await this.stop()
      } else if (STALE_BUNDLE.test(msg) && (await signature(project)) !== b.sig) {
        this.log.warn('files changed during render, rebundling', { job: basename(project) })
      } else {
        throw err
      }
      ;({ b, rebundled } = await this.bundleFor(project))
      return { result: await fn(b, await this.getBrowser()), rebundled: true }
    }
  }

  async still(project: string, id: string, frame: number, scale: number, out: string) {
    return this.withRetry(project, async (b, browser) => {
      const c = this.comp(b, id)
      if (frame >= c.durationInFrames) {
        throw new UserError(
          `frame ${frame} is past the end of ${id} (${c.durationInFrames} frames)`,
        )
      }
      await renderStill({
        composition: c,
        serveUrl: b.serveUrl,
        output: out,
        frame,
        scale,
        ...(out.endsWith('.png')
          ? { imageFormat: 'png' as const }
          : { imageFormat: 'jpeg' as const, jpegQuality: 85 }),
        puppeteerInstance: browser,
        overwrite: true,
        logLevel: 'error',
        timeoutInMilliseconds: 60_000,
      })
      return { durationInFrames: c.durationInFrames }
    })
  }

  async sheet(
    project: string,
    id: string,
    pick: { frames: number[] } | { everySec: number },
    scale: number,
    tmp: string,
  ) {
    return this.withRetry(project, async (b, browser) => {
      const c = this.comp(b, id)
      await rm(tmp, { recursive: true, force: true })
      await mkdir(tmp, { recursive: true })
      if ('everySec' in pick) {
        const step = Math.max(1, Math.round(pick.everySec * c.fps))
        await renderFrames({
          composition: c,
          serveUrl: b.serveUrl,
          outputDir: tmp,
          imageFormat: 'jpeg',
          jpegQuality: 80,
          everyNthFrame: step,
          scale,
          concurrency: this.cfg.sheetConcurrency,
          puppeteerInstance: browser,
          inputProps: {},
          onStart: () => undefined,
          onFrameUpdate: () => undefined,
          logLevel: 'error',
          timeoutInMilliseconds: 60_000,
        })
        const files = (await readdir(tmp)).filter((f) => /\.jpe?g$/.test(f)).sort()
        for (const [i, f] of files.entries()) {
          await rename(join(tmp, f), join(tmp, `${String(i).padStart(4, '0')}.img.jpg`))
        }
        return { frames: files.map((_, i) => i * step) }
      }
      const frames = pick.frames.filter((f) => f < c.durationInFrames)
      if (!frames.length) throw new UserError(`no frames inside ${id} (${c.durationInFrames})`)
      for (const [i, frame] of frames.entries()) {
        await renderStill({
          composition: c,
          serveUrl: b.serveUrl,
          output: join(tmp, `${String(i).padStart(4, '0')}.img.jpg`),
          frame,
          scale,
          imageFormat: 'jpeg',
          jpegQuality: 80,
          puppeteerInstance: browser,
          overwrite: true,
          logLevel: 'error',
          timeoutInMilliseconds: 60_000,
        })
      }
      return { frames }
    })
  }

  async render(
    project: string,
    id: string,
    out: string,
    concurrency: number,
    crf: number,
    signal: AbortSignal,
    onProgress: (pct: number) => void,
  ) {
    return this.withRetry(project, async (b, browser) => {
      if (signal.aborted) throw new Error('render aborted')
      const c = this.comp(b, id)
      const { cancelSignal, cancel } = makeCancelSignal()
      signal.addEventListener('abort', cancel, { once: true })
      await renderMedia({
        composition: c,
        serveUrl: b.serveUrl,
        codec: 'h264',
        crf,
        outputLocation: out,
        concurrency,
        puppeteerInstance: browser,
        overwrite: true,
        cancelSignal,
        logLevel: 'error',
        timeoutInMilliseconds: 120_000,
        onProgress: ({ progress }) => onProgress(progress),
      })
      return { durationInFrames: c.durationInFrames }
    })
  }
}

export { UserError }
