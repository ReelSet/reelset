import { stat } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import type { EncodeOutput } from '../craft/engine/run'

const CODE = /^[a-z][a-z_]{0,29}$/
const RENDER_TIMEOUT_MS = 17 * 60_000
const ENCODE_TIMEOUT_MS = 12 * 60_000
const INTERMEDIATE_CRF = 18

/** A step of the render server failed. `code` is a short id; the server's own text is dropped. */
export class RenderStepError extends Error {
  constructor(readonly code: string) {
    super(`the render server failed: ${code}`)
    this.name = 'RenderStepError'
  }
}

const encodeAnswer = z.object({
  bytes: z.number().int().positive(),
  crf: z.number().int(),
  durationSec: z.number().positive(),
  width: z.number().int().positive(),
  height: z.number().int().positive(),
})

export type RenderClientOptions = {
  /** The craft render server on this box, for example http://127.0.0.1:3123. */
  baseUrl: string
  fetch?: typeof fetch
}

export function createRenderClient(opts: RenderClientOptions) {
  const call = opts.fetch ?? fetch
  const base = opts.baseUrl.replace(/\/+$/, '')

  async function post(route: string, body: unknown, timeoutMs: number, fallback: string) {
    let res: Response
    try {
      res = await call(`${base}/${route}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      })
    } catch {
      throw new RenderStepError(`${route}_unreachable`)
    }
    const answer = (await res.json().catch(() => ({}))) as Record<string, unknown>
    if (!res.ok) {
      const code =
        typeof answer.code === 'string' && CODE.test(answer.code) ? answer.code : fallback
      throw new RenderStepError(code)
    }
    return answer
  }

  return {
    /** The lossless-ish intermediate of the whole reel. */
    async render(project: string): Promise<void> {
      await post(
        'render',
        { project, composition: 'Reel', out: 'out/reel.mp4', crf: INTERMEDIATE_CRF },
        RENDER_TIMEOUT_MS,
        'render_failed',
      )
    },

    /** The delivery file, poster and QA strip, from the profile's encode block. */
    async encode(
      project: string,
      encode: { crf: number; maxBytes: number },
    ): Promise<EncodeOutput> {
      const answer = await post(
        'encode',
        { project, crf: encode.crf, maxBytes: encode.maxBytes },
        ENCODE_TIMEOUT_MS,
        'encode_failed',
      )
      const parsed = encodeAnswer.safeParse(answer)
      if (!parsed.success) throw new RenderStepError('encode_invalid')
      const poster = await stat(join(project, 'out', 'poster.jpg')).catch(() => null)
      if (!poster) throw new RenderStepError('encode_invalid')
      return {
        bytes: parsed.data.bytes,
        durationSec: parsed.data.durationSec,
        width: parsed.data.width,
        height: parsed.data.height,
        crf: parsed.data.crf,
        posterBytes: poster.size,
      }
    },
  }
}

export type RenderClient = ReturnType<typeof createRenderClient>
