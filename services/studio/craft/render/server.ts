import { mkdir, rm, stat } from 'node:fs/promises'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { basename, dirname, join } from 'node:path'
import { loadConfig } from './config.js'
import { createConfinement } from './confine.js'
import { defaultExec, encodeReel } from './encode.js'
import { CodedError, UserError } from './errors.js'
import { createLogger } from './log.js'
import { Queue } from './queue.js'
import { runInSlot } from './slot.js'
import { Studio } from './studio.js'

const exec = defaultExec
const cfg = loadConfig(process.env)

const log = createLogger({ svc: 'render' })
const studio = new Studio(cfg, log)
const queue = new Queue(cfg.slots)
const confine = createConfinement(cfg.roots)
const roots = confine.roots

const ID = /^[A-Za-z0-9_-]{1,80}$/

const projectDir = (p: unknown) => confine.project(p)
const outPath = (project: string, out: unknown, exts: string[]) => confine.out(project, out, exts)

function compId(c: unknown, fallback?: string) {
  const v = c ?? fallback
  if (typeof v !== 'string' || !ID.test(v))
    throw new UserError('composition must match [A-Za-z0-9_-]')
  return v
}

function intIn(v: unknown, name: string, min: number, max: number) {
  if (typeof v !== 'number' || !Number.isInteger(v) || v < min || v > max) {
    throw new UserError(`${name} must be an integer in [${min}, ${max}]`)
  }
  return v
}

function numIn(v: unknown, name: string, min: number, max: number, d: number) {
  if (v === undefined) return d
  if (typeof v !== 'number' || !(v >= min && v <= max)) {
    throw new UserError(`${name} must be a number in [${min}, ${max}]`)
  }
  return v
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const c of req) {
    size += (c as Buffer).length
    if (size > 64 * 1024) throw new UserError('body too large')
    chunks.push(c as Buffer)
  }
  try {
    const v = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')
    if (typeof v !== 'object' || v === null || Array.isArray(v)) throw new Error()
    return v as Record<string, unknown>
  } catch {
    throw new UserError('body must be a JSON object')
  }
}

async function tile(dir: string, count: number, tileWidth: number, out: string) {
  const cols = 6
  const rows = Math.max(1, Math.ceil(count / cols))
  await mkdir(dirname(out), { recursive: true })
  await exec('ffmpeg', [
    '-v',
    'error',
    '-y',
    '-framerate',
    '1',
    '-i',
    join(dir, '%04d.img.jpg'),
    '-vf',
    `scale=${tileWidth}:-2,tile=${cols}x${rows}:padding=4:color=red`,
    '-frames:v',
    '1',
    '-q:v',
    '3',
    out,
  ])
}

type Handler = (body: Record<string, unknown>) => Promise<Record<string, unknown>>

