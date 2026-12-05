import { fileURLToPath } from 'node:url'
import { DEFAULT_MUSIC_DIR } from '../craft/engine/music'
import { qwenEndpoint } from '../pipeline/speech'

type Env = Record<string, string | undefined>

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '::1'])

const positive = (v: string | undefined, fallback: number) => {
  const n = v === undefined ? NaN : Number(v)
  return Number.isFinite(n) && n > 0 ? n : fallback
}

const nonNegative = (v: string | undefined, fallback: number) => {
  const n = v === undefined || v.trim() === '' ? NaN : Number(v)
  return Number.isFinite(n) && n >= 0 ? n : fallback
}

const nonEmpty = (v: string | undefined) => v?.trim() || null

export type ApiConfig = ReturnType<typeof loadApiConfig>

/** Settings of the box API from its environment file. Anything but a loopback bind is refused. */
export function loadApiConfig(env: Env) {
  const token = (env.STUDIO_BOX_TOKEN ?? '').trim()
  if (!token) throw new Error('STUDIO_BOX_TOKEN is not set')
  const host = env.STUDIO_API_HOST ?? '127.0.0.1'
  if (!LOOPBACK.has(host))
    throw new Error(`STUDIO_API_HOST must be a loopback address, got "${host}"`)
  return {
    host,
    port: positive(env.STUDIO_API_PORT, 3200),
    token,
    jobsRoot: env.STUDIO_JOBS_ROOT ?? '/srv/studio/jobs',
    renderUrl: env.RENDER_URL ?? 'http://127.0.0.1:3123',
    researchUrl: env.RESEARCH_URL ?? 'http://127.0.0.1:8088',
    // the research container takes the box token as its own (deploy/derive-env.sh)
    researchToken: env.RESEARCH_TOKEN ?? token,
    python: env.STUDIO_VENV ? `${env.STUDIO_VENV}/bin/python` : 'python3',
    nodeModules:
      env.STUDIO_NODE_MODULES ?? fileURLToPath(new URL('../node_modules', import.meta.url)),
    musicBed: env.STUDIO_MUSIC_BED ?? null,
    musicDir: env.STUDIO_MUSIC_DIR ?? DEFAULT_MUSIC_DIR,
    qwenUrl: qwenEndpoint({ get: (name) => nonEmpty(env[name]) ?? undefined }),
    qwenToken: nonEmpty(env.CHATTERBOX_TOKEN),
    minFreeMb: nonNegative(env.STUDIO_MIN_FREE_MB, 1000),
    jobTimeoutMs: positive(env.STUDIO_JOB_TIMEOUT_MS, 35 * 60_000),
    retainMs: positive(env.STUDIO_RETAIN_MS, 6 * 60 * 60_000),
  }
}
