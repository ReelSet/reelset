import { execFile } from 'node:child_process'
import { createRequire } from 'node:module'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { PlannedScene, Workspace } from './types'

const ID_RE = /^[a-z][a-zA-Z0-9]{1,23}$/
const TSC_TIMEOUT_MS = 4 * 60_000
const SHEET_TIMEOUT_MS = 3 * 60_000
const CHECK_FRAMES = 4
const FPS_DEFAULT = 30
const ERROR_LINE = /^(.+?)\(\d+,\d+\): error (TS\d+: .*)$/

export class ToolError extends Error {
  constructor(what: string, detail: string) {
    super(`${what}: ${detail.slice(0, 300)}`)
    this.name = 'ToolError'
  }
}

export type ExecTsc = (project: string) => Promise<{ code: number; stdout: string }>

export type JobWorkspaceOptions = {
  /** An assembled job project: kit, data.json, public/ and a tsconfig. */
  jobDir: string
  /** Base url of the render server, which runs without network. */
  renderUrl: string
  /** Rewrites the job's data.json for the clip each scene uses. */
  writeData: (clipOf: Record<string, string>) => Promise<void>
  fetch?: typeof fetch
  execTsc?: ExecTsc
  fps?: number
}

const defaultExecTsc: ExecTsc = (project) => {
  const tsc = createRequire(import.meta.url).resolve('typescript/bin/tsc')
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      [tsc, '--noEmit', '--pretty', 'false', '-p', project],
      { cwd: project, timeout: TSC_TIMEOUT_MS, maxBuffer: 8 * 1024 * 1024 },
      (err, stdout) =>
        resolve({ code: err ? ((err as { code?: number }).code ?? 1) : 0, stdout: String(stdout) }),
    )
  })
}

/** tsc output to errors per scene id; other files keep their path as the key. */
export function parseTsc(stdout: string, jobDir: string): Map<string, string[]> {
  const out = new Map<string, string[]>()
  const scenes = join(jobDir, 'src', 'scenes') + '/'
  for (const raw of stdout.split('\n')) {
    const line = raw.trim()
    const m = ERROR_LINE.exec(line)
    if (!m?.[1]) continue
    const abs = m[1].startsWith('/') ? m[1] : join(jobDir, m[1])
    const key =
      abs.startsWith(scenes) && abs.endsWith('.tsx') && !abs.slice(scenes.length).includes('/')
        ? abs.slice(scenes.length, -4)
        : m[1]
    out.set(key, [...(out.get(key) ?? []), line.slice(0, 300)])
  }
  return out
}

export function createJobWorkspace(opts: JobWorkspaceOptions): Workspace {
  const doFetch = opts.fetch ?? fetch
  const execTsc = opts.execTsc ?? defaultExecTsc
  const fps = opts.fps ?? FPS_DEFAULT
  const scenesDir = join(opts.jobDir, 'src', 'scenes')

  const sheetRequest = async (s: PlannedScene, times: number[], out: string, tile: number) => {
    const res = await doFetch(`${opts.renderUrl.replace(/\/$/, '')}/sheet`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        project: opts.jobDir,
        composition: `S-${s.id}`,
        frames: times.map((t) => Math.max(0, Math.round((t - s.t0) * fps))),
        scale: 0.5,
        tileWidth: tile,
        out,
      }),
      signal: AbortSignal.timeout(SHEET_TIMEOUT_MS),
    })
    if (res.ok) return null
    const body = (await res.json().catch(() => ({}))) as { error?: string }
    const message = String(body.error ?? `render server answered ${res.status}`)
    if (res.status === 400 || res.status === 500) return message
    throw new ToolError('render server', message)
  }

  return {
    async prepare(plan, clipOf) {
      await mkdir(scenesDir, { recursive: true })
      const ids = plan.map((s) => s.id)
      if (ids.some((id) => !ID_RE.test(id))) throw new ToolError('workspace', 'bad scene id')
      await writeFile(
        join(scenesDir, 'index.ts'),
        [
          "import type { CraftScene } from '../kit/clock'",
          ...ids.map((id) => `import { ${id} } from './${id}'`),
          '',
          `export const SCENES: CraftScene[] = [${ids.join(', ')}]`,
          '',
        ].join('\n'),
      )
      await opts.writeData(clipOf)
    },

    async writeScene(id, code) {
      if (!ID_RE.test(id)) throw new ToolError('workspace', 'bad scene id')
      await mkdir(scenesDir, { recursive: true })
      await writeFile(join(scenesDir, `${id}.tsx`), code)
    },

    async compile() {
      const { code, stdout } = await execTsc(opts.jobDir)
      const errors = parseTsc(stdout, opts.jobDir)
      if (code !== 0 && errors.size === 0) throw new ToolError('tsc', stdout || `exit ${code}`)
      return errors
    },

    async renderCheck(s) {
      const span = s.t1 - s.t0 - 0.7
      const times = Array.from(
        { length: CHECK_FRAMES },
        (_, k) => s.t0 + 0.2 + (span * k) / (CHECK_FRAMES - 1),
      )
      return sheetRequest(s, times, `out/check-${s.id}.jpg`, 270)
    },

    async sheet(s, times) {
      const out = `out/review-${s.id}.jpg`
      const failure = await sheetRequest(s, times, out, 270)
      if (failure) throw new ToolError('sheet', failure)
      return readFile(join(opts.jobDir, out))
    },
  }
}
