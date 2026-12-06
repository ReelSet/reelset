import { errorFields, type Logger } from '@reelset/core'
import { DOWNLOAD_TIMEOUT_MS, STUDIO_CALL_TIMEOUT_MS } from './constants'
import { RenderJobError, parseErrorCode } from './errors'
import { parseContentLength, type DownloadedAsset } from './container-client'
import { studioStateSchema, type StudioJob, type StudioState } from './craft'

export type StudioEnv = { STUDIO_BOX_URL?: string; STUDIO_BOX_TOKEN?: string }
export type StudioFetch = (url: string, init: RequestInit) => Promise<Response>

export type StudioClient = {
  /** Resolves when the box has the job (202, or 409 for a repeat of the running one); busy throws. */
  submit(job: StudioJob): Promise<{ state: 'running' }>
  state(jobId: string): Promise<StudioState>
  download(jobId: string, asset: 'video' | 'poster'): Promise<DownloadedAsset>
  /** The run trace the box kept next to the video, or null when it kept none (an older box). */
  trace(jobId: string): Promise<DownloadedAsset | null>
  remove(jobId: string): Promise<void>
}

export function studioConfigured(env: StudioEnv): boolean {
  return Boolean(env.STUDIO_BOX_URL?.trim() && env.STUDIO_BOX_TOKEN?.trim())
}

function errorCodeIs(body: unknown, code: string): boolean {
  return typeof body === 'object' && body !== null && 'error' in body && body.error === code
}

/** Field paths and rule names from the box's 400; it never echoes values. */
function issuesOf(body: unknown): string {
  const issues =
    typeof body === 'object' && body !== null && 'issues' in body && Array.isArray(body.issues)
      ? body.issues.filter((i): i is string => typeof i === 'string')
      : []
  return issues
    .slice(0, 5)
    .map((i) => i.slice(0, 120))
    .join('; ')
}

function errorCodeOf(body: unknown) {
  return typeof body === 'object' && body !== null && 'error' in body
    ? parseErrorCode(body.error)
    : null
}

/**
 * Bearer-authenticated client of the studio box service. The token only ever goes into the
 * Authorization header: it is never logged, and no URL, header or body is echoed in errors.
 */
export function createStudioClient(
  env: StudioEnv,
  log: Logger,
  fetchImpl: StudioFetch = (url, init) => fetch(url, init),
): StudioClient {
  const base = (env.STUDIO_BOX_URL ?? '').trim().replace(/\/+$/, '')
  const token = env.STUDIO_BOX_TOKEN ?? ''

  async function call(
    path: string,
    init: RequestInit,
    timeoutMs: number,
    jobId?: string,
  ): Promise<Response> {
    const method = init.method ?? 'GET'
    const headers = new Headers(init.headers)
    headers.set('authorization', `Bearer ${token}`)
    try {
      const res = await fetchImpl(`${base}${path}`, {
        ...init,
        headers,
        signal: AbortSignal.timeout(timeoutMs),
      })
      log.info(
        { method, path: path.replace(jobId ?? '\0', ':jobId'), status: res.status },
        'studio call',
      )
      return res
    } catch (err) {
      log.warn({ method, ...errorFields(err) }, 'studio call failed')
      throw new RenderJobError('container_unreachable', `studio ${method} failed`)
    }
  }

  async function failure(res: Response, what: string): Promise<RenderJobError> {
    const body: unknown = await res.json().catch(() => null)
    const code = errorCodeOf(body)
    if (res.status === 429 || code === 'busy') return new RenderJobError('busy', `${what}: busy`)
    if (res.status === 409 || code === 'in_progress') {
      return new RenderJobError('in_progress', `${what}: in progress`)
    }
    if (res.status === 401 || res.status === 403) {
      return new RenderJobError('bad_container_response', `${what}: studio rejected the token`)
    }
    if (res.status >= 500)
      return new RenderJobError('container_unreachable', `${what}: ${res.status}`)
    if (res.status === 400 && errorCodeIs(body, 'invalid_job')) {
      return new RenderJobError(
        'bad_container_response',
        `${what}: invalid_job (${issuesOf(body)})`,
      )
    }
    return new RenderJobError('bad_container_response', `${what}: ${res.status}`)
  }

  return {
    async submit(job) {
      const res = await call(
        '/render',
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(job),
        },
        STUDIO_CALL_TIMEOUT_MS,
        job.jobId,
      )
      if (res.status === 202 || res.status === 200) return { state: 'running' }
      const err = await failure(res, 'submit')
      if (err.code === 'in_progress') return { state: 'running' }
      throw err
    },

    async state(jobId) {
      const res = await call(
        `/render/${encodeURIComponent(jobId)}`,
        {},
        STUDIO_CALL_TIMEOUT_MS,
        encodeURIComponent(jobId),
      )
      if (!res.ok) throw await failure(res, 'state')
      const parsed = studioStateSchema.safeParse(await res.json().catch(() => null))
      if (!parsed.success) {
        throw new RenderJobError('bad_container_response', 'studio state did not validate')
      }
      return parsed.data
    },

    async download(jobId, asset) {
      const id = encodeURIComponent(jobId)
      const res = await call(`/render/${id}/${asset}`, {}, DOWNLOAD_TIMEOUT_MS, id)
      if (!res.ok) throw await failure(res, `download ${asset}`)
      if (!res.body) {
        throw new RenderJobError('bad_container_response', `download ${asset} had no body`)
      }
      return { body: res.body, contentLength: parseContentLength(res.headers) }
    },

    async trace(jobId) {
      const id = encodeURIComponent(jobId)
      const res = await call(`/render/${id}/trace`, {}, DOWNLOAD_TIMEOUT_MS, id)
      if (res.status === 404) return null
      if (!res.ok) throw await failure(res, 'download trace')
      if (!res.body) {
        throw new RenderJobError('bad_container_response', 'download trace had no body')
      }
      return { body: res.body, contentLength: parseContentLength(res.headers) }
    },

    async remove(jobId) {
      const id = encodeURIComponent(jobId)
      try {
        const res = await call(`/render/${id}`, { method: 'DELETE' }, STUDIO_CALL_TIMEOUT_MS, id)
        if (!res.ok && res.status !== 404) {
          log.warn({ status: res.status }, 'studio job cleanup refused (the box reaps it)')
        }
      } catch (err) {
        log.warn(errorFields(err), 'studio job cleanup failed (the box reaps it)')
      }
    },
  }
}
