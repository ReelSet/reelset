import { z } from 'zod'
import type { Database } from '../db/client'
import {
  STUDIO_PROMPT_KINDS,
  STUDIO_PROMPT_NAME_RE,
  type ResolvedPrompt,
  type StudioPromptKind,
} from '../domain/craft-profile'
import { sha256Hex } from '../domain/hash'
import type { Logger } from '../lib/logger'

export const STUDIO_PROMPT_MAX_CHARS = 200_000

const addPromptSchema = z.object({
  name: z.string().regex(STUDIO_PROMPT_NAME_RE),
  kind: z.enum(STUDIO_PROMPT_KINDS),
  content: z
    .string()
    .max(STUDIO_PROMPT_MAX_CHARS)
    .refine((s) => s.trim().length > 0, 'content is empty'),
  note: z.string().max(500).nullish(),
})

export type AddStudioPromptInput = {
  name: string
  kind: StudioPromptKind
  content: string
  note?: string | null
}

export type AddStudioPromptResult = {
  name: string
  version: number
  sha256: string
  created: boolean
}

export type StudioPromptMeta = {
  id: string
  name: string
  version: number
  kind: StudioPromptKind
  sha256: string
  note: string | null
  chars: number
  createdAt: Date
}

export type StudioPromptRow = Omit<StudioPromptMeta, 'chars'> & { content: string }

/**
 * Adds a version only when the content differs from the latest one. Versions are append-only:
 * there is deliberately no way to edit or delete one, because profiles pin name@version.
 */
export async function addStudioPrompt(
  db: Database,
  input: AddStudioPromptInput,
  log: Logger,
): Promise<AddStudioPromptResult> {
  const p = addPromptSchema.parse(input)
  const sha256 = await sha256Hex(p.content)
  const l = log.child({ prompt: p.name })
  return db.transaction().execute(async (trx) => {
    const latest = await trx
      .selectFrom('studio_prompt')
      .select(['version', 'kind', 'sha256'])
      .where('name', '=', p.name)
      .orderBy('version', 'desc')
      .limit(1)
      .executeTakeFirst()
    if (latest && latest.kind !== p.kind) {
      throw new Error(`studio_prompt ${p.name}: kind is ${latest.kind}, not ${p.kind}`)
    }
    if (latest && latest.sha256 === sha256) {
      l.info({ version: latest.version, sha256 }, 'studio_prompt unchanged, no new version')
      return { name: p.name, version: latest.version, sha256, created: false }
    }
    const version = (latest?.version ?? 0) + 1
    await trx
      .insertInto('studio_prompt')
      .values({
        name: p.name,
        version,
        kind: p.kind,
        content: p.content,
        sha256,
        note: p.note ?? null,
      })
      .execute()
    l.info({ version, sha256, chars: p.content.length }, 'studio_prompt version added')
    return { name: p.name, version, sha256, created: true }
  })
}

function asKind(kind: string): StudioPromptKind {
  return (STUDIO_PROMPT_KINDS as readonly string[]).includes(kind)
    ? (kind as StudioPromptKind)
    : 'task'
}

/** Metadata only: prompt text never travels through a listing. */
export async function listStudioPrompts(db: Database): Promise<StudioPromptMeta[]> {
  const rows = await db
    .selectFrom('studio_prompt')
    .select([
      'id',
      'name',
      'version',
      'kind',
      'sha256',
      'note',
      'created_at',
      (eb) => eb.fn<number>('char_length', ['content']).as('chars'),
    ])
    .orderBy('name')
    .orderBy('version', 'desc')
    .execute()
  return rows.map((r) => ({
    id: r.id,
    name: r.name,
    version: r.version,
    kind: asKind(r.kind),
    sha256: r.sha256,
    note: r.note,
    chars: Number(r.chars),
    createdAt: r.created_at as Date,
  }))
}

export async function getStudioPrompt(
  db: Database,
  name: string,
  version: number,
): Promise<StudioPromptRow | null> {
  const row = await db
    .selectFrom('studio_prompt')
    .select(['id', 'name', 'version', 'kind', 'content', 'sha256', 'note', 'created_at'])
    .where('name', '=', name)
    .where('version', '=', version)
    .executeTakeFirst()
  if (!row) return null
  return {
    id: row.id,
    name: row.name,
    version: row.version,
    kind: asKind(row.kind),
    content: row.content,
    sha256: row.sha256,
    note: row.note,
    createdAt: row.created_at as Date,
  }
}

export const SCRIPT_PROMPT_PREFIX = 'studio.'

/** Names the row whose stored text no longer matches its hash; never the text itself. */
export class ScriptPromptCorruptError extends Error {
  constructor(readonly label: string) {
    super(`script prompt ${label} does not match its sha256`)
    this.name = 'ScriptPromptCorruptError'
  }
}

/**
 * The script pipeline's rows: the latest version of every `studio.*` prompt, by name. Unlike the
 * craft slots they are not pinned by a profile, so a new version takes effect for the next job.
 */
export async function resolveScriptPrompts(db: Database): Promise<Record<string, ResolvedPrompt>> {
  const rows = await db
    .selectFrom('studio_prompt')
    .select(['name', 'version', 'content', 'sha256'])
    .distinctOn('name')
    .where('name', 'like', `${SCRIPT_PROMPT_PREFIX}%`)
    .orderBy('name')
    .orderBy('version', 'desc')
    .execute()
  const out: Record<string, ResolvedPrompt> = {}
  for (const row of rows) {
    if ((await sha256Hex(row.content)) !== row.sha256) {
      throw new ScriptPromptCorruptError(`${row.name}@${row.version}`)
    }
    out[row.name] = {
      name: row.name,
      version: row.version,
      sha256: row.sha256,
      content: row.content,
    }
  }
  return out
}
