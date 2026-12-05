import { sql } from 'kysely'
import type { Database } from '../db/client'
import { llmModelInputSchema, modelPriceSchema, type LlmModelInput } from '../domain/craft-profile'
import type { Logger } from '../lib/logger'

export type LlmModelRow = LlmModelInput & { updatedAt: Date }

const COLUMNS = [
  'id',
  'provider',
  'api_model',
  'base_url',
  'key_env',
  'price',
  'vision',
  'max_output',
  'enabled',
  'updated_at',
] as const

type StoredModel = {
  id: string
  provider: string
  api_model: string
  base_url: string | null
  key_env: string
  price: unknown
  vision: boolean
  max_output: number
  enabled: boolean
  updated_at: Date
}

function toModel(row: StoredModel): LlmModelRow {
  const price = modelPriceSchema.safeParse(row.price)
  if (!price.success) throw new Error(`llm_model ${row.id}: stored price does not parse`)
  const parsed = llmModelInputSchema.safeParse({
    id: row.id,
    provider: row.provider,
    apiModel: row.api_model,
    baseUrl: row.base_url,
    keyEnv: row.key_env,
    price: price.data,
    vision: row.vision,
    maxOutput: row.max_output,
    enabled: row.enabled,
  })
  if (!parsed.success) throw new Error(`llm_model ${row.id}: stored card does not parse`)
  return { ...parsed.data, updatedAt: row.updated_at }
}

export async function listLlmModels(db: Database): Promise<LlmModelRow[]> {
  const rows = await db.selectFrom('llm_model').select(COLUMNS).orderBy('id').execute()
  return rows.map((r) => toModel(r as StoredModel))
}

export async function getLlmModels(db: Database, ids: readonly string[]): Promise<LlmModelRow[]> {
  if (ids.length === 0) return []
  const rows = await db.selectFrom('llm_model').select(COLUMNS).where('id', 'in', ids).execute()
  return rows.map((r) => toModel(r as StoredModel))
}

export async function upsertLlmModel(
  db: Database,
  input: LlmModelInput,
  log: Logger,
): Promise<void> {
  const m = llmModelInputSchema.parse(input)
  const values = {
    provider: m.provider,
    api_model: m.apiModel,
    base_url: m.baseUrl,
    key_env: m.keyEnv,
    price: JSON.stringify(m.price),
    vision: m.vision,
    max_output: m.maxOutput,
    enabled: m.enabled,
  }
  await db
    .insertInto('llm_model')
    .values({ id: m.id, ...values })
    .onConflict((oc) => oc.column('id').doUpdateSet({ ...values, updated_at: sql`now()` }))
    .execute()
  log.info({ model: m.id, provider: m.provider, enabled: m.enabled }, 'llm_model upserted')
}

export async function setLlmModelEnabled(
  db: Database,
  id: string,
  enabled: boolean,
  log: Logger,
): Promise<boolean> {
  const res = await db
    .updateTable('llm_model')
    .set({ enabled, updated_at: sql`now()` })
    .where('id', '=', id)
    .executeTakeFirst()
  const changed = Number(res.numUpdatedRows) > 0
  log.info({ model: id, enabled, changed }, 'llm_model enabled toggled')
  return changed
}
