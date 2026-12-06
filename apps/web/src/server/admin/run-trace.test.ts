import { sha256Hex } from '@reelset/core'
import pino from 'pino'
import { describe, expect, it, vi } from 'vitest'
import { runTraceSchema, type RunTrace } from '@/lib/admin/run-trace'
import { scriptedDb } from './scripted-db'
import {
  MAX_TRACE_READ_BYTES,
  loadRawTrace,
  loadTracePage,
  lookupPrompts,
  traceKeyOf,
  type TraceBucket,
} from './run-trace'

const log = pino({ level: 'silent' })
const RENDER_ID = '11111111-1111-4111-8111-111111111111'
const ITEM_ID = '22222222-2222-4222-8222-222222222222'
const RENDER_KEY = 'abc123'
const FAKE_PROMPT = 'Fake prompt text for the admin trace tests, nothing real in here at all.'

async function promptRow(name: string, version: number, content = FAKE_PROMPT) {
  return { name, version, content, sha256: await sha256Hex(content) }
}

function trace(over: Partial<RunTrace> = {}): RunTrace {
  const base = {
    v: 1,
    jobId: 'job',
    itemId: ITEM_ID,
    createdAt: '2026-12-06T00:00:00.000Z',
    inputs: {
      title: 'Fake title',
      source: 'news',
      canonicalUrl: 'https://example.test/post',
      profile: 'craft-ds@1',
      promptSet: 'a'.repeat(64),
      kitVersion: 1,
      roles: {
        planner: { model: 'm', apiModel: null, maxTokens: 100, effort: null, thinking: null },
      },
      evidence: null,
      angle: null,
      mentions: [],
      images: 0,
      broll: 0,
      prompts: [],
    },
    research: { evidence: { requested: [], chunks: [] }, background: [], ledger: null },
    plan: null,
    hook: null,
    systems: { [`${'b'.repeat(64)}`]: 'fake system' },
    calls: [],
    script: null,
    gate: null,
    fallbacks: [],
    voice: null,
    truncated: false,
  }
  return runTraceSchema.parse({ ...base, ...over })
}

type World = {
  render?: Record<string, unknown> | null
  prompts?: Record<string, unknown>[]
}

function db(world: World) {
  const row =
    world.render === undefined
      ? {
          id: RENDER_ID,
          item_id: ITEM_ID,
          render_key: RENDER_KEY,
          status: 'done',
          pipeline: 'studio-craft',
          pipeline_meta: {},
          created_at: new Date('2026-12-06T01:00:00Z'),
          finished_at: new Date('2026-12-06T01:20:00Z'),
          title: 'A fake item',
          script: null,
        }
      : world.render
  return scriptedDb((q) => {
    if (q.sql.includes('from "render"')) return row ? [row] : []
    if (q.sql.includes('from "studio_prompt"')) return world.prompts ?? []
    throw new Error(`unexpected statement: ${q.sql}`)
  })
}

const withPointer = (extra: Record<string, unknown> = {}) => ({
  id: RENDER_ID,
  item_id: ITEM_ID,
  render_key: RENDER_KEY,
  status: 'done',
  pipeline: 'studio-craft',
  pipeline_meta: { traceKey: traceKeyOf(ITEM_ID, RENDER_KEY), profile: 'craft-ds@1', ...extra },
  created_at: new Date('2026-12-06T01:00:00Z'),
  finished_at: null,
  title: 'A fake item',
  script: null,
})

const bucketOf = (text: string | null, size = text?.length ?? 0): TraceBucket => ({
  get: vi.fn(async () => (text === null ? null : { size, text: async () => text })),
})

