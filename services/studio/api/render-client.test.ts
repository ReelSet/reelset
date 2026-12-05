import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { RenderStepError, createRenderClient } from './render-client'

const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

describe('render client', () => {
  it('renders the Reel composition of the job project, then encodes it from the profile', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'render-client-'))
    dirs.push(dir)
    mkdirSync(join(dir, 'out'))
    writeFileSync(join(dir, 'out', 'poster.jpg'), 'jpg')
    const fetchMock = vi.fn(async (url: string) =>
      url.endsWith('/render')
        ? json(200, { ms: 5, out: 'x', frames: 2900 })
        : json(200, {
            ms: 4,
            out: join(dir, 'out', 'final.mp4'),
            bytes: 27_000_000,
            crf: 24,
            reencoded: false,
            durationSec: 97.24,
            width: 1080,
            height: 1920,
            poster: join(dir, 'out', 'poster.jpg'),
            strip: 'x',
          }),
    )
    const client = createRenderClient({
      baseUrl: 'http://127.0.0.1:3123/',
      fetch: fetchMock as unknown as typeof fetch,
    })
    await client.render(dir)
    const out = await client.encode(dir, { crf: 24, maxBytes: 36_000_000 })
    expect(out).toEqual({
      bytes: 27_000_000,
      durationSec: 97.24,
      width: 1080,
      height: 1920,
      crf: 24,
      posterBytes: 3,
    })
    const [renderCall, encodeCall] = fetchMock.mock.calls as unknown as [string, RequestInit][]
    expect(renderCall![0]).toBe('http://127.0.0.1:3123/render')
    expect(JSON.parse(String(renderCall![1].body))).toEqual({
      project: dir,
      composition: 'Reel',
      out: 'out/reel.mp4',
      crf: 18,
    })
    expect(encodeCall![0]).toBe('http://127.0.0.1:3123/encode')
    expect(JSON.parse(String(encodeCall![1].body))).toEqual({
      project: dir,
      crf: 24,
      maxBytes: 36_000_000,
    })
  })

  it('turns a coded failure into an error with that code and no server text', async () => {
    const client = createRenderClient({
      baseUrl: 'http://127.0.0.1:3123',
      fetch: (async () =>
        json(422, {
          error: 'file is 40000000 bytes SECRET',
          code: 'too_large',
        })) as unknown as typeof fetch,
    })
    const err = await client
      .encode('/p', { crf: 24, maxBytes: 36_000_000 })
      .catch((e: unknown) => e)
    expect(err).toBeInstanceOf(RenderStepError)
    expect((err as RenderStepError).code).toBe('too_large')
    expect((err as RenderStepError).message).not.toContain('SECRET')
  })

  it('uses render_failed for an uncoded failure and unreachable when the server is down', async () => {
    const failing = createRenderClient({
      baseUrl: 'http://127.0.0.1:3123',
      fetch: (async () => json(500, { error: 'boom' })) as unknown as typeof fetch,
    })
    expect(await failing.render('/p').catch((e: unknown) => (e as RenderStepError).code)).toBe(
      'render_failed',
    )
    const down = createRenderClient({
      baseUrl: 'http://127.0.0.1:3123',
      fetch: (async () => {
        throw new Error('ECONNREFUSED')
      }) as unknown as typeof fetch,
    })
    expect(await down.render('/p').catch((e: unknown) => (e as RenderStepError).code)).toBe(
      'render_unreachable',
    )
  })

  it('rejects an encode answer with the wrong shape', async () => {
    const client = createRenderClient({
      baseUrl: 'http://127.0.0.1:3123',
      fetch: (async () => json(200, { bytes: 'many' })) as unknown as typeof fetch,
    })
    expect(
      await client
        .encode('/p', { crf: 24, maxBytes: 36_000_000 })
        .catch((e: unknown) => (e as RenderStepError).code),
    ).toBe('encode_invalid')
  })
})
