import { describe, expect, it } from 'vitest'
import { fakeDb } from '../../../packages/core/src/repos/fake-db'
import { createMaintenanceStore, createRenderStore } from './store'
import { silentLog } from './testing'

type Seen = { sql: string; params: readonly unknown[] }

function harness(rows: (sql: string) => Record<string, unknown>[] = () => []) {
  const seen: Seen[] = []
  const { db } = fakeDb((sql, params) => {
    seen.push({ sql, params })
    return rows(sql)
  })
  return { db, seen }
}

describe('render store', () => {
  it('writes the pipeline column only for non-classic versions', async () => {
    const row = {
      id: 'r',
      status: 'queued',
      video_key: null,
      poster_key: null,
      started_at: null,
      error: null,
    }
    const classic = harness(() => [row])
    await createRenderStore(classic.db, silentLog).ensureRender('i', 'k', 9)
    expect(classic.seen[0]!.sql).not.toContain('"pipeline"')

    const craft = harness(() => [row])
    await createRenderStore(craft.db, silentLog).ensureRender('i', 'k', 9, 'studio-craft')
    expect(craft.seen[0]!.sql).toContain('"pipeline"')
    expect(craft.seen[0]!.params).toContain('studio-craft')
  })

  it('leaves the pipeline columns out of a classic markDone', async () => {
    const h = harness()
    await createRenderStore(h.db, silentLog).markDone('k', {
      videoKey: 'v',
      posterKey: 'p',
      bytes: 1,
      videoDurationMs: 1,
      renderMs: 1,
    })
    expect(h.seen[0]!.sql).not.toContain('pipeline')
  })

  it('stores pipeline and metadata on a craft markDone', async () => {
    const h = harness()
    await createRenderStore(h.db, silentLog).markDone('k', {
      videoKey: 'v',
      posterKey: 'p',
      bytes: 1,
      videoDurationMs: 1,
      renderMs: 1,
      pipeline: 'studio-craft',
      pipelineMeta: { profile: 'craft-ds@1' },
    })
    expect(h.seen[0]!.sql).toContain('"pipeline"')
    expect(h.seen[0]!.sql).toContain('"pipeline_meta"')
    expect(h.seen[0]!.params).toContain('{"profile":"craft-ds@1"}')
  })

  it('reads the render pipeline_meta with the row, so attempts survive between deliveries', async () => {
    const h = harness(() => [
      {
        id: 'r',
        status: 'queued',
        video_key: null,
        poster_key: null,
        started_at: null,
        error: null,
        pipeline_meta: { attempts: [{ n: 1, reason: 'gated' }] },
      },
    ])
    const row = await createRenderStore(h.db, silentLog).ensureRender('i', 'k', 9, 'studio-craft')
    expect(h.seen[1]!.sql).toContain('"pipeline_meta"')
    expect(row.pipelineMeta).toEqual({ attempts: [{ n: 1, reason: 'gated' }] })
  })

  it('records an exhausted item as a failed render with its attempts, never over a done one', async () => {
    const h = harness()
    await createRenderStore(h.db, silentLog).markExhausted('k', 'studio_exhausted', { a: 1 })
    expect(h.seen[0]!.sql).toMatch(/update "render" set "status" = \$1/)
    expect(h.seen[0]!.sql).toContain('"status" != $')
    expect(h.seen[0]!.params).toEqual(
      expect.arrayContaining(['failed', 'studio_exhausted', '{"a":1}']),
    )
  })

  it('puts a failed attempt back to queued with its history, ready for the next attempt', async () => {
    const h = harness()
    await createRenderStore(h.db, silentLog).markAttemptRetry('k', { attempts: [{ n: 1 }] })
    const { sql, params } = h.seen[0]!
    expect(sql).toMatch(/update "render" set "status" = \$1/)
    expect(sql).toContain('"finished_at" = now()')
    expect(sql).toContain('"error" = $')
    expect(sql).toContain('"status" != $')
    expect(params).toEqual(expect.arrayContaining(['queued', null, '{"attempts":[{"n":1}]}']))
  })

  it('restarts a failed craft render: queued, no error, no start time, zero attempts', async () => {
    const h = harness()
    await createRenderStore(h.db, silentLog).restartRender('k', { pipeline: 'studio-craft' })
    const { sql, params } = h.seen[0]!
    expect(sql).toContain('"attempts" = $')
    expect(sql).toContain('"started_at" = $')
    expect(sql).toContain('"finished_at" = $')
    expect(sql).toContain('"status" != $')
    expect(params).toEqual(
      expect.arrayContaining(['queued', 0, '{"pipeline":"studio-craft"}', 'k', 'done']),
    )
  })

  it('records a wait on the row: queued, with the reason and the time it is expected to end', async () => {
    const h = harness()
    const until = new Date('2026-12-06T00:15:00Z')
    await createRenderStore(h.db, silentLog).markWaiting('k', { reason: 'waiting_for_cap', until })
    const { sql, params } = h.seen[0]!
    expect(sql).toContain("coalesce(pipeline_meta, '{}'::jsonb) ||")
    expect(sql).toContain('"status" in ($')
    expect(params).toEqual(
      expect.arrayContaining([
        '{"waiting":{"reason":"waiting_for_cap","until":"2026-12-06T00:15:00.000Z"}}',
        'queued',
        'rendering',
      ]),
    )
  })

  it('reads the newest done render with a video for the item', async () => {
    const h = harness(() => [{ pipeline: 'studio-craft' }])
    const latest = await createRenderStore(h.db, silentLog).latestDoneRender('item')
    expect(latest).toEqual({ pipeline: 'studio-craft' })
    expect(h.seen[0]!.sql).toContain('"status" = $')
    expect(h.seen[0]!.sql).toContain('"video_key" is not null')
    expect(h.seen[0]!.sql).toMatch(/order by finished_at desc nulls last/)
  })

  it('sums only studio-craft llm spend of the UTC day', async () => {
    const h = harness(() => [{ total: '1.25' }])
    expect(await createRenderStore(h.db, silentLog).studioSpentTodayUsd()).toBe(1.25)
    expect(h.seen[0]!.sql).toContain("meta ->> 'pipeline' = 'studio-craft'")
    expect(h.seen[0]!.sql).toContain("now() at time zone 'utc'")
    expect(h.seen[0]!.params).toContain('llm')
  })
})

