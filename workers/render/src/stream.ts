import { errorFields, type Logger } from '@reelset/core'
import { MEDIA_CACHE_CONTROL } from './constants'
import { RenderJobError } from './errors'

export type PutStreamedOptions = {
  /** Size the box reported; null when it did not say, which buffers (small assets only). */
  expectedBytes: number | null
  maxBytes: number
  contentType: string
  customMetadata: Record<string, string>
}

/**
 * Pipes a box download into R2 without holding it whole. The size is checked against the
 * box's own report and against the cap while the bytes pass, so a lying or runaway box
 * cannot fill the Worker's memory or R2.
 */
export async function putStreamed(
  media: Pick<R2Bucket, 'put'>,
  key: string,
  source: ReadableStream<Uint8Array>,
  opts: PutStreamedOptions,
  log?: Logger,
): Promise<number> {
  const { expectedBytes, maxBytes } = opts
  let seen = 0
  let streamError: RenderJobError | null = null
  const fail = (code: 'too_large' | 'bad_container_response', message: string) => {
    streamError = new RenderJobError(code, message)
    return streamError
  }
  const counter = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      seen += chunk.byteLength
      if (seen > maxBytes) throw fail('too_large', `download over ${maxBytes} bytes`)
      if (expectedBytes !== null && seen > expectedBytes) {
        throw fail('bad_container_response', 'download is larger than the reported size')
      }
      controller.enqueue(chunk)
    },
    flush() {
      if (expectedBytes !== null && seen !== expectedBytes) {
        throw fail('bad_container_response', 'download size does not match the reported size')
      }
    },
  })
  const counted = source.pipeThrough(counter)
  const putOptions = {
    httpMetadata: { contentType: opts.contentType, cacheControl: MEDIA_CACHE_CONTROL },
    customMetadata: opts.customMetadata,
  }

  try {
    if (expectedBytes === null) {
      const buffer = await new Response(counted).arrayBuffer()
      await media.put(key, buffer, putOptions)
      return buffer.byteLength
    }
    const Fixed = (globalThis as { FixedLengthStream?: new (n: number) => FixedStream })
      .FixedLengthStream
    if (Fixed) {
      const fixed = new Fixed(expectedBytes)
      const piping = counted.pipeTo(fixed.writable)
      const [put, pipe] = await Promise.allSettled([
        media.put(key, fixed.readable, putOptions),
        piping,
      ])
      if (put.status === 'rejected') throw put.reason
      if (pipe.status === 'rejected') throw pipe.reason
    } else {
      await media.put(key, counted, putOptions)
    }
    return seen
  } catch (err) {
    if (streamError) throw streamError
    log?.error({ key, ...errorFields(err) }, 'r2 upload failed')
    throw new RenderJobError('upload_failed', 'r2 put failed')
  }
}

type FixedStream = { readable: ReadableStream<Uint8Array>; writable: WritableStream<Uint8Array> }
