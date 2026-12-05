import { createLogger, CraftProfileError } from '@reelset/core'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { scriptedDb } from './scripted-db'

const log = createLogger({ app: 'test', level: 'silent' })
const ITEM = '0b5d2f3e-6a1c-4e0b-9a55-1c2d3e4f5a6b'
const SENTINEL = 'SENTINEL-PROMPT-TEXT-DO-NOT-LEAK'

const core = vi.hoisted(() => ({
  getSetting: vi.fn(),
  setSetting: vi.fn(),
  resolveCraftProfile: vi.fn(),
  activateCraftProfile: vi.fn(),
  listCraftProfiles: vi.fn(),
  listLlmModels: vi.fn(),
  setLlmModelEnabled: vi.fn(),
  listStudioPrompts: vi.fn(),
}))

vi.mock('@reelset/core', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@reelset/core')>()),
  ...core,
}))

const craft = await import('./craft')

const date = new Date('2026-12-05T10:00:00Z')
const profile = (
  name: string,
  version: number,
  status: 'draft' | 'active' | 'archived',
  activatedAt: Date | null = null,
) => ({ id: `${name}-${version}`, name, version, status, createdAt: date, activatedAt })

beforeEach(() => {
  vi.clearAllMocks()
  core.getSetting.mockResolvedValue('craft-ds')
  core.resolveCraftProfile.mockResolvedValue({ name: 'craft-ds', version: 2 })
  core.activateCraftProfile.mockResolvedValue({ activated: true, archivedVersions: [1] })
  core.setLlmModelEnabled.mockResolvedValue(true)
})

describe('saveCraftSetting: reel_pipeline', () => {
  it('accepts only registry ids', async () => {
    const { db } = scriptedDb(() => [])
    const bad = await craft.saveCraftSetting(db, { name: 'reelPipeline', raw: 'turbo' }, log)
    expect(bad.ok).toBe(false)
    expect(core.setSetting).not.toHaveBeenCalled()

    const classic = await craft.saveCraftSetting(db, { name: 'reelPipeline', raw: 'classic' }, log)
    expect(classic.ok).toBe(true)
    expect(core.setSetting).toHaveBeenCalledWith(
      db,
      expect.objectContaining({ key: 'reel_pipeline' }),
      'classic',
      expect.anything(),
    )
  })

  it('does not resolve a profile to go back to classic', async () => {
    core.resolveCraftProfile.mockRejectedValue(new CraftProfileError('profile_missing', 'x'))
    const { db } = scriptedDb(() => [])
    const res = await craft.saveCraftSetting(db, { name: 'reelPipeline', raw: 'classic' }, log)
    expect(res.ok).toBe(true)
    expect(core.resolveCraftProfile).not.toHaveBeenCalled()
  })

  it('refuses studio-craft while the profile does not resolve, naming the reason', async () => {
    core.resolveCraftProfile.mockRejectedValue(
      new CraftProfileError('model_disabled', 'deepseek-flash for role writer'),
    )
    const { db } = scriptedDb(() => [])
    const res = await craft.saveCraftSetting(db, { name: 'reelPipeline', raw: 'studio-craft' }, log)
    expect(res.ok).toBe(false)
    expect(res.message).toContain('model_disabled')
    expect(core.setSetting).not.toHaveBeenCalled()
  })

  it('saves studio-craft when the profile resolves', async () => {
    const { db } = scriptedDb(() => [])
    const res = await craft.saveCraftSetting(db, { name: 'reelPipeline', raw: 'studio-craft' }, log)
    expect(res.ok).toBe(true)
    expect(core.resolveCraftProfile).toHaveBeenCalledWith(db, 'craft-ds', expect.anything())
    expect(core.setSetting).toHaveBeenCalledOnce()
  })
})

