import { afterEach, describe, expect, it, vi } from 'vitest'
import { MAX_VIDEO_BYTES } from './constants'
import { RenderJobError } from './errors'
import { putStreamed } from './stream'
import { FakeMedia } from './testing'

const MB = 1024 * 1024

function chunked(totalBytes: number, chunkBytes = MB, counter?: { pulled: number }) {
  let sent = 0
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (sent >= totalBytes) return controller.close()
      const n = Math.min(chunkBytes, totalBytes - sent)
      sent += n
      if (counter) counter.pulled += 1
      controller.enqueue(new Uint8Array(n))
    },
  })
}

const opts = (over: Partial<Parameters<typeof putStreamed>[3]> = {}) => ({
  expectedBytes: (60 * MB) as number | null,
  maxBytes: MAX_VIDEO_BYTES,
  contentType: 'video/mp4',
  customMetadata: { itemId: 'i', renderKey: 'k' },
  ...over,
})

afterEach(() => vi.unstubAllGlobals())

describe('size cap', () => {
  it('is 64 MB for every version', () => {
    expect(MAX_VIDEO_BYTES).toBe(64 * 1024 * 1024)
  })
})

describe('putStreamed', () => {
  it('streams a 60 MB body to R2 in small chunks, never as one buffer', async () => {
    const media = new FakeMedia()
    const counter = { pulled: 0 }
    const bytes = await putStreamed(
      media as unknown as Pick<R2Bucket, 'put'>,
      'reels/i/k.mp4',
      chunked(60 * MB, MB, counter),
      opts(),
    )
    expect(bytes).toBe(60 * MB)
    expect(media.puts).toHaveLength(1)
    expect(media.puts[0]).toMatchObject({
      key: 'reels/i/k.mp4',
      bytes: 60 * MB,
      streamed: true,
      contentType: 'video/mp4',
    })
    expect(media.puts[0]!.maxChunk).toBeLessThanOrEqual(MB)
    expect(counter.pulled).toBe(60)
  })

  it('stops a stream that outgrows the 64 MB cap, even when the box claimed that much', async () => {
    const media = new FakeMedia()
    await expect(
      putStreamed(
        media as unknown as Pick<R2Bucket, 'put'>,
        'k',
        chunked(70 * MB),
        opts({ expectedBytes: 70 * MB }),
      ),
    ).rejects.toMatchObject({ code: 'too_large' })
    expect(media.puts).toEqual([])
  })

  it('stops a stream that outgrows the cap when the box sent no size', async () => {
    const media = new FakeMedia()
    await expect(
      putStreamed(
        media as unknown as Pick<R2Bucket, 'put'>,
        'k',
        chunked(65 * MB),
        opts({ expectedBytes: null }),
      ),
    ).rejects.toMatchObject({ code: 'too_large' })
    expect(media.puts).toEqual([])
  })

  it.each([
    ['shorter', 999],
    ['longer', 1001],
  ])('rejects a body %s than the size the box reported', async (_label, actual) => {
    const media = new FakeMedia()
    await expect(
      putStreamed(
        media as unknown as Pick<R2Bucket, 'put'>,
        'k',
        chunked(actual),
        opts({ expectedBytes: 1000 }),
      ),
    ).rejects.toMatchObject({ code: 'bad_container_response' })
    expect(media.puts).toEqual([])
  })

  it('turns an R2 failure into upload_failed', async () => {
    const media = new FakeMedia()
    media.failPuts = true
    await expect(
      putStreamed(
        media as unknown as Pick<R2Bucket, 'put'>,
        'k',
        chunked(1000),
        opts({ expectedBytes: 1000 }),
      ),
    ).rejects.toSatisfy((e) => e instanceof RenderJobError && e.code === 'upload_failed')
  })

  it('buffers a small body of unknown size within its cap', async () => {
    const media = new FakeMedia()
    const n = await putStreamed(
      media as unknown as Pick<R2Bucket, 'put'>,
      'k.jpg',
      chunked(5000),
      opts({ expectedBytes: null, maxBytes: 8 * MB, contentType: 'image/jpeg' }),
    )
    expect(n).toBe(5000)
    expect(media.puts[0]).toMatchObject({ streamed: false, bytes: 5000 })
  })

  it('hands R2 a fixed-length stream when the runtime has one', async () => {
    const lengths: number[] = []
    class FixedLengthStreamStub extends TransformStream<Uint8Array, Uint8Array> {
      constructor(length: number) {
        super()
        lengths.push(length)
      }
    }
    vi.stubGlobal('FixedLengthStream', FixedLengthStreamStub)
    const media = new FakeMedia()
    await putStreamed(
      media as unknown as Pick<R2Bucket, 'put'>,
      'k',
      chunked(1000),
      opts({ expectedBytes: 1000 }),
    )
    expect(lengths).toEqual([1000])
    expect(media.puts[0]).toMatchObject({ bytes: 1000, streamed: true })
  })
})
