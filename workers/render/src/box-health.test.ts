import { describe, expect, it, vi } from 'vitest'
import {
  isBoxDownResponse,
  parseBoxHealth,
  parseStudioHealth,
  sampleBoxes,
  type BoxSampleRow,
  type BoxSampleStore,
} from './box-health'
import { silentLog } from './testing'

describe('isBoxDownResponse', () => {
  it('reads a non-JSON 502/503/504/530 as down', () => {
    for (const status of [502, 503, 504, 530]) {
      expect(isBoxDownResponse(new Response('x', { status }))).toBe(true)
    }
    expect(isBoxDownResponse(Response.json({ reason: 'x' }, { status: 502 }))).toBe(false)
    expect(isBoxDownResponse(new Response('x', { status: 500 }))).toBe(false)
  })
})

describe('parseBoxHealth', () => {
  it('parses the full payload', () => {
    expect(
      parseBoxHealth({
        ok: true,
        box: 'box1',
        running: 1,
        inflight: 2,
        idleSeconds: 5,
        cpuPct: 42.5,
        load1: 0.7,
        memUsedMb: 600,
        swapUsedMb: 10,
      }),
    ).toEqual({
      box: 'box1',
      running: 1,
      inflight: 2,
      idleSeconds: 5,
      cpuPct: 42.5,
      load1: 0.7,
      memUsedMb: 600,
      swapUsedMb: 10,
    })
  })

  it('accepts the old shape with nulls for the new fields', () => {
    expect(parseBoxHealth({ ok: true, running: 0, inflight: 0, idleSeconds: 5 })).toEqual({
      box: null,
      running: 0,
      inflight: 0,
      idleSeconds: 5,
      cpuPct: null,
      load1: null,
      memUsedMb: null,
      swapUsedMb: null,
    })
  })

  it('rejects unreadable bodies', () => {
    expect(parseBoxHealth({ ok: true, running: 0 })).toBeNull()
    expect(parseBoxHealth('x')).toBeNull()
  })
})

function fakeStore(failFor?: string) {
  const rows: BoxSampleRow[] = []
  const store: BoxSampleStore = {
    async insertBoxSample(row) {
      if (row.box === failFor) throw new Error('db down')
      rows.push(row)
    },
  }
  return { rows, store }
}

describe('sampleBoxes', () => {
  const urls = ['https://box1.example.test', 'https://box2.example.test']

  it('stores one row per box using the reported box name', async () => {
    const { rows, store } = fakeStore()
    const fetchMock = vi.fn(async (url: URL) =>
      Response.json({
        ok: true,
        box: url.host.startsWith('box1') ? 'oracle-1' : 'oracle-2',
        running: 1,
        inflight: 1,
        idleSeconds: 3,
        cpuPct: 55,
        load1: 1.1,
        memUsedMb: 700,
        swapUsedMb: 0,
      }),
    )
    await sampleBoxes({ urls, store, log: silentLog, fetch: fetchMock as unknown as typeof fetch })
    expect(fetchMock.mock.calls.map((c) => String(c[0]))).toEqual([
      'https://box1.example.test/health',
      'https://box2.example.test/health',
    ])
    expect(rows.map((r) => r.box)).toEqual(['oracle-1', 'oracle-2'])
    expect(rows[0]).toMatchObject({ ok: true, running: 1, cpu_pct: 55, mem_used_mb: 700 })
  })

  it('records an unreachable box as ok=false under its host', async () => {
    const { rows, store } = fakeStore()
    const fetchMock = vi.fn(async (url: URL) => {
      if (url.host.startsWith('box1')) throw new TypeError('refused')
      return Response.json({ box: 'b2', running: 0, inflight: 0, idleSeconds: 1 })
    })
    await sampleBoxes({ urls, store, log: silentLog, fetch: fetchMock as unknown as typeof fetch })
    expect(rows[0]).toMatchObject({
      box: 'box1.example.test',
      ok: false,
      idle_seconds: null,
      cpu_pct: null,
    })
    expect(rows[1]).toMatchObject({ box: 'b2', ok: true })
  })

  it('treats a non-OK or unreadable answer as down', async () => {
    const { rows, store } = fakeStore()
    const fetchMock = vi.fn(async () => new Response('x', { status: 530 }))
    await sampleBoxes({ urls, store, log: silentLog, fetch: fetchMock as unknown as typeof fetch })
    expect(rows.every((r) => !r.ok)).toBe(true)
  })

  it('keeps sampling the other boxes when one insert fails', async () => {
    const { rows, store } = fakeStore('box1.example.test')
    const fetchMock = vi.fn(async () => new Response('x', { status: 530 }))
    await sampleBoxes({ urls, store, log: silentLog, fetch: fetchMock as unknown as typeof fetch })
    expect(rows.map((r) => r.box)).toEqual(['box2.example.test'])
  })
})