describe('saveCraftSetting: profile name and cap', () => {
  it('validates the profile name shape and that it resolves', async () => {
    const { db } = scriptedDb(() => [])
    const shape = await craft.saveCraftSetting(
      db,
      { name: 'craftProfileName', raw: 'Bad Name' },
      log,
    )
    expect(shape.ok).toBe(false)

    core.resolveCraftProfile.mockRejectedValue(
      new CraftProfileError('profile_missing', 'x has no active version'),
    )
    const missing = await craft.saveCraftSetting(db, { name: 'craftProfileName', raw: 'x' }, log)
    expect(missing.ok).toBe(false)
    expect(missing.message).toContain('profile_missing')

    core.resolveCraftProfile.mockResolvedValue({ name: 'craft-news', version: 1 })
    const ok = await craft.saveCraftSetting(
      db,
      { name: 'craftProfileName', raw: 'craft-news' },
      log,
    )
    expect(ok.ok).toBe(true)
    expect(core.setSetting).toHaveBeenCalledWith(
      db,
      expect.objectContaining({ key: 'craft_profile_name' }),
      'craft-news',
      expect.anything(),
    )
  })

  it('rethrows unexpected resolve errors instead of reporting a bad profile', async () => {
    core.resolveCraftProfile.mockRejectedValue(new Error('connection reset'))
    const { db } = scriptedDb(() => [])
    await expect(
      craft.saveCraftSetting(db, { name: 'craftProfileName', raw: 'craft-ds' }, log),
    ).rejects.toThrow('connection reset')
  })

  it('takes a positive cap up to the sanity limit', async () => {
    const { db } = scriptedDb(() => [])
    const save = (raw: unknown) =>
      craft.saveCraftSetting(db, { name: 'studioDailySpendCapUsd', raw }, log)
    expect((await save('0')).ok).toBe(false)
    expect((await save('-1')).ok).toBe(false)
    expect((await save('abc')).ok).toBe(false)
    expect((await save('')).ok).toBe(false)
    expect((await save(String(craft.STUDIO_DAILY_CAP_MAX_USD + 1))).ok).toBe(false)
    expect(core.setSetting).not.toHaveBeenCalled()
    expect((await save('3.5')).ok).toBe(true)
    expect(core.setSetting).toHaveBeenCalledWith(
      db,
      expect.objectContaining({ key: 'studio_daily_spend_cap_usd' }),
      3.5,
      expect.anything(),
    )
  })

  it('rejects names that are not craft settings', async () => {
    const { db } = scriptedDb(() => [])
    const res = await craft.saveCraftSetting(db, { name: 'dailyReelCap', raw: '5' }, log)
    expect(res.ok).toBe(false)
    expect(craft.isCraftSettingName('dailyReelCap')).toBe(false)
    expect(craft.isCraftSettingName('reelPipeline')).toBe(true)
  })
})