describe('loadTracePage', () => {
  it('says there is no trace for a render without a pointer, and still returns the rest', async () => {
    const { db: d } = db({})
    const page = await loadTracePage(d, bucketOf('{}'), RENDER_ID, log)
    expect(page?.trace).toEqual({ state: 'none' })
    expect(page?.render).toMatchObject({ id: RENDER_ID, itemTitle: 'A fake item', status: 'done' })
  })

  it('reads the trace from the bucket by the key derived from the row', async () => {
    const bucket = bucketOf(JSON.stringify(trace()))
    const { db: d } = db({ render: withPointer() })
    const page = await loadTracePage(d, bucket, RENDER_ID, log)
    expect(bucket.get).toHaveBeenCalledWith(`traces/${ITEM_ID}/${RENDER_KEY}.json`)
    expect(page?.trace.state).toBe('ok')
  })

  it('ignores a pointer that is not the render own key', async () => {
    const bucket = bucketOf(JSON.stringify(trace()))
    const { db: d } = db({
      render: withPointer({ traceKey: 'traces/other-item/other.json' }),
    })
    const page = await loadTracePage(d, bucket, RENDER_ID, log)
    expect(page?.trace).toEqual({ state: 'none' })
    expect(bucket.get).not.toHaveBeenCalled()
  })

  it('reports a trace whose object is gone, and an environment without the bucket', async () => {
    const { db: d } = db({ render: withPointer() })
    expect((await loadTracePage(d, bucketOf(null), RENDER_ID, log))?.trace).toEqual({
      state: 'missing',
      reason: 'object_gone',
    })
    expect((await loadTracePage(d, undefined, RENDER_ID, log))?.trace).toEqual({
      state: 'missing',
      reason: 'no_bucket',
    })
  })

  it('handles a file that is not JSON, one with the wrong shape and a newer version', async () => {
    const { db: d } = db({ render: withPointer() })
    const notJson = await loadTracePage(d, bucketOf('<html>'), RENDER_ID, log)
    expect(notJson?.trace).toMatchObject({ state: 'invalid', reason: 'the file is not valid JSON' })

    const wrong = await loadTracePage(
      d,
      bucketOf(JSON.stringify({ v: 1, calls: 'x' })),
      RENDER_ID,
      log,
    )
    expect(wrong?.trace.state).toBe('invalid')
    expect(JSON.stringify(wrong?.trace)).toContain('jobId')

    const newer = await loadTracePage(d, bucketOf(JSON.stringify({ v: 2 })), RENDER_ID, log)
    expect(newer?.trace).toMatchObject({ state: 'invalid', reason: 'unsupported trace version 2' })
  })

  it('does not echo values from a malformed file', async () => {
    const { db: d } = db({ render: withPointer() })
    const secret = 'LEAKY-VALUE-IN-BAD-FILE'
    const page = await loadTracePage(
      d,
      bucketOf(JSON.stringify({ v: 1, jobId: secret, calls: secret })),
      RENDER_ID,
      log,
    )
    expect(JSON.stringify(page?.trace)).not.toContain(secret)
  })

  it('will not read a file over the size limit', async () => {
    const { db: d } = db({ render: withPointer() })
    const page = await loadTracePage(
      d,
      bucketOf('{"v":1}', MAX_TRACE_READ_BYTES + 1),
      RENDER_ID,
      log,
    )
    expect(page?.trace.state).toBe('invalid')
  })

  it('survives a bucket that throws', async () => {
    const { db: d } = db({ render: withPointer() })
    const bucket: TraceBucket = {
      get: async () => {
        throw new Error('r2 down')
      },
    }
    expect((await loadTracePage(d, bucket, RENDER_ID, log))?.trace.state).toBe('invalid')
  })

  it('finds nothing for a render that does not exist or is not a craft render', async () => {
    expect(await loadTracePage(db({ render: null }).db, undefined, RENDER_ID, log)).toBeNull()
    const classic = { ...withPointer(), pipeline: 'classic' }
    expect(await loadTracePage(db({ render: classic }).db, undefined, RENDER_ID, log)).toBeNull()
  })

  it('looks up each pinned prompt and shows the prompts of an old reel with no trace', async () => {
    const row = await promptRow('fake.alpha', 2)
    const { db: d } = db({
      render: {
        ...withPointer(),
        pipeline_meta: {
          prompts: [
            { slot: 'system', name: 'fake.alpha', version: 2, sha256: row.sha256 },
            { slot: 'script', name: 'fake.gone', version: 1, sha256: 'c'.repeat(64) },
          ],
        },
      },
      prompts: [row],
    })
    const page = await loadTracePage(d, undefined, RENDER_ID, log)
    expect(page?.trace).toEqual({ state: 'none' })
    expect(page?.prompts.map((p) => [p.name, p.status])).toEqual([
      ['fake.alpha', 'ok'],
      ['fake.gone', 'missing'],
    ])
    expect(page?.prompts[0]?.content).toBe(FAKE_PROMPT)
    expect(page?.prompts[1]?.content).toBeNull()
  })
})

describe('lookupPrompts', () => {
  it('matches on name and version, so another version of the same name is not used', async () => {
    const v1 = await promptRow('fake.alpha', 1, 'First version text of a fake prompt row.')
    const v2 = await promptRow('fake.alpha', 2)
    const { db: d, queries } = db({ prompts: [v1, v2] })
    const out = await lookupPrompts(d, [
      { slot: 'a', name: 'fake.alpha', version: 1, sha256: v1.sha256 },
      { slot: 'a', name: 'fake.alpha', version: 2, sha256: v2.sha256 },
    ])
    expect(out.map((p) => [p.version, p.status, p.content])).toEqual([
      [1, 'ok', 'First version text of a fake prompt row.'],
      [2, 'ok', FAKE_PROMPT],
    ])
    expect(queries).toHaveLength(1)
  })

  it('flags a stored hash that differs from the one the render recorded', async () => {
    const row = await promptRow('fake.alpha', 1)
    const { db: d } = db({ prompts: [row] })
    const [out] = await lookupPrompts(d, [
      { slot: 's', name: 'fake.alpha', version: 1, sha256: 'd'.repeat(64) },
    ])
    expect(out).toMatchObject({
      status: 'mismatch',
      storedSha: row.sha256,
      pinnedSha: 'd'.repeat(64),
      content: FAKE_PROMPT,
    })
  })

  it('flags a row whose text no longer hashes to its own stored hash', async () => {
    const row = await promptRow('fake.alpha', 1)
    const tampered = { ...row, content: `${FAKE_PROMPT} edited` }
    const { db: d } = db({ prompts: [tampered] })
    const [out] = await lookupPrompts(d, [
      { slot: 's', name: 'fake.alpha', version: 1, sha256: row.sha256 },
    ])
    expect(out?.status).toBe('mismatch')
  })

  it('asks nothing when there are no pins', async () => {
    const { db: d, queries } = db({})
    expect(await lookupPrompts(d, [])).toEqual([])
    expect(queries).toHaveLength(0)
  })
})

describe('loadRawTrace', () => {
  it('returns the stored file untouched', async () => {
    const raw = JSON.stringify({ v: 1, anything: 'goes' })
    const { db: d } = db({ render: withPointer() })
    expect(await loadRawTrace(d, bucketOf(raw), RENDER_ID, log)).toBe(raw)
  })

  it('returns null when there is nothing to give', async () => {
    expect(await loadRawTrace(db({}).db, bucketOf('{}'), RENDER_ID, log)).toBeNull()
    expect(
      await loadRawTrace(db({ render: withPointer() }).db, bucketOf(null), RENDER_ID, log),
    ).toBeNull()
    expect(await loadRawTrace(db({ render: null }).db, bucketOf('{}'), RENDER_ID, log)).toBeNull()
  })
})
