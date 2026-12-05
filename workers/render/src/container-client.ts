import { z } from 'zod'
import type { DirectorPayload, ItemImage, Logger, Source } from '@reelset/core'
import { directorMetaSchema, errorFields } from '@reelset/core'
import {
  BOX_BUSY_STATUS,
  CLOUDFLARE_ORIGIN_TIMEOUT_STATUS,
  CONTAINER_BASE_URL,
  DOWNLOAD_TIMEOUT_MS,
  RENDER_TIMEOUT_MS,
  TEMPLATE_VERSION,
} from './constants'
import { RenderJobError, isBusyCode, parseErrorCode } from './errors'
import type { ItemFacts } from './facts'
import type { BrollPick } from './pexels'
import type { ItemDemo } from './demo'

export type ContainerFetcher = { fetch(request: Request): Promise<Response> }

export type RenderInput = {
  jobId: string
  script: unknown
  title: string
  sourceLabel: string
  imageUrls: string[]
  voice: string
  source: Source | null
  canonicalUrl: string
  sourceImageUrls: string[]
  images: ItemImage[]
  facts?: ItemFacts
  sources?: string[]
  broll?: BrollPick[]
  demo?: ItemDemo
  director?: DirectorPayload
  ttsEngine?: 'kokoro' | 'edge'
  narration?: { audioBase64: string; words: { text: string; start: number; end: number }[] }
}

const metadataSchema = z.object({
  jobId: z.string(),
  bytes: z.number().int().positive(),
  posterBytes: z.number().int().positive(),
  durationMs: z.number().int().positive(),
  ttsDurationMs: z.number().int().nonnegative(),
  ttsChars: z.number().int().nonnegative(),
  ttsProvider: z.string().optional(),
  box: z.string().optional(),
  renderMs: z.number().int().nonnegative(),
  cover: z.boolean().default(false),
  templateVersion: z.string().optional(),
  director: directorMetaSchema.optional().catch(undefined),
  credits: z
    .array(
      z.object({
        kind: z.enum(['stock', 'demo']),
        provider: z.string().optional(),
        creator: z.string().nullish(),
        creatorUrl: z.string().nullish(),
        repo: z.string().optional(),
        url: z.string().nullish(),
      }),
    )
    .default([]),
})
export type RenderMetadata = z.infer<typeof metadataSchema>

export type DownloadedAsset = {
  body: ReadableStream<Uint8Array>
  contentLength: number | null
}

export type ContainerClient = {
  render(input: RenderInput): Promise<RenderMetadata>
  /** The body is a stream: the caller pipes it on, nothing here holds the file. */
  download(jobId: string, asset: 'video' | 'poster' | 'thumb'): Promise<DownloadedAsset>
  remove(jobId: string): Promise<void>
}

async function send(
  fetcher: ContainerFetcher,
  path: string,
  init: RequestInit,
  timeoutMs: number,
  log: Logger,
): Promise<Response> {
  const method = init.method ?? 'GET'
  try {
    const res = await fetcher.fetch(
      new Request(`${CONTAINER_BASE_URL}${path}`, {
        ...init,
        signal: AbortSignal.timeout(timeoutMs),
      }),
    )
    log.info({ method, path, status: res.status }, 'container call')
    return res
  } catch (err) {
    log.error({ method, path, ...errorFields(err) }, 'container call failed')
    throw new RenderJobError('container_unreachable', `container ${method} ${path} failed`)
  }
}

const BUSY_STATUSES: ReadonlySet<number> = new Set([
  BOX_BUSY_STATUS,
  409,
  CLOUDFLARE_ORIGIN_TIMEOUT_STATUS,
])

async function failureFrom(res: Response, what: string): Promise<RenderJobError> {
  const body: unknown = await res.json().catch(() => null)
  const code =
    typeof body === 'object' && body !== null && 'error' in body ? parseErrorCode(body.error) : null
  const busy = isBusyCode(code) || (code === null && BUSY_STATUSES.has(res.status))
  return new RenderJobError(
    busy ? (code === 'in_progress' ? 'in_progress' : 'busy') : (code ?? 'container_unreachable'),
    `${what} returned ${res.status}`,
  )
}

export function parseContentLength(headers: Headers): number | null {
  const raw = headers.get('content-length')
  if (raw === null || !/^\d+$/.test(raw)) return null
  return Number(raw)
}

export function createContainerClient(fetcher: ContainerFetcher, log: Logger): ContainerClient {
  return {
    async render(input) {
      const res = await send(
        fetcher,
        '/render',
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ ...input, source: input.source ?? undefined }),
        },
        RENDER_TIMEOUT_MS,
        log,
      )
      if (!res.ok) throw await failureFrom(res, 'render')
      const parsed = metadataSchema.safeParse(await res.json().catch(() => null))
      if (!parsed.success) {
        throw new RenderJobError('bad_container_response', 'render metadata did not validate')
      }
      if (parsed.data.templateVersion !== TEMPLATE_VERSION) {
        log.warn(
          { reported: parsed.data.templateVersion ?? null, expected: TEMPLATE_VERSION },
          'container rendered with a different template version, discarding',
        )
        await this.remove(input.jobId)
        throw new RenderJobError(
          'stale_container_template',
          `container template ${parsed.data.templateVersion ?? 'unknown'} != ${TEMPLATE_VERSION}`,
        )
      }
      return parsed.data
    },

    async download(jobId, asset) {
      const res = await send(fetcher, `/render/${jobId}/${asset}`, {}, DOWNLOAD_TIMEOUT_MS, log)
      if (!res.ok) throw await failureFrom(res, `download ${asset}`)
      if (!res.body) {
        throw new RenderJobError('bad_container_response', `download ${asset} had no body`)
      }
      return { body: res.body, contentLength: parseContentLength(res.headers) }
    },

    async remove(jobId) {
      try {
        await send(fetcher, `/render/${jobId}`, { method: 'DELETE' }, 15_000, log)
      } catch (err) {
        log.warn({ jobId, ...errorFields(err) }, 'container job cleanup failed (it will be reaped)')
      }
    },
  }
}
