import { describe, expect, it } from 'vitest'
import { sha256Hex } from '../domain/hash'
import { createLogger } from '../lib/logger'
import { fakeDb } from './fake-db'
import * as repo from './studio-prompt.repo'
import { addStudioPrompt, getStudioPrompt, listStudioPrompts } from './studio-prompt.repo'

const log = createLogger({ app: 'test', level: 'silent' })
const BODY = 'SENTINEL-prompt-body-1'

function scripted(latest: Record<string, unknown> | null) {
  const statements: { sql: string; params: readonly unknown[] }[] = []
  const { db, log: txLog } = fakeDb((sql, params) => {
    statements.push({ sql, params })
    if (sql.startsWith('select')) return latest ? [latest] : []
    if (sql.startsWith('insert')) return [{ id: 'new' }]
    return []
  })
  return { db, statements, txLog }
}

describe('addStudioPrompt', () => {
  it('starts a new name at version 1 and stores the sha256 of the content', async () => {
    const { db, statements } = scripted(null)
    const out = await addStudioPrompt(
      db,
      { name: 'craft.system', kind: 'system', content: BODY },
      log,
    )
    expect(out).toEqual({
      name: 'craft.system',
      version: 1,
      sha256: await sha256Hex(BODY),
      created: true,
    })
    const insert = statements.find((s) => s.sql.startsWith('insert'))!
    expect(insert.params).toContain(1)
    expect(insert.params).toContain(await sha256Hex(BODY))
  })

  it('adds the next version when the content changed', async () => {
    const { db, statements } = scripted({
      version: 3,
      kind: 'system',
      sha256: await sha256Hex('older body'),
    })
    const out = await addStudioPrompt(
      db,
      { name: 'craft.system', kind: 'system', content: BODY },
      log,
    )
    expect(out.version).toBe(4)
    expect(out.created).toBe(true)
    expect(statements.some((s) => s.sql.startsWith('insert'))).toBe(true)
  })

  it('does not duplicate content identical to the latest version', async () => {
    const sha = await sha256Hex(BODY)
    const { db, statements } = scripted({ version: 3, kind: 'system', sha256: sha })
    const out = await addStudioPrompt(
      db,
      { name: 'craft.system', kind: 'system', content: BODY },
      log,
    )
    expect(out).toEqual({ name: 'craft.system', version: 3, sha256: sha, created: false })
    expect(statements.some((s) => s.sql.startsWith('insert'))).toBe(false)
  })

  it('checks and inserts inside one transaction', async () => {
    const { db, txLog } = scripted(null)
    await addStudioPrompt(db, { name: 'craft.system', kind: 'system', content: BODY }, log)
    expect(txLog[0]).toBe('begin')
    expect(txLog.at(-1)).toBe('commit')
  })

  it('refuses to change the kind of an existing name', async () => {
    const { db } = scripted({ version: 1, kind: 'guide', sha256: 'x' })
    await expect(
      addStudioPrompt(db, { name: 'craft.guide', kind: 'task', content: BODY }, log),
    ).rejects.toThrow(/kind/)
  })

  it('validates name, kind and content', async () => {
    const { db } = scripted(null)
    await expect(
      addStudioPrompt(db, { name: 'Bad Name', kind: 'task', content: BODY }, log),
    ).rejects.toThrow()
    await expect(
      addStudioPrompt(db, { name: 'craft.x', kind: 'other' as never, content: BODY }, log),
    ).rejects.toThrow()
    await expect(
      addStudioPrompt(db, { name: 'craft.x', kind: 'task', content: '  ' }, log),
    ).rejects.toThrow()
  })

  it('never writes prompt text to the logs', async () => {
    const lines: string[] = []
    const capture = createLogger({ app: 'test', level: 'trace' })
    const sink = {
      ...capture,
      child: () => sink,
      info: (...a: unknown[]) => lines.push(JSON.stringify(a)),
      warn: (...a: unknown[]) => lines.push(JSON.stringify(a)),
      debug: (...a: unknown[]) => lines.push(JSON.stringify(a)),
    } as unknown as typeof log
    const { db } = scripted(null)
    await addStudioPrompt(db, { name: 'craft.system', kind: 'system', content: BODY }, sink)
    expect(lines.length).toBeGreaterThan(0)
    expect(lines.join('\n')).not.toContain('SENTINEL')
  })
})

describe('reads', () => {
  it('lists metadata without the content column', async () => {
    const { db, statements } = scripted({
      id: 'p1',
      name: 'craft.system',
      version: 1,
      kind: 'system',
      sha256: 'a'.repeat(64),
      note: null,
      chars: 12,
      created_at: new Date('2026-12-05T00:00:00Z'),
    })
    const rows = await listStudioPrompts(db)
    expect(rows[0]).toMatchObject({ name: 'craft.system', version: 1, chars: 12 })
    expect(statements[0]!.sql).not.toMatch(/(^|[ ,])"content"/)
    expect(JSON.stringify(rows)).not.toContain('content')
  })

  it('reads one version with its content', async () => {
    const { db } = scripted({
      id: 'p1',
      name: 'craft.system',
      version: 2,
      kind: 'system',
      content: BODY,
      sha256: 'a'.repeat(64),
      note: null,
      created_at: new Date('2026-12-05T00:00:00Z'),
    })
    expect((await getStudioPrompt(db, 'craft.system', 2))?.content).toBe(BODY)
  })
})

describe('immutability', () => {
  it('exports no way to edit or delete a version', () => {
    const names = Object.keys(repo)
    expect(names.filter((n) => /update|delete|remove|edit|set|upsert/i.test(n))).toEqual([])
  })
})