describe('profiles', () => {
  it('activates a version only after it resolves', async () => {
    const { db } = scriptedDb(() => [])
    const res = await craft.activateProfile(db, { name: 'craft-ds', version: 2 }, log)
    expect(res.ok).toBe(true)
    expect(core.resolveCraftProfile).toHaveBeenCalledWith(db, 'craft-ds', expect.anything(), {
      version: 2,
    })
    expect(core.activateCraftProfile).toHaveBeenCalledWith(db, 'craft-ds', 2, expect.anything())
  })

  it('refuses a broken profile with the named reason and activates nothing', async () => {
    core.resolveCraftProfile.mockRejectedValue(
      new CraftProfileError('prompt_missing', 'system craft-system@4'),
    )
    const { db } = scriptedDb(() => [])
    const res = await craft.activateProfile(db, { name: 'craft-ds', version: 3 }, log)
    expect(res.ok).toBe(false)
    expect(res.message).toContain('prompt_missing')
    expect(res.message).toContain('craft-ds@3')
    expect(core.activateCraftProfile).not.toHaveBeenCalled()
  })

  it('reports an already active version without changing anything', async () => {
    core.activateCraftProfile.mockResolvedValue({ activated: false, archivedVersions: [] })
    const { db } = scriptedDb(() => [])
    const res = await craft.activateProfile(db, { name: 'craft-ds', version: 2 }, log)
    expect(res).toEqual({ ok: true, message: 'craft-ds@2 is already active' })
  })

  it('rejects bad versions', async () => {
    const { db } = scriptedDb(() => [])
    expect((await craft.activateProfile(db, { name: 'craft-ds', version: 0 }, log)).ok).toBe(false)
    expect((await craft.activateProfile(db, { name: 'craft-ds', version: 1.5 }, log)).ok).toBe(
      false,
    )
    expect((await craft.activateProfile(db, { name: 'Bad Name', version: 1 }, log)).ok).toBe(false)
    expect(core.resolveCraftProfile).not.toHaveBeenCalled()
  })

  it('rolls back to the previous archived version below the active one', async () => {
    core.listCraftProfiles.mockResolvedValue([
      profile('craft-ds', 4, 'draft'),
      profile('craft-ds', 3, 'active', date),
      profile('craft-ds', 2, 'archived', date),
      profile('craft-ds', 1, 'archived', date),
    ])
    const { db } = scriptedDb(() => [])
    const res = await craft.rollbackProfile(db, { name: 'craft-ds' }, log)
    expect(res.ok).toBe(true)
    expect(core.activateCraftProfile).toHaveBeenCalledWith(db, 'craft-ds', 2, expect.anything())
  })

  it('does not roll back onto a draft or when no earlier archive exists', async () => {
    const { db } = scriptedDb(() => [])
    core.listCraftProfiles.mockResolvedValue([
      profile('craft-ds', 2, 'active', date),
      profile('craft-ds', 1, 'draft'),
    ])
    expect((await craft.rollbackProfile(db, { name: 'craft-ds' }, log)).ok).toBe(false)
    core.listCraftProfiles.mockResolvedValue([profile('craft-ds', 1, 'archived', date)])
    expect((await craft.rollbackProfile(db, { name: 'craft-ds' }, log)).ok).toBe(false)
    expect(core.activateCraftProfile).not.toHaveBeenCalled()
  })

  it('refuses a rollback whose previous version is broken', async () => {
    core.listCraftProfiles.mockResolvedValue([
      profile('craft-ds', 2, 'active', date),
      profile('craft-ds', 1, 'archived', date),
    ])
    core.resolveCraftProfile.mockRejectedValue(
      new CraftProfileError('model_missing', 'gone for role writer'),
    )
    const { db } = scriptedDb(() => [])
    const res = await craft.rollbackProfile(db, { name: 'craft-ds' }, log)
    expect(res.ok).toBe(false)
    expect(res.message).toContain('model_missing')
    expect(core.activateCraftProfile).not.toHaveBeenCalled()
  })
})

describe('models', () => {
  it('toggles a model and says which active profiles use it when disabling', async () => {
    const { db } = scriptedDb((q) =>
      q.sql.includes('from "craft_profile"')
        ? [
            {
              name: 'craft-ds',
              version: 1,
              config: { roles: { writer: { model: 'deepseek-flash' } } },
            },
            { name: 'craft-news', version: 2, config: { roles: { writer: { model: 'other' } } } },
          ]
        : [],
    )
    const off = await craft.setModelEnabled(db, { id: 'deepseek-flash', enabled: false }, log)
    expect(off.ok).toBe(true)
    expect(off.message).toContain('craft-ds@1')
    expect(off.message).not.toContain('craft-news')
    expect(core.setLlmModelEnabled).toHaveBeenCalledWith(
      db,
      'deepseek-flash',
      false,
      expect.anything(),
    )

    const on = await craft.setModelEnabled(db, { id: 'deepseek-flash', enabled: true }, log)
    expect(on.ok).toBe(true)
  })

  it('reports an unknown model', async () => {
    core.setLlmModelEnabled.mockResolvedValue(false)
    const { db } = scriptedDb(() => [])
    const res = await craft.setModelEnabled(db, { id: 'nope', enabled: true }, log)
    expect(res).toEqual({ ok: false, message: 'Model not found' })
  })
})

