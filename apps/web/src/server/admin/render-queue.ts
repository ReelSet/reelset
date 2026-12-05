import type { ReelPipelineId } from '@reelset/core'

export type RenderJobMessage = { itemId: string; pipeline: ReelPipelineId; priority: true }
export type RenderQueue = (message: RenderJobMessage) => Promise<void>

const API = 'https://api.cloudflare.com/client/v4'
const TIMEOUT_MS = 8000

/**
 * The web app has no queue binding, so admin pushes to `render-jobs` through the Cloudflare
 * Queues HTTP API. Null when the three variables are not all set.
 */
export function renderQueueFromEnv(
  env: Record<string, string | undefined> = process.env,
  fetchImpl: typeof fetch = fetch,
): RenderQueue | null {
  const account = env.CLOUDFLARE_ACCOUNT_ID?.trim()
  const token = env.CLOUDFLARE_QUEUES_API_TOKEN?.trim()
  const queue = env.RENDER_JOBS_QUEUE_ID?.trim()
  if (!account || !token || !queue) return null
  return async (message) => {
    const res = await fetchImpl(`${API}/accounts/${account}/queues/${queue}/messages`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ body: message, content_type: 'json' }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
      cache: 'no-store',
    })
    const body = (await res.json().catch(() => null)) as { success?: boolean } | null
    if (!res.ok || body?.success === false) {
      throw new Error(`render queue api answered ${res.status}`)
    }
  }
}