describe('maintenance store', () => {
  it('reaps craft renders by the studio cutoff and the rest by the classic one', async () => {
    const h = harness()
    const classic = new Date('2026-12-05T10:00:00Z')
    const studio = new Date('2026-12-05T10:20:00Z')
    await createMaintenanceStore(h.db, silentLog).failStuckRenders(classic, studio)
    const update = h.seen.find((s) => s.sql.startsWith('update "render"'))!
    expect(update.sql).toContain("coalesce(pipeline, 'classic') = 'classic'")
    expect(update.params).toEqual(expect.arrayContaining([classic, studio]))
  })

  it('reads the pipeline of the newest done render for the upgrade sweep', async () => {
    const h = harness(() => [
      {
        id: 'a',
        content_hash: 'h',
        prompt_version: 'p',
        score: '1',
        published_at: new Date(),
        best_template: 9,
        latest_pipeline: 'studio-craft',
      },
    ])
    const [c] = await createMaintenanceStore(h.db, silentLog).renderedForUpgrade(10)
    expect(c!.latestPipeline).toBe('studio-craft')
    expect(h.seen[0]!.sql).toContain('as "latest_pipeline"')
  })

  it('reads craft rows with their finish time, including ones still being retried', async () => {
    const since = new Date('2026-12-05T00:00:00Z')
    const finished = new Date('2026-12-05T10:00:00Z')
    const h = harness(() => [
      {
        status: 'queued',
        error: null,
        pipeline: 'studio-craft',
        pipeline_meta: { attempts: [{ n: 1, reason: 'gated' }] },
        finished_at: finished,
      },
    ])
    const rows = await createMaintenanceStore(h.db, silentLog).craftAttemptsSince(since)
    expect(rows).toEqual([
      {
        status: 'queued',
        error: null,
        pipeline: 'studio-craft',
        meta: { attempts: [{ n: 1, reason: 'gated' }] },
        finishedAt: finished,
      },
    ])
    const { sql, params } = h.seen[0]!
    expect(sql).toContain('from "render"')
    expect(sql).toContain('"pipeline" = $')
    expect(sql).toContain('coalesce(finished_at, started_at, created_at) >=')
    expect(sql).not.toContain('fellBackFrom')
    expect(params).toContain(since)
    expect(params).toContain('studio-craft')
  })

  it('leaves craft rows out of the dead-letter count', async () => {
    const h = harness(() => [{ n: '0' }])
    await createMaintenanceStore(h.db, silentLog).deadLetteredSince(new Date())
    expect(h.seen[0]!.sql).toContain("left(coalesce(error, ''), 7) <> 'studio_'")
  })

  it('does not count handled studio fallbacks in the failure rate', async () => {
    const h = harness(() => [{ total: '5', failed: '0' }])
    await createMaintenanceStore(h.db, silentLog).renderCountsSince(new Date())
    expect(h.seen[0]!.sql).toContain("left(coalesce(error, ''), 7) <> 'studio_'")
  })
})
