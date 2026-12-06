import { errorFields, reelScriptSchema, sha256Hex } from '@reelset/core'
import type { Database, Logger } from '@reelset/core'
import {
  issuePaths,
  promptPinsOf,
  runTraceSchema,
  type PromptView,
  type TracePageData,
  type TraceState,
} from '@/lib/admin/run-trace'

/** The slice of an R2 bucket the loader reads. */
export type TraceBucket = {
  get(key: string): Promise<{ size: number; text(): Promise<string> } | null>
}

export const MAX_TRACE_READ_BYTES = 16 * 1024 * 1024
const SHA = /^[0-9a-f]{64}$/

/** Where a render's trace sits in the traces bucket: derived from the row, never taken from stored meta. */
export function traceKeyOf(itemId: string, renderKey: string): string {
  return `traces/${itemId}/${renderKey}.json`
}

type RenderRow = {
  id: string
  item_id: string
  render_key: string
  status: string
  pipeline: string | null
  pipeline_meta: unknown
  created_at: Date | string
  finished_at: Date | string | null
  title: string
  script: unknown
}

async function craftRender(db: Database, renderId: string): Promise<RenderRow | null> {
  const row = await db
    .selectFrom('render')
    .innerJoin('item', 'item.id', 'render.item_id')
    .select([
      'render.id',
      'render.item_id',
      'render.render_key',
      'render.status',
      'render.pipeline',
      'render.pipeline_meta',
      'render.created_at',
      'render.finished_at',
      'item.title',
      'item.script',
    ])
    .where('render.id', '=', renderId)
    .executeTakeFirst()
  if (!row || row.pipeline !== 'studio-craft') return null
  return row as unknown as RenderRow
}

function hasPointer(row: RenderRow): boolean {
  const meta = row.pipeline_meta
  if (typeof meta !== 'object' || meta === null) return false
  return (meta as Record<string, unknown>).traceKey === traceKeyOf(row.item_id, row.render_key)
}

type Read = { state: 'ok'; raw: string; bytes: number } | Exclude<TraceState, { state: 'ok' }>

async function readTrace(
  row: RenderRow,
  bucket: TraceBucket | undefined,
  log: Logger,
): Promise<Read> {
  if (!hasPointer(row)) return { state: 'none' }
  if (!bucket) return { state: 'missing', reason: 'no_bucket' }
  const key = traceKeyOf(row.item_id, row.render_key)
  const object = await bucket.get(key)
  if (!object) {
    log.warn({ renderId: row.id, key }, 'run trace pointer without an object')
    return { state: 'missing', reason: 'object_gone' }
  }
  if (object.size > MAX_TRACE_READ_BYTES) {
    log.warn({ renderId: row.id, bytes: object.size }, 'run trace too large to show')
    return { state: 'invalid', reason: 'the file is too large to show; download it instead' }
  }
  return { state: 'ok', raw: await object.text(), bytes: object.size }
}

function parseTrace(read: Read, row: RenderRow, log: Logger): TraceState {
  if (read.state !== 'ok') return read
  let json: unknown
  try {
    json = JSON.parse(read.raw)
  } catch {
    log.warn({ renderId: row.id, bytes: read.bytes }, 'run trace is not valid JSON')
    return { state: 'invalid', reason: 'the file is not valid JSON' }
  }
  const version = (json as { v?: unknown } | null)?.v
  if (version !== 1) {
    return { state: 'invalid', reason: `unsupported trace version ${String(version)}` }
  }
  const parsed = runTraceSchema.safeParse(json)
  if (!parsed.success) {
    log.warn(
      { renderId: row.id, issues: parsed.error.issues.length },
      'run trace has the wrong shape',
    )
    return { state: 'invalid', reason: `unexpected fields: ${issuePaths(parsed.error)}` }
  }
  return { state: 'ok', trace: parsed.data, bytes: read.bytes }
}

type PromptRow = { name: string; version: number; content: string; sha256: string }

/**
 * Each prompt a render pinned, looked up by (name, version) and checked: it is `ok` only when the
 * stored row's hash and the hash of its text both equal the hash the render recorded.
 */
export async function lookupPrompts(
  db: Database,
  pins: { slot: string; name: string; version: number; sha256: string }[],
): Promise<PromptView[]> {
  if (pins.length === 0) return []
  const names = [...new Set(pins.map((p) => p.name))]
  const rows = (await db
    .selectFrom('studio_prompt')
    .select(['name', 'version', 'content', 'sha256'])
    .where('name', 'in', names)
    .execute()) as PromptRow[]
  const byKey = new Map(rows.map((r) => [`${r.name}@${r.version}`, r]))
  return Promise.all(
    pins.map(async (pin): Promise<PromptView> => {
      const row = byKey.get(`${pin.name}@${pin.version}`)
      const base = { slot: pin.slot, name: pin.name, version: pin.version, pinnedSha: pin.sha256 }
      if (!row) return { ...base, storedSha: null, status: 'missing', content: null }
      const actual = await sha256Hex(row.content)
      const same = SHA.test(pin.sha256) && row.sha256 === pin.sha256 && actual === pin.sha256
      return {
        ...base,
        storedSha: row.sha256,
        status: same ? 'ok' : 'mismatch',
        content: row.content,
      }
    }),
  )
}

const iso = (value: Date | string): string => new Date(value).toISOString()

function str(value: unknown): string | null {
  return typeof value === 'string' ? value : null
}

function scriptOf(raw: unknown): TracePageData['script'] {
  const parsed = reelScriptSchema.safeParse(raw)
  if (!parsed.success) return null
  const { hook, beats, outro } = parsed.data
  return { hook, outro, beats: beats.map((b) => ({ text: b.text, visualType: b.visual.type })) }
}

/** Everything the run trace page shows for one craft render; null when there is no such render. */
export async function loadTracePage(
  db: Database,
  bucket: TraceBucket | undefined,
  renderId: string,
  log: Logger,
): Promise<TracePageData | null> {
  const row = await craftRender(db, renderId)
  if (!row) return null
  const l = log.child({ renderId, itemId: row.item_id })
  let trace: TraceState
  try {
    trace = parseTrace(await readTrace(row, bucket, l), row, l)
  } catch (err) {
    l.error(errorFields(err), 'run trace could not be read')
    trace = { state: 'invalid', reason: 'the file could not be read' }
  }
  const meta = (row.pipeline_meta ?? {}) as Record<string, unknown>
  const prompts = await lookupPrompts(db, promptPinsOf(meta))
  const kit = meta.kitVersion
  const cost = meta.costUsd
  return {
    render: {
      id: row.id,
      itemId: row.item_id,
      itemTitle: row.title,
      status: row.status,
      createdAt: iso(row.created_at),
      finishedAt: row.finished_at ? iso(row.finished_at) : null,
      profile: str(meta.profile),
      promptSet: str(meta.promptSet),
      kitVersion: typeof kit === 'number' ? kit : null,
      totalUsd: typeof cost === 'number' ? cost : null,
    },
    trace,
    prompts,
    script: scriptOf(row.script),
  }
}

/** The stored trace file as it is, for Copy and Download; null when the render has none to give. */
export async function loadRawTrace(
  db: Database,
  bucket: TraceBucket | undefined,
  renderId: string,
  log: Logger,
): Promise<string | null> {
  const row = await craftRender(db, renderId)
  if (!row) return null
  const read = await readTrace(row, bucket, log.child({ renderId, itemId: row.item_id }))
  return read.state === 'ok' ? read.raw : null
}
