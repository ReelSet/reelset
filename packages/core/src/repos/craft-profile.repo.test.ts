import { Writable } from 'node:stream'
import pino from 'pino'
import { describe, expect, it } from 'vitest'
import { craftProfileFixture } from '../domain/craft-profile.fixtures'
import {
  CRAFT_OPTIONAL_PROMPT_SLOTS,
  CRAFT_PROMPT_SLOTS,
  parsePromptPin,
  promptSetHash,
} from '../domain/craft-profile'
import { sha256Hex } from '../domain/hash'
import { createLogger } from '../lib/logger'
import {
  CraftProfileError,
  activateCraftProfile,
  createCraftProfileDraft,
  resolveCraftProfile,
} from './craft-profile.repo'
import { fakeDb } from './fake-db'

const silent = createLogger({ app: 'test', level: 'silent' })
const SENTINEL = 'SENTINEL-do-not-log-this-prompt'

const SLOT_KIND: Record<string, string> = {
  system: 'system',
  guide: 'guide',
  examples: 'example',
}

type World = {
  profile: Record<string, unknown> | null
  models: Record<string, unknown>[]
  prompts: Record<string, unknown>[]
  scriptPrompts: Record<string, unknown>[]
}

async function scriptRow(name: string, version: number, text = `${SENTINEL} ${name}`) {
  return { name, version, kind: 'task', content: text, sha256: await sha256Hex(text) }
}

async function world(over: Partial<World> = {}, config = craftProfileFixture()): Promise<World> {
  const prompts = await Promise.all(
    [...CRAFT_PROMPT_SLOTS, ...CRAFT_OPTIONAL_PROMPT_SLOTS].map(async (slot) => {
      const { name, version } = parsePromptPin(config.prompts[slot])
      const content = `${SENTINEL} ${slot}`
      return {
        name,
        version,
        kind: SLOT_KIND[slot] ?? 'task',
        content,
        sha256: await sha256Hex(content),
      }
    }),
  )
  const base = (id: string, vision: boolean, enabled = true) => ({
    id,
    provider: 'anthropic',
    api_model: `${id}-api`,
    base_url: null,
    key_env: 'SOME_KEY',
    price: { input: 1, output: 2, cacheRead: 0.1, cacheWrite: 1 },
    vision,
    max_output: 64000,
    enabled,
    updated_at: new Date('2026-12-05T00:00:00Z'),
  })
  return {
    profile: { id: 'cp1', name: 'craft-ds', version: 1, status: 'active', config },
    models: [base('deepseek-flash', false), base('claude-haiku-5-5', true)],
    prompts,
    scriptPrompts: [await scriptRow('studio.plan.tail', 2), await scriptRow('studio.hook.task', 1)],
    ...over,
  }
}

function dbFor(w: World) {
  return fakeDb((sql) => {
    if (sql.includes('from "craft_profile"')) return w.profile ? [w.profile] : []
    if (sql.includes('from "llm_model"')) return w.models
    if (sql.includes('from "studio_prompt"')) {
      return sql.includes('like') ? w.scriptPrompts : w.prompts
    }
    throw new Error(`unexpected statement: ${sql}`)
  }).db
}

async function reasonOf(promise: Promise<unknown>): Promise<CraftProfileError> {
  try {
    await promise
  } catch (err) {
    expect(err).toBeInstanceOf(CraftProfileError)
    return err as CraftProfileError
  }
  throw new Error('expected a CraftProfileError')
}