describe('craftOverview', () => {
  it('lists settings, profiles with their rollback target, model prices and prompt metadata only', async () => {
    core.getSetting.mockImplementation(
      async (_db: unknown, def: { key: string }) =>
        ({
          reel_pipeline: 'studio-craft',
          craft_profile_name: 'craft-ds',
          studio_daily_spend_cap_usd: 2,
        })[def.key],
    )
    core.listCraftProfiles.mockResolvedValue([
      profile('craft-ds', 2, 'active', date),
      profile('craft-ds', 1, 'archived', date),
    ])
    core.listLlmModels.mockResolvedValue([
      {
        id: 'deepseek-flash',
        provider: 'anthropic',
        apiModel: 'deepseek-v4-flash',
        baseUrl: 'https://example.invalid',
        keyEnv: 'DEEPSEEK_API_KEY',
        price: { input: 0.14, output: 0.28, cacheRead: 0.01, cacheWrite: 0 },
        vision: false,
        maxOutput: 8192,
        enabled: true,
        updatedAt: date,
      },
    ])
    core.listStudioPrompts.mockResolvedValue([
      {
        id: 'p1',
        name: 'craft-system',
        version: 2,
        kind: 'system',
        sha256: 'a'.repeat(64),
        note: SENTINEL,
        chars: 1234,
        content: SENTINEL,
        createdAt: date,
      },
    ])
    const { db } = scriptedDb(() => [])
    const overview = await craft.craftOverview(db, log)
    expect(overview.settings).toEqual({
      reelPipeline: 'studio-craft',
      craftProfileName: 'craft-ds',
      studioDailySpendCapUsd: 2,
    })
    expect(overview.pipelines.map((p) => p.id)).toEqual(['classic', 'studio-craft'])
    expect(overview.profiles[0]).toMatchObject({ version: 2, status: 'active', rollbackTo: 1 })
    expect(overview.profiles[1]).toMatchObject({ version: 1, rollbackTo: null })
    expect(overview.models[0]).toMatchObject({
      id: 'deepseek-flash',
      vision: false,
      price: { input: 0.14, output: 0.28 },
      enabled: true,
    })
    expect(overview.prompts).toEqual([
      {
        name: 'craft-system',
        version: 2,
        kind: 'system',
        sha256: 'a'.repeat(64),
        createdAt: date.toISOString(),
      },
    ])
    const json = JSON.stringify(overview)
    expect(json).not.toContain(SENTINEL)
    expect(json).not.toContain('DEEPSEEK_API_KEY')
  })
})

