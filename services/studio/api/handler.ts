import { createReadStream } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Logger } from 'pino'
import { BOX_ERRORS, healthSchema, jobStateSchema } from '../contract/job'
import { bearerOk } from './auth'
import type { JobManager } from './jobs'
import type { SystemSample } from './memory'
import { SAFE_ID, parseJobPayload } from './payload'

export const MAX_BODY_BYTES = 16 * 1024 * 1024

export type HandlerDeps = {
  token: string
  manager: JobManager
  logger: Logger
  sample: () => Promise<SystemSample>
  version: string
}

class TooLarge extends Error {}
class BadJson extends Error {}

function send(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json',
    'content-length': Buffer.byteLength(text),
  })
  res.end(text)
}

/** Reads the body up to the limit. Past it the rest is drained unread, so the client gets its 413. */
async function readJson(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = []
  let size = 0
  let over = false
  for await (const chunk of req) {
    size += (chunk as Buffer).length
    if (size > MAX_BODY_BYTES) over = true
    if (!over) chunks.push(chunk as Buffer)
  }
  if (over) throw new TooLarge()
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    throw new BadJson()
  }
}

const MEDIA = {
  video: { type: 'video/mp4' },
  poster: { type: 'image/jpeg' },
  trace: { type: 'application/json' },
} as const

/** The box API: one request handler, no framework. Everything but /health needs the bearer token. */
export function createHandler(deps: HandlerDeps) {
  const { manager } = deps

  async function route(req: IncomingMessage, res: ServerResponse): Promise<number> {
    const url = new URL(req.url ?? '/', 'http://box')
    const parts = url.pathname.split('/').filter(Boolean)
    const method = req.method ?? 'GET'

    if (method === 'GET' && url.pathname === '/health') {
      send(
        res,
        200,
        healthSchema.parse({
          ok: true,
          ...(await deps.sample()),
          running: manager.running(),
          version: deps.version,
        }),
      )
      return 200
    }

    if (!bearerOk(req.headers.authorization, deps.token)) {
      res.setHeader('www-authenticate', 'Bearer')
      send(res, BOX_ERRORS.unauthorized.status, BOX_ERRORS.unauthorized.body)
      return 401
    }

    if (parts[0] !== 'render' || parts.length > 3) {
      send(res, 404, { error: 'not_found' })
      return 404
    }

    if (parts.length === 1) {
      if (method !== 'POST') {
        send(res, 405, { error: 'method_not_allowed' })
        return 405
      }
      let raw: unknown
      try {
        raw = await readJson(req)
      } catch (err) {
        const status = err instanceof TooLarge ? 413 : 400
        send(res, status, { error: err instanceof TooLarge ? 'too_large' : 'bad_json' })
        return status
      }
      const parsed = parseJobPayload(raw)
      if (!parsed.ok) {
        deps.logger.warn({ issues: parsed.issues.slice(0, 20) }, 'job payload rejected')
        send(res, 400, { error: 'invalid_job', issues: parsed.issues.slice(0, 50) })
        return 400
      }
      const out = await manager.submit(parsed.job)
      send(res, out.status, out.status === 202 ? jobStateSchema.parse(out.body) : out.body)
      return out.status
    }

    const jobId = decodeURIComponent(parts[1] ?? '')
    const known = SAFE_ID.test(jobId)

    if (parts.length === 2) {
      if (method === 'GET') {
        send(res, 200, jobStateSchema.parse(known ? manager.state(jobId) : { state: 'absent' }))
        return 200
      }
      if (method === 'DELETE') {
        if (known) await manager.remove(jobId)
        send(res, 200, { state: 'absent' })
        return 200
      }
      send(res, 405, { error: 'method_not_allowed' })
      return 405
    }

    const kind = parts[2]
    if (kind !== 'video' && kind !== 'poster' && kind !== 'trace') {
      send(res, 404, { error: 'not_found' })
      return 404
    }
    if (method !== 'GET') {
      send(res, 405, { error: 'method_not_allowed' })
      return 405
    }
    const file = known ? manager.file(jobId, kind) : null
    if (!file) {
      send(res, 404, { error: 'not_found' })
      return 404
    }
    res.writeHead(200, { 'content-type': MEDIA[kind].type, 'content-length': file.bytes })
    const stream = createReadStream(file.path)
    stream.on('error', () => res.destroy())
    res.on('close', () => stream.destroy())
    stream.pipe(res)
    return 200
  }

  return (req: IncomingMessage, res: ServerResponse): void => {
    const started = Date.now()
    const path = (req.url ?? '/').split('?')[0]
    route(req, res)
      .then((status) => {
        if (path !== '/health') {
          deps.logger.info(
            { method: req.method, path, status, ms: Date.now() - started },
            'request',
          )
        }
      })
      .catch((err: unknown) => {
        deps.logger.error(
          { method: req.method, path, errName: err instanceof Error ? err.name : 'Error' },
          'request failed',
        )
        if (!res.headersSent) send(res, 500, { error: 'internal' })
        else res.destroy()
      })
  }
}