describe('resolveCraftProfile', () => {
  it('returns the profile, its model cards, the pinned prompts and a prompt-set hash', async () => {
    const w = await world()
    const out = await resolveCraftProfile(dbFor(w), 'craft-ds', silent)
    expect(out.name).toBe('craft-ds')
    expect(out.version).toBe(1)
    expect(Object.keys(out.models).sort()).toEqual(['claude-haiku-5-5', 'deepseek-flash'])
    expect(out.models['deepseek-flash']).toMatchObject({
      apiModel: 'deepseek-flash-api',
      keyEnv: 'SOME_KEY',
    })
    expect(Object.keys(out.prompts).sort()).toEqual(
      [...CRAFT_PROMPT_SLOTS, ...CRAFT_OPTIONAL_PROMPT_SLOTS].sort(),
    )
    expect(out.prompts.system).toMatchObject({ name: 'craft.system', version: 1 })
    expect(out.prompts.system.content).toContain(SENTINEL)
    expect(out.promptSetHash).toBe(await promptSetHash({ ...out.prompts, ...out.scriptPrompts }))
  })

  it('resolves the script pipeline rows by name, and the hash moves when one of them does', async () => {
    const w = await world()
    const out = await resolveCraftProfile(dbFor(w), 'craft-ds', silent)
    expect(Object.keys(out.scriptPrompts).sort()).toEqual(['studio.hook.task', 'studio.plan.tail'])
    expect(out.scriptPrompts['studio.plan.tail']).toMatchObject({ version: 2 })
    expect(out.scriptPrompts['studio.plan.tail']!.content).toContain(SENTINEL)

    const bumped = await world({
      scriptPrompts: [
        await scriptRow('studio.plan.tail', 3),
        await scriptRow('studio.hook.task', 1),
      ],
    })
    const next = await resolveCraftProfile(dbFor(bumped), 'craft-ds', silent)
    expect(next.promptSetHash).not.toBe(out.promptSetHash)
  })

  it('asks the database for the latest version of every studio.* row only', async () => {
    const { db, log } = fakeDb((sql) => {
      if (sql.includes('from "studio_prompt"')) return []
      return []
    })
    const { resolveScriptPrompts } = await import('./studio-prompt.repo')
    await resolveScriptPrompts(db)
    const statement = log.find((s) => s.includes('from "studio_prompt"'))!
    expect(statement).toContain('distinct on ("name")')
    expect(statement).toContain('like')
    expect(statement).toMatch(/order by "name", "version" desc/)
  })

  it('fails with prompt_corrupt for a script row whose text no longer matches its hash', async () => {
    const w = await world()
    w.scriptPrompts = [{ ...(await scriptRow('studio.plan.tail', 2)), content: 'tampered' }]
    const err = await reasonOf(resolveCraftProfile(dbFor(w), 'craft-ds', silent))
    expect(err.reason).toBe('prompt_corrupt')
    expect(err.message).toContain('studio.plan.tail@2')
    expect(err.message).not.toContain('tampered')
  })

  it('resolves the author slots at the version the profile pins', async () => {
    const config = craftProfileFixture() as unknown as { prompts: Record<string, string> }
    config.prompts['reelContext'] = 'craft.reelContext@3'
    const w = await world({}, config as never)
    const out = await resolveCraftProfile(dbFor(w), 'craft-ds', silent)
    expect(out.prompts.reelContext).toMatchObject({ name: 'craft.reelContext', version: 3 })
    expect(out.prompts.planFeedbackInvalid).toMatchObject({
      name: 'craft.planFeedback.invalid',
      version: 1,
    })
    expect(out.promptSetHash).toBe(await promptSetHash({ ...out.prompts, ...out.scriptPrompts }))
  })

  it('fails with prompt_missing for an author slot whose version is absent', async () => {
    const w = await world()
    w.prompts = w.prompts.filter((p) => p['name'] !== 'craft.planFeedback.invalid')
    const err = await reasonOf(resolveCraftProfile(dbFor(w), 'craft-ds', silent))
    expect(err.reason).toBe('prompt_missing')
    expect(err.message).toContain('planFeedbackInvalid')
  })

  it('fails with profile_missing when no active version exists', async () => {
    const err = await reasonOf(
      resolveCraftProfile(dbFor(await world({ profile: null })), 'craft-ds', silent),
    )
    expect(err.reason).toBe('profile_missing')
    expect(err.message).toContain('craft-ds')
  })

  it('fails with profile_invalid for a stored config that no longer parses, naming the path', async () => {
    const w = await world()
    w.profile = { ...w.profile!, config: { ...craftProfileFixture(), surprise: SENTINEL } }
    const err = await reasonOf(resolveCraftProfile(dbFor(w), 'craft-ds', silent))
    expect(err.reason).toBe('profile_invalid')
    expect(err.message).not.toContain(SENTINEL)
  })

  it('fails with kit_unsupported for a kit version the engine does not know', async () => {
    const cfg = craftProfileFixture()
    cfg.kit.version = 7
    const err = await reasonOf(resolveCraftProfile(dbFor(await world({}, cfg)), 'craft-ds', silent))
    expect(err.reason).toBe('kit_unsupported')
    expect(err.message).toContain('7')
  })

  it('fails with model_missing, naming the role and model', async () => {
    const w = await world()
    w.models = w.models.filter((m) => m['id'] !== 'deepseek-flash')
    const err = await reasonOf(resolveCraftProfile(dbFor(w), 'craft-ds', silent))
    expect(err.reason).toBe('model_missing')
    expect(err.message).toContain('deepseek-flash')
    expect(err.message).toContain('planner')
  })

  it('fails with model_disabled', async () => {
    const w = await world()
    w.models = w.models.map((m) => (m['id'] === 'claude-haiku-5-5' ? { ...m, enabled: false } : m))
    const err = await reasonOf(resolveCraftProfile(dbFor(w), 'craft-ds', silent))
    expect(err.reason).toBe('model_disabled')
    expect(err.message).toContain('claude-haiku-5-5')
  })

  it('fails with model_not_vision when a model without vision sits in a vision role', async () => {
    const cfg = craftProfileFixture()
    cfg.roles.imageCaption = { model: 'deepseek-flash', maxTokens: 1000 }
    const err = await reasonOf(resolveCraftProfile(dbFor(await world({}, cfg)), 'craft-ds', silent))
    expect(err.reason).toBe('model_not_vision')
    expect(err.message).toContain('imageCaption')
  })

  it('treats the reviewer as a vision role too', async () => {
    const cfg = craftProfileFixture()
    cfg.roles.reviewer = { model: 'deepseek-flash', maxTokens: 4000 }
    const err = await reasonOf(resolveCraftProfile(dbFor(await world({}, cfg)), 'craft-ds', silent))
    expect(err.reason).toBe('model_not_vision')
    expect(err.message).toContain('reviewer')
  })

  it('fails with prompt_missing, naming the slot and pin but never text', async () => {
    const w = await world()
    w.prompts = w.prompts.filter((p) => p['name'] !== 'craft.fixTask')
    const err = await reasonOf(resolveCraftProfile(dbFor(w), 'craft-ds', silent))
    expect(err.reason).toBe('prompt_missing')
    expect(err.message).toContain('fixTask')
    expect(err.message).toContain('craft.fixTask@1')
    expect(err.message).not.toContain(SENTINEL)
  })

  it('fails with prompt_corrupt when stored content no longer matches its sha256', async () => {
    const w = await world()
    w.prompts = w.prompts.map((p) =>
      p['name'] === 'craft.guide' ? { ...p, content: 'edited in place' } : p,
    )
    const err = await reasonOf(resolveCraftProfile(dbFor(w), 'craft-ds', silent))
    expect(err.reason).toBe('prompt_corrupt')
    expect(err.message).not.toContain('edited in place')
  })

  it('fails with prompt_kind_mismatch when a slot points at the wrong kind of prompt', async () => {
    const w = await world()
    w.prompts = w.prompts.map((p) => (p['name'] === 'craft.guide' ? { ...p, kind: 'task' } : p))
    const err = await reasonOf(resolveCraftProfile(dbFor(w), 'craft-ds', silent))
    expect(err.reason).toBe('prompt_kind_mismatch')
  })

  it('never logs prompt text, on success or failure', async () => {
    const chunks: string[] = []
    const stream = new Writable({
      write(chunk, _enc, cb) {
        chunks.push(String(chunk))
        cb()
      },
    })
    const log = pino({ level: 'trace' }, stream)

    await resolveCraftProfile(dbFor(await world()), 'craft-ds', log)
    const w = await world()
    w.prompts = w.prompts.filter((p) => p['name'] !== 'craft.fixTask')
    await reasonOf(resolveCraftProfile(dbFor(w), 'craft-ds', log))

    const out = chunks.join('')
    expect(out).toContain('craft-ds')
    expect(out).not.toContain('SENTINEL')
  })
})