describe('renderWithVersion', () => {
  const itemRow = (status: string) => (q: { sql: string }) =>
    q.sql.includes('from "item"') ? [{ id: ITEM, status }] : []

  it('enqueues exactly one priority message with the pipeline', async () => {
    const enqueue = vi.fn().mockResolvedValue(undefined)
    const { db } = scriptedDb(itemRow('rendered'))
    const res = await craft.renderWithVersion(
      db,
      enqueue,
      { itemId: ITEM, pipeline: 'studio-craft' },
      log,
    )
    expect(res.ok).toBe(true)
    expect(enqueue).toHaveBeenCalledTimes(1)
    expect(enqueue).toHaveBeenCalledWith({ itemId: ITEM, pipeline: 'studio-craft', priority: true })
  })

  it('refuses an unknown pipeline without touching the queue', async () => {
    const enqueue = vi.fn()
    const { db } = scriptedDb(itemRow('rendered'))
    const res = await craft.renderWithVersion(db, enqueue, { itemId: ITEM, pipeline: 'turbo' }, log)
    expect(res.ok).toBe(false)
    expect(enqueue).not.toHaveBeenCalled()
  })

  it('refuses items that are missing or not ready to render', async () => {
    const enqueue = vi.fn()
    const missing = scriptedDb(() => [])
    expect(
      (
        await craft.renderWithVersion(
          missing.db,
          enqueue,
          { itemId: ITEM, pipeline: 'classic' },
          log,
        )
      ).ok,
    ).toBe(false)
    for (const status of ['found', 'summarized']) {
      const { db } = scriptedDb(itemRow(status))
      const res = await craft.renderWithVersion(
        db,
        enqueue,
        { itemId: ITEM, pipeline: 'classic' },
        log,
      )
      expect(res.ok).toBe(false)
    }
    expect(enqueue).not.toHaveBeenCalled()
  })

  it('refuses studio-craft when the profile does not resolve', async () => {
    core.resolveCraftProfile.mockRejectedValue(
      new CraftProfileError('prompt_missing', 'system x@1'),
    )
    const enqueue = vi.fn()
    const { db } = scriptedDb(itemRow('embedded'))
    const res = await craft.renderWithVersion(
      db,
      enqueue,
      { itemId: ITEM, pipeline: 'studio-craft' },
      log,
    )
    expect(res.ok).toBe(false)
    expect(res.message).toContain('prompt_missing')
    expect(enqueue).not.toHaveBeenCalled()
  })

  it('does not resolve a profile for classic', async () => {
    const enqueue = vi.fn().mockResolvedValue(undefined)
    const { db } = scriptedDb(itemRow('voiced'))
    const res = await craft.renderWithVersion(
      db,
      enqueue,
      { itemId: ITEM, pipeline: 'classic' },
      log,
    )
    expect(res.ok).toBe(true)
    expect(core.resolveCraftProfile).not.toHaveBeenCalled()
    expect(enqueue).toHaveBeenCalledWith({ itemId: ITEM, pipeline: 'classic', priority: true })
  })

  describe('on an item whose craft attempts already failed', () => {
    const failedItem = (hasRender = true) =>
      scriptedDb((q) => {
        if (q.sql.includes('from "item"')) return [{ id: ITEM, status: 'failed' }]
        if (q.sql.includes('from "render"')) return hasRender ? [{ id: 'r1' }] : []
        if (q.sql.startsWith('update "item"')) return { affected: 1 }
        return []
      })

    it('moves the item back to embedded and queues a craft render, not a classic one', async () => {
      const enqueue = vi.fn().mockResolvedValue(undefined)
      const { db, queries } = failedItem()
      const res = await craft.renderWithVersion(
        db,
        enqueue,
        { itemId: ITEM, pipeline: 'studio-craft' },
        log,
      )
      expect(res.ok).toBe(true)
      expect(enqueue).toHaveBeenCalledTimes(1)
      expect(enqueue).toHaveBeenCalledWith({
        itemId: ITEM,
        pipeline: 'studio-craft',
        priority: true,
      })
      const statusUpdate = queries.find(
        (q) => q.sql.startsWith('update "item"') && q.sql.includes('"status"'),
      )!
      expect(statusUpdate.parameters).toEqual(expect.arrayContaining(['embedded', 'failed']))
      const claim = queries.filter((q) => q.sql.startsWith('update "item"')).at(-1)!
      expect(claim.sql).toContain('"queued_at"')
      expect(claim.sql).toContain('"attempts"')
      expect(queries.some((q) => q.sql.includes('into "item_event"'))).toBe(true)
    })

    it('queues the same message whatever the version, classic included', async () => {
      const enqueue = vi.fn().mockResolvedValue(undefined)
      const { db } = failedItem()
      const res = await craft.renderWithVersion(
        db,
        enqueue,
        { itemId: ITEM, pipeline: 'classic' },
        log,
      )
      expect(res.ok).toBe(true)
      expect(enqueue).toHaveBeenCalledWith({ itemId: ITEM, pipeline: 'classic', priority: true })
    })

    it('refuses a failed item that never reached rendering', async () => {
      const enqueue = vi.fn()
      const { db, queries } = failedItem(false)
      const res = await craft.renderWithVersion(
        db,
        enqueue,
        { itemId: ITEM, pipeline: 'studio-craft' },
        log,
      )
      expect(res.ok).toBe(false)
      expect(enqueue).not.toHaveBeenCalled()
      expect(queries.some((q) => q.sql.startsWith('update "item"'))).toBe(false)
    })

    it('does not touch the item when the profile does not resolve or there is no queue', async () => {
      core.resolveCraftProfile.mockRejectedValue(new CraftProfileError('model_missing', 'x'))
      const first = failedItem()
      const bad = await craft.renderWithVersion(
        first.db,
        vi.fn(),
        { itemId: ITEM, pipeline: 'studio-craft' },
        log,
      )
      expect(bad.ok).toBe(false)
      expect(first.queries.some((q) => q.sql.startsWith('update "item"'))).toBe(false)
      const second = failedItem()
      const none = await craft.renderWithVersion(
        second.db,
        null,
        { itemId: ITEM, pipeline: 'classic' },
        log,
      )
      expect(none.ok).toBe(false)
      expect(second.queries.some((q) => q.sql.startsWith('update "item"'))).toBe(false)
    })

    it('hands the item back to the reconciler when the queue is down', async () => {
      const { db, queries } = failedItem()
      const res = await craft.renderWithVersion(
        db,
        vi.fn().mockRejectedValue(new Error('queue api answered 500')),
        { itemId: ITEM, pipeline: 'studio-craft' },
        log,
      )
      expect(res.ok).toBe(false)
      expect(res.message).toContain('reconciler')
      const release = queries.filter((q) => q.sql.startsWith('update "item"')).at(-1)!
      expect(release.sql).toContain('"queued_at"')
      expect(release.parameters).toContain(null)
    })

    it('says so when the item stopped being failed in the meantime', async () => {
      const enqueue = vi.fn()
      const { db } = scriptedDb((q) => {
        if (q.sql.includes('from "item"')) return [{ id: ITEM, status: 'failed' }]
        if (q.sql.includes('from "render"')) return [{ id: 'r1' }]
        if (q.sql.startsWith('update "item"')) return { affected: 0 }
        return []
      })
      const res = await craft.renderWithVersion(
        db,
        enqueue,
        { itemId: ITEM, pipeline: 'studio-craft' },
        log,
      )
      expect(res.ok).toBe(false)
      expect(res.message).toContain('no longer')
      expect(enqueue).not.toHaveBeenCalled()
    })
  })

  it('reports an unconfigured or failing queue', async () => {
    const { db } = scriptedDb(itemRow('embedded'))
    const none = await craft.renderWithVersion(db, null, { itemId: ITEM, pipeline: 'classic' }, log)
    expect(none.ok).toBe(false)
    expect(none.message).toContain('not configured')
    const down = await craft.renderWithVersion(
      db,
      vi.fn().mockRejectedValue(new Error('queue api answered 500')),
      { itemId: ITEM, pipeline: 'classic' },
      log,
    )
    expect(down.ok).toBe(false)
  })
})

