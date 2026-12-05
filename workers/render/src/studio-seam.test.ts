import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import pino from 'pino'
import { afterEach, describe, expect, it } from 'vitest'
import type { Report } from '../../../services/studio/contract/job'
import { createHandler } from '../../../services/studio/api/handler'
import { JobManager, type RunFn } from '../../../services/studio/api/jobs'
import { readSystemSample } from '../../../services/studio/api/memory'
import { parseStudioHealth } from './box-health'
import { buildStudioJob, craftSpendRows, pipelineMeta, type StudioJob } from './craft'
import { fixtureWorld, makeReport, resolveFromWorld } from './craft-testing'
import { createStudioClient } from './studio-client'
import { makeItem, silentLog } from './testing'

const TOKEN = 'seam-token-do-not-echo'
const VIDEO = 'V'.repeat(1000)
const POSTER = 'P'.repeat(50)

const cleanups: (() => void | Promise<void>)[] = []
afterEach(async () => {
  for (const c of cleanups.splice(0)) await c()
})

function gate() {
  let open!: () => void
  const promise = new Promise<void>((resolve) => {
    open = resolve
  })
  return { promise, open }
}

/** The real box handler and job manager on a loopback port, with the render stages stubbed. */
async function startBox(run: RunFn, memFreeMb = 3000) {
  const dir = mkdtempSync(join(tmpdir(), 'studio-seam-'))
  const logger = pino({ level: 'silent' })
  const manager = new JobManager({
    root: join(dir, 'jobs'),
    run,
    freeMemMb: async () => memFreeMb,
    logger,
  })
  const server: Server = createServer(
    createHandler({
      token: TOKEN,
      manager,
      logger,
      sample: async () => ({ ...(await readSystemSample()), freeMemMb: memFreeMb }),
      version: 'seam',
    }),
  )
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  cleanups.push(async () => {
    server.closeAllConnections()
    await new Promise((resolve) => server.close(resolve))
    rmSync(dir, { recursive: true, force: true })
  })
  return {
    url,
    client: createStudioClient({ STUDIO_BOX_URL: url, STUDIO_BOX_TOKEN: TOKEN }, silentLog),
  }
}

const finish =
  (state: 'done' | 'gated', wait?: Promise<void>): RunFn =>
  async ({ job, jobDir }) => {
    await wait
    const report = {
      jobId: job.jobId,
      itemId: job.itemId,
      pipeline: 'studio-craft' as const,
      ...makeReport({
        profile: job.profileRef,
        promptSet: job.promptSet,
        video: { bytes: VIDEO.length, durationSec: 97.3, width: 1080, height: 1920, crf: 24 },
        poster: { bytes: POSTER.length },
      }),
    } as Report
    if (state === 'gated') return { state, reasons: ['claims-match-facts: line 3'], report }
    mkdirSync(join(jobDir, 'out'), { recursive: true })
    writeFileSync(join(jobDir, 'out', 'final.mp4'), VIDEO)
    writeFileSync(join(jobDir, 'out', 'poster.jpg'), POSTER)
    return {
      state,
      report,
      video: join(jobDir, 'out', 'final.mp4'),
      poster: join(jobDir, 'out', 'poster.jpg'),
    }
  }

async function jobFor(
  id: string,
  mutate: (rows: Awaited<ReturnType<typeof fixtureWorld>>) => void = () => {},
) {
  const world = await fixtureWorld()
  mutate(world)
  const item = makeItem({
    images: [
      { url: 'https://img.example/og.png', kind: 'og', alt: 'Cover', width: 1200, height: 630 },
    ],
  })
  return buildStudioJob({
    jobId: id,
    item: { ...item, source: 'github' },
    resolved: await resolveFromWorld(world),
    broll: [
      {
        url: 'https://videos.pexels.com/video-files/1/a.mp4',
        id: 1,
        beat: 0,
        seconds: 8,
        creator: 'Ana Lee',
        creatorUrl: 'https://www.pexels.com/@ana',
        pageUrl: 'https://www.pexels.com/video/server-rack-1/',
      },
    ],
  })
}

async function text(stream: ReadableStream<Uint8Array>): Promise<string> {
  return new Response(stream).text()
}

