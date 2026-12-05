import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { ToolError, createJobWorkspace, parseTsc, type ExecTsc } from './workspace'
import { planOf } from './test/harness'

const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

function setup(over: { execTsc?: ExecTsc; fetch?: typeof fetch } = {}) {
  const jobDir = mkdtempSync(join(tmpdir(), 'author-ws-'))
  dirs.push(jobDir)
  const data: Record<string, string>[] = []
  const requests: { url: string; body: Record<string, unknown> }[] = []
  const fetchFn: typeof fetch =
    over.fetch ??
    (async (url, init) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>
      requests.push({ url: String(url), body })
      mkdirSync(join(jobDir, 'out'), { recursive: true })
      writeFileSync(join(jobDir, String(body.out)), 'JPEG')
      return new Response('{}', { status: 200 })
    })
  const ws = createJobWorkspace({
    jobDir,
    renderUrl: 'http://127.0.0.1:3143/',
    writeData: async (clipOf) => void data.push(clipOf),
    fetch: fetchFn,
    execTsc: over.execTsc ?? (async () => ({ code: 0, stdout: '' })),
  })
  return { ws, jobDir, data, requests }
}

const plan = planOf({ n: 6, clips: { 1: 'c1' } })

describe('parseTsc', () => {
  it('groups errors by scene id and keeps other files by path', () => {
    const dir = '/jobs/a'
    const out = parseTsc(
      [
        'src/scenes/hook.tsx(3,1): error TS2304: Cannot find name x.',
        '/jobs/a/src/scenes/hook.tsx(9,2): error TS2322: Type y.',
        'src/kit/draw.tsx(1,1): error TS1: other.',
        'noise',
      ].join('\n'),
      dir,
    )
    expect(out.get('hook')).toHaveLength(2)
    expect(out.get('src/kit/draw.tsx')).toHaveLength(1)
    expect(out.size).toBe(2)
  })
})

describe('createJobWorkspace', () => {
  it('writes the scene index and the job data on prepare', async () => {
    const { ws, jobDir, data } = setup()
    await ws.prepare(plan, { s1: 'c1' })
    const index = readFileSync(join(jobDir, 'src/scenes/index.ts'), 'utf8')
    expect(index).toContain("import { hook } from './hook'")
    expect(index).toContain('SCENES: CraftScene[] = [hook, s1, s2, s3, s4, s5]')
    expect(data).toEqual([{ s1: 'c1' }])
  })

  it('writes scene files and refuses ids that are not plain names', async () => {
    const { ws, jobDir } = setup()
    await ws.writeScene('hook', 'code')
    expect(readFileSync(join(jobDir, 'src/scenes/hook.tsx'), 'utf8')).toBe('code')
    await expect(ws.writeScene('../evil', 'x')).rejects.toBeInstanceOf(ToolError)
    await expect(ws.writeScene('a/b', 'x')).rejects.toBeInstanceOf(ToolError)
  })

  it('compiles through tsc and returns errors per scene', async () => {
    const { ws } = setup({
      execTsc: async () => ({ code: 2, stdout: 'src/scenes/s2.tsx(1,1): error TS1: bad' }),
    })
    expect((await ws.compile()).get('s2')).toEqual(['src/scenes/s2.tsx(1,1): error TS1: bad'])
  })

  it('fails loudly when tsc breaks without any error line', async () => {
    const { ws } = setup({ execTsc: async () => ({ code: 127, stdout: 'not found' }) })
    await expect(ws.compile()).rejects.toBeInstanceOf(ToolError)
  })

  it('checks a scene by rendering a few frames, in scene-local time', async () => {
    const { ws, requests, jobDir } = setup()
    const s = plan[1]!
    expect(await ws.renderCheck(s)).toBeNull()
    const r = requests[0]!
    expect(r.url).toBe('http://127.0.0.1:3143/sheet')
    expect(r.body).toMatchObject({ project: jobDir, composition: 'S-s1' })
    const frames = r.body.frames as number[]
    expect(frames).toHaveLength(4)
    expect(frames[0]).toBe(6)
    expect(frames.every((f) => f >= 0 && f < (s.t1 - s.t0) * 30)).toBe(true)
  })

  it('returns the render error of a scene that throws', async () => {
    const { ws } = setup({
      fetch: async () =>
        new Response(JSON.stringify({ error: 'ReferenceError: q' }), { status: 500 }),
    })
    expect(await ws.renderCheck(plan[0]!)).toBe('ReferenceError: q')
  })

  it('throws when the render server itself is down or times out', async () => {
    const { ws } = setup({
      fetch: async () => new Response(JSON.stringify({ error: 'deadline' }), { status: 504 }),
    })
    await expect(ws.renderCheck(plan[0]!)).rejects.toBeInstanceOf(ToolError)
  })

  it('returns the contact sheet bytes', async () => {
    const { ws } = setup()
    const times = [1, 2, 3]
    expect((await ws.sheet(plan[0]!, times)).toString()).toBe('JPEG')
  })
})
