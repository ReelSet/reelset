import { describe, expect, it } from 'vitest'
import { createStudioClient, studioConfigured, type StudioFetch } from './studio-client'
import type { StudioJob } from './craft'
import { recordingLog } from './testing'

const TOKEN = 'tok-secret-123'
const env = { STUDIO_BOX_URL: 'https://studio.example.test/', STUDIO_BOX_TOKEN: TOKEN }

function harness(handler: (url: string, init: RequestInit) => Response | Promise<Response>) {
  const calls: { url: string; method: string; headers: Headers; body?: string }[] = []
  const fetchImpl: StudioFetch = async (url, init) => {
    calls.push({
      url,
      method: init.method ?? 'GET',
      headers: new Headers(init.headers),
      body: typeof init.body === 'string' ? init.body : undefined,
    })
    return handler(url, init)
  }
  const rec = recordingLog()
  return { calls, client: createStudioClient(env, rec.log, fetchImpl), ...rec }
}

const job = { jobId: 'rabc', itemId: 'i' } as unknown as StudioJob

describe('studioConfigured', () => {
  it('needs both the url and the token', () => {
    expect(studioConfigured(env)).toBe(true)
    expect(studioConfigured({ STUDIO_BOX_URL: 'https://x' })).toBe(false)
    expect(studioConfigured({ STUDIO_BOX_TOKEN: 't' })).toBe(false)
    expect(studioConfigured({ STUDIO_BOX_URL: ' ', STUDIO_BOX_TOKEN: 't' })).toBe(false)
  })
})

describe('createStudioClient', () => {
  it('submits the job with the bearer token and reads a 202 as running', async () => {
    const { client, calls } = harness(() => Response.json({ state: 'running' }, { status: 202 }))
    await expect(client.submit(job)).resolves.toEqual({ state: 'running' })
    expect(calls[0]).toMatchObject({ url: 'https://studio.example.test/render', method: 'POST' })
    expect(calls[0]!.headers.get('authorization')).toBe(`Bearer ${TOKEN}`)
    expect(JSON.parse(calls[0]!.body!)).toEqual(job)
  })

  it('reads a repeat of the running job (409) as running too', async () => {
    const { client } = harness(() => Response.json({ error: 'in_progress' }, { status: 409 }))
    await expect(client.submit(job)).resolves.toEqual({ state: 'running' })
  })

  it('maps 429 to busy, 5xx and network errors to unreachable, 401 to a bad response', async () => {
    const busy = harness(() => Response.json({ error: 'busy' }, { status: 429 }))
    await expect(busy.client.submit(job)).rejects.toMatchObject({ code: 'busy' })
    const down = harness(() => new Response('bad gateway', { status: 502 }))
    await expect(down.client.submit(job)).rejects.toMatchObject({ code: 'container_unreachable' })
    const gone = harness(() => {
      throw new TypeError('fetch failed')
    })
    await expect(gone.client.state('rabc')).rejects.toMatchObject({ code: 'container_unreachable' })
    const denied = harness(() => Response.json({ error: 'unauthorized' }, { status: 401 }))
    await expect(denied.client.state('rabc')).rejects.toMatchObject({
      code: 'bad_container_response',
    })
  })

  it('turns a 400 invalid_job into a bad response that names the rules, never values', async () => {
    const { client } = harness(() =>
      Response.json(
        {
          error: 'invalid_job',
          issues: ['scriptPrompts: studio.plan.task is missing', 'title: invalid_type'],
        },
        { status: 400 },
      ),
    )
    const error = await client.submit(job).catch((err: Error) => err)
    expect(error).toMatchObject({ code: 'bad_container_response' })
    expect((error as Error).message).toBe(
      'submit: invalid_job (scriptPrompts: studio.plan.task is missing; title: invalid_type)',
    )
  })

  it('uses DELETE on /render/<id> and the open paths for video and poster', async () => {
    const { client, calls } = harness(() => new Response(new Uint8Array(3), { status: 200 }))
    await client.download('rabc', 'video')
    await client.download('rabc', 'poster')
    await client.remove('rabc')
    expect(calls.map((c) => `${c.method} ${new URL(c.url).pathname}`)).toEqual([
      'GET /render/rabc/video',
      'GET /render/rabc/poster',
      'DELETE /render/rabc',
    ])
    for (const call of calls) expect(call.headers.get('authorization')).toBe(`Bearer ${TOKEN}`)
  })

  it('parses the job state and rejects a body that is not one', async () => {
    const ok = harness(() => Response.json({ state: 'gated', reasons: ['claims-match-facts'] }))
    await expect(ok.client.state('rabc')).resolves.toEqual({
      state: 'gated',
      reasons: ['claims-match-facts'],
    })
    expect(ok.calls[0]!.url).toBe('https://studio.example.test/render/rabc')
    const bad = harness(() => Response.json({ state: 'exploded' }))
    await expect(bad.client.state('rabc')).rejects.toMatchObject({
      code: 'bad_container_response',
    })
  })

  it('fetches the trace of a job, and reads a 404 as no trace', async () => {
    const found = harness(() => new Response('{"v":1}', { headers: { 'content-length': '7' } }))
    const asset = await found.client.trace('rabc')
    expect(found.calls[0]).toMatchObject({
      url: 'https://studio.example.test/render/rabc/trace',
      method: 'GET',
    })
    expect(found.calls[0]!.headers.get('authorization')).toBe(`Bearer ${TOKEN}`)
    expect(asset?.contentLength).toBe(7)
    expect(await new Response(asset!.body).text()).toBe('{"v":1}')

    const missing = harness(() => Response.json({ error: 'not_found' }, { status: 404 }))
    await expect(missing.client.trace('rabc')).resolves.toBeNull()

    const down = harness(() => new Response('x', { status: 502 }))
    await expect(down.client.trace('rabc')).rejects.toMatchObject({ code: 'container_unreachable' })
  })

  it('hands back the download as a stream with its length', async () => {
    const { client, calls } = harness(
      () => new Response(new Uint8Array(1234), { headers: { 'content-length': '1234' } }),
    )
    const asset = await client.download('rabc', 'video')
    expect(asset.contentLength).toBe(1234)
    expect(asset.body).toBeInstanceOf(ReadableStream)
    expect(calls[0]!.url).toBe('https://studio.example.test/render/rabc/video')
  })

  it('removes a job and never throws', async () => {
    const ok = harness(() => Response.json({ deleted: true }))
    await expect(ok.client.remove('rabc')).resolves.toBeUndefined()
    expect(ok.calls[0]).toMatchObject({ method: 'DELETE' })
    const down = harness(() => {
      throw new Error('boom')
    })
    await expect(down.client.remove('rabc')).resolves.toBeUndefined()
  })

  it('never logs the token', async () => {
    const h = harness(() => Response.json({ error: 'unauthorized' }, { status: 401 }))
    await h.client.state('rabc').catch(() => {})
    await h.client.remove('rabc')
    expect(h.lines.length).toBeGreaterThan(0)
    expect(h.lines.join('\n')).not.toContain(TOKEN)
  })
})