describe('the worker client against the real box handler', () => {
  it('submits, polls, downloads both files, reads the report and cleans up', async () => {
    const box = await startBox(finish('done'))
    const job = await jobFor('r' + '1'.repeat(40))
    await expect(box.client.submit(job)).resolves.toEqual({ state: 'running' })

    let state = await box.client.state(job.jobId)
    for (let i = 0; i < 100 && state.state === 'running'; i++) {
      await new Promise((resolve) => setTimeout(resolve, 20))
      state = await box.client.state(job.jobId)
    }
    expect(state.state).toBe('done')
    const report = state.report!
    expect(report.profile).toBe('craft-ds@1')
    expect(report.promptSet).toBe(job.promptSet)
    expect(report.video).toMatchObject({ bytes: VIDEO.length, durationSec: 97.3 })
    expect(report.pexelsCredits).toHaveLength(2)
    expect(craftSpendRows(report, 'k')).toHaveLength(3)
    expect(pipelineMeta(report)).toMatchObject({ promptSet: job.promptSet, profile: 'craft-ds@1' })

    const video = await box.client.download(job.jobId, 'video')
    expect(video.contentLength).toBe(VIDEO.length)
    expect(await text(video.body)).toBe(VIDEO)
    const poster = await box.client.download(job.jobId, 'poster')
    expect(poster.contentLength).toBe(POSTER.length)
    expect(await text(poster.body)).toBe(POSTER)

    await box.client.remove(job.jobId)
    expect(await box.client.state(job.jobId)).toEqual({ state: 'absent' })
    await expect(box.client.download(job.jobId, 'video')).rejects.toMatchObject({
      code: 'bad_container_response',
    })
  })

  it('reads a gated job with its reasons and report', async () => {
    const box = await startBox(finish('gated'))
    const job = await jobFor('r' + '2'.repeat(40))
    await box.client.submit(job)
    let state = await box.client.state(job.jobId)
    for (let i = 0; i < 100 && state.state === 'running'; i++) {
      await new Promise((resolve) => setTimeout(resolve, 20))
      state = await box.client.state(job.jobId)
    }
    expect(state).toMatchObject({ state: 'gated', reasons: ['claims-match-facts: line 3'] })
    expect(state.report?.llm).toHaveLength(3)
  })

  it('answers a repeat of the running job as running and another job as busy', async () => {
    const hold = gate()
    const box = await startBox(finish('done', hold.promise))
    const first = await jobFor('r' + '3'.repeat(40))
    const other = await jobFor('r' + '4'.repeat(40))
    await box.client.submit(first)
    await expect(box.client.submit(first)).resolves.toEqual({ state: 'running' })
    await expect(box.client.submit(other)).rejects.toMatchObject({ code: 'busy' })
    expect(await box.client.state(first.jobId)).toEqual({ state: 'running' })
    hold.open()
  })

  it('answers busy for a first job when free memory is under the floor', async () => {
    const box = await startBox(finish('done'), 200)
    await expect(box.client.submit(await jobFor('r' + '5'.repeat(40)))).rejects.toMatchObject({
      code: 'busy',
    })
  })

  it('does not take a wrong token, and says nothing of it', async () => {
    const box = await startBox(finish('done'))
    const wrong = createStudioClient(
      { STUDIO_BOX_URL: box.url, STUDIO_BOX_TOKEN: 'wrong-token' },
      silentLog,
    )
    const error = await wrong.state('r' + '6'.repeat(40)).catch((err: Error) => err)
    expect(error).toMatchObject({ code: 'bad_container_response' })
    expect((error as Error).message).not.toContain('wrong-token')
    expect((error as Error).message).not.toContain(TOKEN)
  })

  it('names the missing script row when the box refuses the payload', async () => {
    const box = await startBox(finish('done'))
    const job = await jobFor('r' + '7'.repeat(40))
    const broken = { ...job, scriptPrompts: { ...job.scriptPrompts } }
    delete broken.scriptPrompts['studio.plan.task']
    const error = await box.client.submit(broken as StudioJob).catch((err: Error) => err)
    expect(error).toMatchObject({ code: 'bad_container_response' })
    expect((error as Error).message).toContain('scriptPrompts: studio.plan.task is missing')
  })

  it('reads the open /health shape the worker samples, with memory, swap and load', async () => {
    const box = await startBox(finish('done'))
    const res = await fetch(`${box.url}/health`)
    const health = parseStudioHealth(await res.json())
    expect(health).toMatchObject({ running: 0, inflight: 0 })
    expect(health!.memUsedMb).toBeGreaterThanOrEqual(0)
    expect(health!.swapUsedMb).toBeGreaterThanOrEqual(0)
    expect(health!.load1).toBeGreaterThanOrEqual(0)
  })
})