describe('createCraftProfileDraft', () => {
  it('validates the config and inserts the next version as a draft', async () => {
    const statements: { sql: string; params: readonly unknown[] }[] = []
    const { db } = fakeDb((sql, params) => {
      statements.push({ sql, params })
      return sql.startsWith('insert') ? [{ id: 'cp2', version: 2 }] : []
    })
    const out = await createCraftProfileDraft(db, 'craft-ds', craftProfileFixture(), silent)
    expect(out).toEqual({ id: 'cp2', name: 'craft-ds', version: 2 })
    const insert = statements.find((s) => s.sql.startsWith('insert'))!
    expect(insert.sql).toMatch(/max\(/)
    expect(insert.params).toContain('draft')
  })

  it('rejects a config with unknown keys before touching the database', async () => {
    const { db, log } = fakeDb(() => [])
    await expect(
      createCraftProfileDraft(
        db,
        'craft-ds',
        { ...craftProfileFixture(), extra: 1 } as never,
        silent,
      ),
    ).rejects.toThrow()
    expect(log).toEqual([])
  })
})

describe('activateCraftProfile', () => {
  function scripted(target: Record<string, unknown> | null) {
    const statements: string[] = []
    const { db, log } = fakeDb((sql, params) => {
      statements.push(params.includes('archived') ? `${sql} /archived/` : sql)
      if (sql.startsWith('select')) return target ? [target] : []
      if (sql.startsWith('update') && params.includes('archived')) return [{ version: 1 }]
      return [{ id: 'cp2' }]
    })
    return { db, log, statements }
  }

  it('archives the previously active version and activates the target in one transaction', async () => {
    const { db, log, statements } = scripted({ id: 'cp2', status: 'draft' })
    const out = await activateCraftProfile(db, 'craft-ds', 2, silent)
    expect(out).toEqual({ activated: true, archivedVersions: [1] })
    expect(log[0]).toBe('begin')
    expect(log.at(-1)).toBe('commit')
    const archive = statements.findIndex((s) => s.startsWith('update') && s.includes('/archived/'))
    const activate = statements.findIndex(
      (s) => s.startsWith('update') && s.includes('"activated_at"'),
    )
    expect(archive).toBeGreaterThan(-1)
    expect(activate).toBeGreaterThan(archive)
  })

  it('does nothing when the target is already active', async () => {
    const { db, statements } = scripted({ id: 'cp2', status: 'active' })
    expect(await activateCraftProfile(db, 'craft-ds', 2, silent)).toEqual({
      activated: false,
      archivedVersions: [],
    })
    expect(statements.some((s) => s.startsWith('update'))).toBe(false)
  })

  it('rolls back and names the problem when the version does not exist', async () => {
    const { db, log } = scripted(null)
    const err = await reasonOf(activateCraftProfile(db, 'craft-ds', 9, silent))
    expect(err.reason).toBe('profile_missing')
    expect(log).toContain('rollback')
    expect(log).not.toContain('commit')
  })
})
