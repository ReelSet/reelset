import { describe, expect, it } from 'vitest'
import { createLogger } from '../lib/logger'
import { fakeDb } from './fake-db'
import { getLlmModels, listLlmModels, setLlmModelEnabled, upsertLlmModel } from './llm-model.repo'

const log = createLogger({ app: 'test', level: 'silent' })

const row = {
  id: 'deepseek-flash',
  provider: 'anthropic',
  api_model: 'deepseek-v4-flash',
  base_url: 'https://api.deepseek.com/anthropic',
  key_env: 'DEEPSEEK_API_KEY',
  price: { input: 0.15, output: 0.6, cacheRead: 0.003, cacheWrite: 0.15 },
  vision: false,
  max_output: 64000,
  enabled: true,
  updated_at: new Date('2026-12-05T00:00:00Z'),
}

describe('llm model repo', () => {
  it('maps rows to camel-case cards and parses the price json', async () => {
    const { db } = fakeDb(() => [row])
    const [model] = await listLlmModels(db)
    expect(model).toMatchObject({
      id: 'deepseek-flash',
      apiModel: 'deepseek-v4-flash',
      keyEnv: 'DEEPSEEK_API_KEY',
      maxOutput: 64000,
      vision: false,
      enabled: true,
    })
    expect(model!.price.output).toBe(0.6)
  })

  it('returns no rows for an empty id list without querying', async () => {
    const { db, log: txLog } = fakeDb(() => [row])
    expect(await getLlmModels(db, [])).toEqual([])
    expect(txLog).toEqual([])
  })

  it('looks models up by id', async () => {
    const { db } = fakeDb((sql, params) => {
      expect(sql).toMatch(/"id" in/)
      expect(params).toEqual(['deepseek-flash'])
      return [row]
    })
    expect(await getLlmModels(db, ['deepseek-flash'])).toHaveLength(1)
  })

  it('refuses a stored price that no longer parses', async () => {
    const { db } = fakeDb(() => [{ ...row, price: { input: 'free' } }])
    await expect(listLlmModels(db)).rejects.toThrow(/deepseek-flash/)
  })

  it('upserts a validated card keyed by id', async () => {
    const statements: { sql: string; params: readonly unknown[] }[] = []
    const { db } = fakeDb((sql, params) => {
      statements.push({ sql, params })
      return []
    })
    await upsertLlmModel(
      db,
      {
        id: 'deepseek-flash',
        provider: 'anthropic',
        apiModel: 'deepseek-v4-flash',
        baseUrl: null,
        keyEnv: 'DEEPSEEK_API_KEY',
        price: { input: 0.15, output: 0.6, cacheRead: 0.003, cacheWrite: 0.15 },
        vision: false,
        maxOutput: 64000,
        enabled: true,
      },
      log,
    )
    expect(statements[0]!.sql).toMatch(/insert into "llm_model"/)
    expect(statements[0]!.sql).toMatch(/on conflict \("id"\) do update/)
    await expect(
      upsertLlmModel(db, { id: 'x', keyEnv: 'sk-live-123' } as never, log),
    ).rejects.toThrow()
  })

  it('toggles enabled', async () => {
    const statements: string[] = []
    const { db } = fakeDb((sql) => {
      statements.push(sql)
      return [{ id: 'deepseek-flash' }]
    })
    expect(await setLlmModelEnabled(db, 'deepseek-flash', false, log)).toBe(true)
    expect(statements[0]).toMatch(/update "llm_model" set "enabled"/)
  })
})
