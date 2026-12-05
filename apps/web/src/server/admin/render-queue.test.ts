import { describe, expect, it, vi } from 'vitest'
import { renderQueueFromEnv } from './render-queue'

const ENV = {
  CLOUDFLARE_ACCOUNT_ID: 'acct1',
  CLOUDFLARE_QUEUES_API_TOKEN: 'tok-secret',
  RENDER_JOBS_QUEUE_ID: 'q1',
}
const message = { itemId: 'i1', pipeline: 'studio-craft', priority: true } as const

describe('renderQueueFromEnv', () => {
  it('is null until all three variables are set', () => {
    expect(renderQueueFromEnv({})).toBeNull()
    expect(renderQueueFromEnv({ ...ENV, RENDER_JOBS_QUEUE_ID: ' ' })).toBeNull()
    expect(renderQueueFromEnv({ ...ENV, CLOUDFLARE_QUEUES_API_TOKEN: undefined })).toBeNull()
  })

  it('posts one json message to the queue messages endpoint with the bearer token', async () => {
    const fetchImpl = vi.fn(async () => Response.json({ success: true }))
    const send = renderQueueFromEnv(ENV, fetchImpl as unknown as typeof fetch)!
    await send(message)
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toBe('https://api.cloudflare.com/client/v4/accounts/acct1/queues/q1/messages')
    expect(init.method).toBe('POST')
    expect((init.headers as Record<string, string>).authorization).toBe('Bearer tok-secret')
    expect(JSON.parse(init.body as string)).toEqual({ body: message, content_type: 'json' })
  })

  it('throws without echoing the token or response body when the API refuses', async () => {
    const fetchImpl = vi.fn(async () => new Response('tok-secret nope', { status: 403 }))
    const send = renderQueueFromEnv(ENV, fetchImpl as unknown as typeof fetch)!
    const err = await send(message).catch((e: Error) => e)
    expect(err).toBeInstanceOf(Error)
    expect((err as Error).message).toContain('403')
    expect((err as Error).message).not.toContain('tok-secret')
  })

  it('treats success:false as a failure even on a 200', async () => {
    const fetchImpl = vi.fn(async () => Response.json({ success: false }))
    const send = renderQueueFromEnv(ENV, fetchImpl as unknown as typeof fetch)!
    await expect(send(message)).rejects.toThrow()
  })
})