const routes: Record<string, Handler> = {
  still: async (body) => {
    const project = projectDir(body.project)
    const id = compId(body.composition)
    const frame = intIn(body.frame, 'frame', 0, 100_000)
    const scale = numIn(body.scale, 'scale', 0.1, 2, 1)
    const out = outPath(project, body.out, ['.png', '.jpg', '.jpeg'])
    await mkdir(dirname(out), { recursive: true })
    const t0 = Date.now()
    const { rebundled } = await queue.run(() => studio.still(project, id, frame, scale, out))
    const ms = Date.now() - t0
    log.info('still', {
      job: basename(project),
      comp: id,
      frame,
      scale,
      ms,
      rebundled: yn(rebundled),
    })
    return { ms, out, rebundled }
  },

  sheet: async (body) => {
    const project = projectDir(body.project)
    const id = compId(body.composition)
    const scale = numIn(body.scale, 'scale', 0.1, 1, 0.5)
    const tileWidth = intIn(body.tileWidth ?? 270, 'tileWidth', 90, 1080)
    const out = outPath(project, body.out, ['.jpg', '.jpeg'])
    let pick: { frames: number[] } | { everySec: number }
    if (Array.isArray(body.frames)) {
      const frames = body.frames.map((f, i) => intIn(f, `frames[${i}]`, 0, 100_000))
      if (!frames.length || frames.length > 120) throw new UserError('frames: 1-120 entries')
      pick = { frames }
    } else {
      pick = { everySec: numIn(body.everySec, 'everySec', 0.1, 30, 0.5) }
    }
    const tmp = join(project, '.bundle', `sheet-${id}-${Date.now()}`)
    const t0 = Date.now()
    try {
      const { result, rebundled } = await queue.run(() =>
        studio.sheet(project, id, pick, scale, tmp),
      )
      await tile(tmp, result.frames.length, tileWidth, out)
      const ms = Date.now() - t0
      log.info('sheet', {
        job: basename(project),
        comp: id,
        frames: result.frames.length,
        ms,
        rebundled: yn(rebundled),
      })
      return { ms, out, frames: result.frames, rebundled }
    } finally {
      await rm(tmp, { recursive: true, force: true })
    }
  },

  render: async (body) => {
    const project = projectDir(body.project)
    const id = compId(body.composition, 'Reel')
    const out = outPath(project, body.out ?? 'out/reel.mp4', ['.mp4'])
    const concurrency = intIn(body.concurrency ?? cfg.renderConcurrency, 'concurrency', 1, 16)
    const crf = intIn(body.crf ?? 18, 'crf', 1, 51)
    await mkdir(dirname(out), { recursive: true })
    const job = basename(project)
    let lastTenth = -1
    const t0 = Date.now()
    const { result, rebundled } = await runInSlot(queue, {
      timeoutMs: cfg.renderTimeoutMs,
      work: (signal) =>
        studio.render(project, id, out, concurrency, crf, signal, (p) => {
          const tenth = Math.floor(p * 10)
          if (tenth > lastTenth) {
            lastTenth = tenth
            log.info('render progress', {
              job,
              stage: 'render',
              comp: id,
              pct: tenth * 10,
              ms: Date.now() - t0,
            })
          }
        }),
      onTimeout: () =>
        log.error('render deadline hit, recycling browser', {
          job,
          stage: 'render',
          ms: Date.now() - t0,
        }),
      recycle: () => studio.stop(),
      cleanup: () => rm(out, { force: true }),
    })
    const ms = Date.now() - t0
    const bytes = (await stat(out)).size
    log.info('render', {
      job,
      stage: 'render',
      comp: id,
      frames: result.durationInFrames,
      concurrency,
      ms,
      bytes,
      rebundled: yn(rebundled),
    })
    return { ms, out, frames: result.durationInFrames, rebundled }
  },

  encode: async (body) => {
    const project = projectDir(body.project)
    const input = confine.existing(project, body.input ?? 'out/reel.mp4', ['.mp4'], 'input')
    const out = outPath(project, body.out ?? 'out/final.mp4', ['.mp4'])
    const poster = outPath(project, body.poster ?? 'out/poster.jpg', ['.jpg', '.jpeg'])
    const strip = outPath(project, body.strip ?? 'out/qa-strip.jpg', ['.jpg', '.jpeg'])
    if (new Set([input, out, poster, strip]).size !== 4) {
      throw new UserError('input, out, poster and strip must be different files')
    }
    const crf = intIn(body.crf, 'crf', 15, 35)
    const maxBytes = intIn(body.maxBytes, 'maxBytes', 1_000_000, 64 * 1024 * 1024)
    const posterAtSec = numIn(body.posterAtSec, 'posterAtSec', 0, 600, 1)
    const stripFrames = intIn(body.stripFrames ?? 12, 'stripFrames', 1, 60)
    await mkdir(dirname(out), { recursive: true })
    const job = basename(project)
    const t0 = Date.now()
    const result = await queue.run(() =>
      encodeReel(
        { exec, log, ids: { job } },
        {
          input,
          out,
          poster,
          strip,
          crf,
          maxBytes,
          posterAtSec,
          stripFrames,
          timeoutMs: cfg.encodeTimeoutMs,
        },
      ),
    )
    log.info('encode', {
      job,
      stage: 'encode',
      ms: Date.now() - t0,
      bytes: result.bytes,
      crf: result.crf,
    })
    return { ms: Date.now() - t0, ...result }
  },
}

const yn = (b: boolean) => (b ? 'yes' : 'no')

function send(res: ServerResponse, code: number, body: unknown) {
  res.writeHead(code, { 'content-type': 'application/json' })
  res.end(JSON.stringify(body))
}

const server = createServer(async (req, res) => {
  const route = (req.url ?? '/').split('?')[0]!.replace(/^\/+/, '')
  if (req.method === 'GET' && route === 'health') {
    return send(res, 200, {
      ok: true,
      roots,
      queued: queue.depth,
      active: queue.active,
      ...studio.stats(),
    })
  }
  const handler = routes[route]
  if (req.method !== 'POST' || !handler)
    return send(res, 404, { error: 'POST /still, /sheet, /render or /encode' })
  const t0 = Date.now()
  let project: unknown
  try {
    const body = await readJson(req)
    project = body.project
    send(res, 200, await handler(body))
  } catch (err) {
    const user = err instanceof UserError
    const coded = err instanceof CodedError ? err : null
    const msg = err instanceof Error ? err.message : String(err)
    log[user || coded ? 'warn' : 'error'](`${route} failed`, {
      job: typeof project === 'string' ? basename(project) : undefined,
      code: coded?.code,
      ms: Date.now() - t0,
      err: msg.slice(0, 300),
    })
    const status = coded ? coded.status : user ? 400 : 500
    send(res, status, {
      error: msg.slice(0, 4000),
      ...(coded ? { code: coded.code, ...coded.detail } : {}),
    })
  }
})

server.requestTimeout = 0
server.headersTimeout = 60_000

async function main() {
  log.info('starting', {
    host: cfg.host,
    port: cfg.port,
    slots: cfg.slots,
    bundler: cfg.bundler,
    roots: cfg.roots.join(':'),
    renderTimeoutMs: cfg.renderTimeoutMs,
  })
  await studio.start()
  server.listen(cfg.port, cfg.host, () => log.info('listening', { port: cfg.port }))
}

for (const sig of ['SIGTERM', 'SIGINT'] as const) {
  process.on(sig, async () => {
    log.info('shutting down', { sig })
    server.close()
    await studio.stop()
    process.exit(0)
  })
}

main().catch((err) => {
  log.error('fatal', { err: err instanceof Error ? err.message : String(err) })
  process.exit(1)
})
