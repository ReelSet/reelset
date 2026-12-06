import { getCloudflareContext } from '@opennextjs/cloudflare/cloudflare-context'

export type ServiceFetcher = { fetch: (input: string, init?: RequestInit) => Promise<Response> }

export type QueueProducer = {
  send: (message: unknown, options?: { contentType?: 'json' | 'text' }) => Promise<void>
}

/** The slice of the private traces bucket the admin trace view reads. */
export type TracesBucket = {
  get(key: string): Promise<{ size: number; text(): Promise<string> } | null>
}

/** The bindings app code reads; the full set lives in wrangler.jsonc. */
export type WebBindings = {
  HYPERDRIVE?: { connectionString: string }
  /** Private bucket of run traces (prompt and script text): admin routes only. */
  TRACES?: TracesBucket
  INGEST?: ServiceFetcher
  RENDER?: ServiceFetcher
  RENDER_JOBS?: QueueProducer
}

export type CfRequestContext = { env: WebBindings; ctx: object }

/** The current Workers request context, or undefined under Node (next dev, Vitest, next build). */
export function cfContext(): CfRequestContext | undefined {
  try {
    const { env, ctx } = getCloudflareContext()
    return { env: env as unknown as WebBindings, ctx: ctx as object }
  } catch {
    return undefined
  }
}

export function cfEnv(): WebBindings | undefined {
  return cfContext()?.env
}

/** Calls a service binding when present (no public hop), otherwise the public URL. */
export function serviceFetch(
  binding: ServiceFetcher | undefined,
  baseUrl: string | undefined,
  path: string,
  init: RequestInit,
): Promise<Response> {
  if (binding) return binding.fetch(`https://internal${path}`, init)
  if (!baseUrl) return Promise.reject(new Error(`no binding or URL for ${path}`))
  return fetch(`${baseUrl.replace(/\/+$/, '')}${path}`, init)
}