describe('toRenderPipelineView', () => {
  it('treats a null pipeline as classic with no meta', () => {
    expect(craft.toRenderPipelineView(null, null)).toEqual({
      pipeline: 'classic',
      label: 'Classic (Skia)',
      profile: null,
      promptSet: null,
      kitVersion: null,
      totalUsd: null,
      fellBack: null,
      attempts: [],
      waiting: null,
      fallbacks: [],
      gateReasons: [],
      warnings: [],
      pexelsCredits: [],
    })
  })

  it('shows every craft attempt with its reason, and what the render waits for', () => {
    const view = craft.toRenderPipelineView('studio-craft', {
      pipeline: 'studio-craft',
      attempts: [
        { n: 1, reason: 'gated', reasons: ['s1:honesty:POC', 'x'.repeat(500)], at: 'now' },
        { n: 2, reason: 'timeout', reasons: [], at: 'later', prompt: SENTINEL },
        { nope: true },
      ],
      earlier: [{ n: 1, reason: 'failed', reasons: [], at: 'before' }],
      waiting: { reason: 'waiting_for_cap', until: '2026-12-06T00:05:00.000Z', text: SENTINEL },
    })
    expect(view.attempts).toEqual([
      { n: 1, reason: 'gated', reasons: ['s1:honesty:POC', 'x'.repeat(300)] },
      { n: 2, reason: 'timeout', reasons: [] },
    ])
    expect(view.waiting).toEqual({ reason: 'waiting_for_cap', until: '2026-12-06T00:05:00.000Z' })
    expect(JSON.stringify(view)).not.toContain(SENTINEL)
  })

  it('ignores a waiting note that is not a reason and a time', () => {
    expect(craft.toRenderPipelineView('studio-craft', { waiting: 'soon' }).waiting).toBeNull()
    expect(craft.toRenderPipelineView('studio-craft', { attempts: 'many' }).attempts).toEqual([])
  })

  it('projects only whitelisted fields from a craft report', () => {
    const view = craft.toRenderPipelineView('studio-craft', {
      profile: 'craft-ds@1',
      promptSet: 'b'.repeat(64),
      kitVersion: 1,
      costUsd: 0.52,
      tokens: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0 },
      stages: [{ name: 'author', ms: 1200 }],
      llm: [{ stage: 'author', model: 'm', inputTokens: 10 }],
      fallbacks: [{ sceneId: 's4', reason: 'honesty lint: POC not in facts' }],
      gateReasons: ['fallback-scene limit'],
      warnings: ['image 3 skipped'],
      pexelsCredits: [
        {
          creator: 'Ada',
          creatorUrl: 'https://www.pexels.com/@ada',
          pageUrl: 'https://www.pexels.com/video/1',
        },
        {
          creator: 'Evil',
          creatorUrl: 'javascript:alert(1)',
          pageUrl: 'https://www.pexels.com/video/2',
        },
      ],
      prompts: [
        { slot: 'system', name: 'x', version: 1, sha256: 'c'.repeat(64), content: SENTINEL },
      ],
      script: SENTINEL,
    })
    expect(view.fellBack).toBeNull()
    expect(view).toMatchObject({
      pipeline: 'studio-craft',
      label: 'Studio craft (Remotion)',
      profile: 'craft-ds@1',
      kitVersion: 1,
      totalUsd: 0.52,
      fallbacks: [{ sceneId: 's4', reason: 'honesty lint: POC not in facts' }],
      gateReasons: ['fallback-scene limit'],
      warnings: ['image 3 skipped'],
    })
    expect(view.pexelsCredits).toEqual([
      {
        creator: 'Ada',
        creatorUrl: 'https://www.pexels.com/@ada',
        pageUrl: 'https://www.pexels.com/video/1',
      },
    ])
    expect(JSON.stringify(view)).not.toContain(SENTINEL)
  })

  it('shows why a craft attempt ended classic, in the worker shape', () => {
    const view = craft.toRenderPipelineView('studio-craft', {
      pipeline: 'studio-craft',
      fallback: { reason: 'failed', reasons: ['gate: too many fallback scenes', 'x'.repeat(500)] },
    })
    expect(view.fellBack?.reason).toBe('failed')
    expect(view.fellBack?.reasons[0]).toBe('gate: too many fallback scenes')
    expect(view.fellBack?.reasons[1]).toHaveLength(300)
    expect(view.totalUsd).toBeNull()
  })

  it('shows the pre-start fallback the consumer writes', () => {
    const view = craft.toRenderPipelineView('classic', {
      fellBackFrom: 'studio-craft',
      reason: 'busy_timeout',
    })
    expect(view.fellBack).toEqual({ reason: 'busy_timeout', reasons: [] })
    expect(craft.toRenderPipelineView('classic', { reason: 'orphan' }).fellBack).toBeNull()
  })

  it('survives garbage meta and unknown pipelines', () => {
    const view = craft.toRenderPipelineView('studio-craft', { fallbacks: 'nope', profile: 5 })
    expect(view.profile).toBeNull()
    expect(view.fallbacks).toEqual([])
    expect(craft.toRenderPipelineView('future', {}).pipeline).toBe('future')
  })
})

