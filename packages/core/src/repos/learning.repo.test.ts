import { describe, expect, it } from 'vitest'
import { sha256Hex } from '../domain/hash'
import { createLogger } from '../lib/logger'
import { fakeDb } from './fake-db'
import { decideSuggestion, insertSuggestions, rollbackSuggestion } from './learning.repo'

const log = createLogger({ app: 'test', level: 'silent' })
const PROPOSED = 'SENTINEL-proposed-text'
const BASE_TEXT = 'SENTINEL-base-text'

type Script = {
  suggestion: Record<string, unknown> | null
  latestVersion: number
  baseContent?: string
}

function scripted(s: Script) {
  const statements: { sql: string; params: readonly unknown[] }[] = []
  const { db } = fakeDb((sql, params) => {
    statements.push({ sql, params })
    if (sql.includes('from "prompt_suggestion"')) return s.suggestion ? [s.suggestion] : []
    if (sql.startsWith('select') && sql.includes('"studio_prompt"')) {
      if (sql.includes('"content"'))
        return [{ content: s.baseContent ?? BASE_TEXT, kind: 'system' }]
      return [{ version: s.latestVersion, kind: 'system', sha256: 'x'.repeat(64) }]
    }
    if (sql.startsWith('insert')) return [{ id: 'new' }]
    return []
  })
  return { db, statements }
}

const pending = {
  id: 's1',
  prompt_name: 'studio.complex.hooks.system',
  base_version: 2,
  content: PROPOSED,
  status: 'pending',
  applied_version: null,
}

describe('decideSuggestion', () => {
  it('approve appends a prompt version and marks approved', async () => {
    const { db, statements } = scripted({ suggestion: pending, latestVersion: 2 })
    const out = await decideSuggestion(db, { id: 's1', decision: 'approve', by: 'admin@x' }, log)
    expect(out.ok).toBe(true)
    const insert = statements.find((s) => s.sql.startsWith('insert into "studio_prompt"'))!
    expect(insert.params).toContain(3)
    expect(insert.params).toContain(PROPOSED)
    expect(insert.params).toContain('learning suggestion s1')
    const update = statements.find((s) => s.sql.startsWith('update "prompt_suggestion"'))!
    expect(update.params).toContain('approved')
    expect(update.params).toContain(3)
  })

  it('approve when a newer version exists marks stale and adds nothing', async () => {
    const { db, statements } = scripted({ suggestion: pending, latestVersion: 3 })
    const out = await decideSuggestion(db, { id: 's1', decision: 'approve', by: 'admin@x' }, log)
    expect(out).toEqual({ ok: false, message: 'stale: run the analysis again' })
    expect(statements.some((s) => s.sql.startsWith('insert into "studio_prompt"'))).toBe(false)
    const update = statements.find((s) => s.sql.startsWith('update "prompt_suggestion"'))!
    expect(update.params).toContain('stale')
  })

  it('reject changes no prompt', async () => {
    const { db, statements } = scripted({ suggestion: pending, latestVersion: 2 })
    const out = await decideSuggestion(db, { id: 's1', decision: 'reject', by: 'admin@x' }, log)
    expect(out.ok).toBe(true)
    expect(statements.some((s) => s.sql.startsWith('insert into "studio_prompt"'))).toBe(false)
    const update = statements.find((s) => s.sql.startsWith('update "prompt_suggestion"'))!
    expect(update.params).toContain('rejected')
  })

  it('refuses a suggestion that is no longer pending', async () => {
    const { db } = scripted({ suggestion: { ...pending, status: 'rejected' }, latestVersion: 2 })
    const out = await decideSuggestion(db, { id: 's1', decision: 'approve', by: 'a' }, log)
    expect(out).toEqual({ ok: false, message: 'already rejected' })
  })
})

describe('rollbackSuggestion', () => {
  const approved = { ...pending, status: 'approved', applied_version: 3 }

  it('appends the base text as a new version', async () => {
    const { db, statements } = scripted({ suggestion: approved, latestVersion: 3 })
    const out = await rollbackSuggestion(db, { id: 's1', by: 'admin@x' }, log)
    expect(out.ok).toBe(true)
    const insert = statements.find((s) => s.sql.startsWith('insert into "studio_prompt"'))!
    expect(insert.params).toContain(4)
    expect(insert.params).toContain(BASE_TEXT)
    const update = statements.find((s) => s.sql.startsWith('update "prompt_suggestion"'))!
    expect(update.params).toContain(4)
  })

  it('is refused after a newer version', async () => {
    const { db, statements } = scripted({ suggestion: approved, latestVersion: 4 })
    const out = await rollbackSuggestion(db, { id: 's1', by: 'admin@x' }, log)
    expect(out.ok).toBe(false)
    expect(statements.some((s) => s.sql.startsWith('insert into "studio_prompt"'))).toBe(false)
  })
})

describe('insertSuggestions', () => {
  it('stores the sha256 of each proposed text', async () => {
    const { db, statements } = scripted({ suggestion: null, latestVersion: 1 })
    await insertSuggestions(db, 'r1', [
      {
        promptName: 'studio.kind.repo',
        baseVersion: 1,
        baseSha256: 'b'.repeat(64),
        content: PROPOSED,
        why: 'top repo reels open on what it does',
        patternRefs: [0],
      },
    ])
    const insert = statements.find((s) => s.sql.startsWith('insert into "prompt_suggestion"'))!
    expect(insert.params).toContain(await sha256Hex(PROPOSED))
    expect(insert.params).toContain('r1')
  })
})
