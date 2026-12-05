type Env = Record<string, string | undefined>

const num = (v: string | undefined, d: number) => (v && Number.isFinite(+v) ? +v : d)
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '::1'])

export type RenderConfig = ReturnType<typeof loadConfig>

/** The render server runs untrusted scene code in Chrome: it only ever listens on loopback. */
export function loadConfig(env: Env) {
  const host = env.RENDER_HOST ?? '127.0.0.1'
  if (!LOOPBACK.has(host)) throw new Error(`RENDER_HOST must be a loopback address, got "${host}"`)
  return {
    host,
    port: num(env.RENDER_PORT, 3123),
    roots: (env.STUDIO_PROJECT_ROOTS ?? '/srv/studio/jobs').split(':').filter(Boolean),
    slots: num(env.RENDER_SLOTS, 1),
    bundler: env.RENDER_BUNDLER === 'webpack' ? ('webpack' as const) : ('rspack' as const),
    maxBundles: num(env.RENDER_MAX_BUNDLES, 4),
    recycleAfter: num(env.RENDER_RECYCLE_AFTER, 300),
    renderConcurrency: num(env.RENDER_CONCURRENCY, 2),
    sheetConcurrency: num(env.SHEET_CONCURRENCY, 2),
    gl: env.RENDER_GL ?? null,
    renderTimeoutMs: num(env.RENDER_TIMEOUT_MS, 15 * 60_000),
    encodeTimeoutMs: num(env.ENCODE_TIMEOUT_MS, 10 * 60_000),
  }
}