const studioBody = {
  ok: true,
  freeMemMb: 1800,
  memTotalMb: 3900,
  memUsedMb: 2100,
  swapUsedMb: 340,
  load1: 1.75,
  running: 'job-1',
  version: 'abc',
}

describe('parseStudioHealth', () => {
  it('reads the studio shape: one job at a time, memory, swap and load, no cpu figure', () => {
    expect(parseStudioHealth(studioBody)).toEqual({
      box: null,
      running: 1,
      inflight: 1,
      idleSeconds: 0,
      cpuPct: null,
      load1: 1.75,
      memUsedMb: 2100,
      swapUsedMb: 340,
    })
  })

  it('leaves the new figures null for a box that does not send them yet', () => {
    expect(
      parseStudioHealth({ ok: true, freeMemMb: 1800, running: 'job-1', version: 'abc' }),
    ).toMatchObject({ load1: null, memUsedMb: null, swapUsedMb: null })
  })

  it('ignores a figure that is not a number', () => {
    expect(parseStudioHealth({ ...studioBody, load1: 'busy', swapUsedMb: null })).toMatchObject({
      load1: null,
      swapUsedMb: null,
      memUsedMb: 2100,
    })
    expect(
      parseStudioHealth({ ok: true, freeMemMb: 1800, running: null, version: 'abc' }),
    ).toMatchObject({
      running: 0,
      inflight: 0,
    })
  })

  it('rejects other shapes and a box that says it is not ok', () => {
    expect(parseStudioHealth({ ok: false, freeMemMb: 1, running: null, version: 'v' })).toBeNull()
    expect(parseStudioHealth({ ok: true, running: 0, inflight: 0, idleSeconds: 1 })).toBeNull()
    expect(parseStudioHealth('x')).toBeNull()
  })
})

describe('sampleBoxes with the studio box', () => {
  const studioUrl = 'https://studio.example.test'

  it('stores the studio box as reelset-studio next to the oracle boxes', async () => {
    const { rows, store } = fakeStore()
    const fetchMock = vi.fn(async (url: URL) =>
      url.host.startsWith('studio')
        ? Response.json({ ...studioBody, freeMemMb: 1500, running: 'j1', version: 'v1' })
        : Response.json({ box: 'oracle-1', running: 0, inflight: 0, idleSeconds: 3 }),
    )
    await sampleBoxes({
      urls: ['https://box1.example.test'],
      studioUrl,
      store,
      log: silentLog,
      fetch: fetchMock as unknown as typeof fetch,
    })
    expect(fetchMock.mock.calls.map((c) => String(c[0]))).toEqual([
      'https://box1.example.test/health',
      'https://studio.example.test/health',
    ])
    expect(rows.map((r) => r.box)).toEqual(['oracle-1', 'reelset-studio'])
    expect(rows[1]).toMatchObject({
      box: 'reelset-studio',
      ok: true,
      running: 1,
      inflight: 1,
      cpu_pct: null,
      load1: 1.75,
      mem_used_mb: 2100,
      swap_used_mb: 340,
    })
  })

  it('records an unreachable studio box as ok=false under reelset-studio, not its host', async () => {
    const { rows, store } = fakeStore()
    const fetchMock = vi.fn(async () => {
      throw new TypeError('refused')
    })
    await sampleBoxes({
      urls: [],
      studioUrl,
      store,
      log: silentLog,
      fetch: fetchMock as unknown as typeof fetch,
    })
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ box: 'reelset-studio', ok: false })
  })

  it('samples nothing extra without a studio url', async () => {
    const { rows, store } = fakeStore()
    const fetchMock = vi.fn(async () =>
      Response.json({ box: 'b', running: 0, inflight: 0, idleSeconds: 1 }),
    )
    await sampleBoxes({
      urls: ['https://box1.example.test'],
      store,
      log: silentLog,
      fetch: fetchMock as unknown as typeof fetch,
    })
    expect(rows).toHaveLength(1)
  })
})