describe('setModelEnabled', () => {
  it('warns that craft reels wait, not that they go classic, when an active profile loses a model', async () => {
    const { db } = scriptedDb((q) =>
      q.sql.includes('from "craft_profile"')
        ? [
            {
              name: 'craft-ds',
              version: 1,
              config: { roles: { writer: { model: 'deepseek-flash' } } },
            },
          ]
        : [],
    )
    const res = await craft.setModelEnabled(db, { id: 'deepseek-flash', enabled: false }, log)
    expect(res.ok).toBe(true)
    expect(res.message).toContain('craft-ds@1')
    expect(res.message).toContain('wait')
    expect(res.message).not.toContain('fall back')
  })
})

describe('the generic settings save', () => {
  it('sends craft keys through craft validation and leaves others alone', async () => {
    const { saveSetting } = await import('./commands')
    const { db } = scriptedDb(() => [])
    const bad = await saveSetting(db, { name: 'reelPipeline', raw: 'turbo' }, log)
    expect(bad.ok).toBe(false)
    expect(core.setSetting).not.toHaveBeenCalled()

    const cap = await saveSetting(db, { name: 'studioDailySpendCapUsd', raw: '1000' }, log)
    expect(cap.ok).toBe(false)

    const other = await saveSetting(db, { name: 'dailyReelCap', raw: '12' }, log)
    expect(other.ok).toBe(true)
    expect(core.setSetting).toHaveBeenCalledTimes(1)
  })
})
