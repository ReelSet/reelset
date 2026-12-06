import { createLogger, CraftProfileError } from '@reelset/core'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { scriptedDb } from './scripted-db'

const log = createLogger({ app: 'test', level: 'silent' })

const core = vi.hoisted(() => ({
  getSetting: vi.fn(),
  setSetting: vi.fn(),
  resolveCraftProfile: vi.fn(),
  activateCraftProfile: vi.fn(),
  createCraftProfileDraft: vi.fn(),
  listLlmModels: vi.fn(),
  clearPipelinePause: vi.fn(),
}))

vi.mock('@reelset/core', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@reelset/core')>()),
  ...core,
}))

const reelVersion = await import('./reel-version')

const savedKeys = () => core.setSetting.mock.calls.map(([, def]) => (def as { key: string }).key)

const BASE_CONFIG = {
  kit: { version: 1, captions: 'studio', progress: false, sources: 'truncate' },
  script: { style: 'educational' },
  roles: {
    planner: { model: 'deepseek-flash', maxTokens: 16000, effort: 'low', thinking: 'adaptive' },
    writer: { model: 'deepseek-flash', maxTokens: 48000, effort: 'low', thinking: 'adaptive' },
    fixer: { model: 'deepseek-flash', maxTokens: 12000, thinking: 'off' },
  },
  prompts: Object.fromEntries(
    [
      'system',
      'guide',
      'examples',
      'planTask',
      'sceneTask',
      'fixTask',
      'reviewTask',
      'imageCaptionTask',
      'reelContext',
    ]
      .map((slot) => [slot, `craft.${slot}@1`])
      .concat([
        ['planFeedbackInvalid', 'craft.planFeedback.invalid@1'],
        ['planFeedbackNotJson', 'craft.planFeedback.notJson@1'],
      ]),
  ),
  stages: {
    screenshot: true,
    broll: { enabled: true, maxClips: 4, grade: 'lime' },
    review: { rounds: 0 },
    fixRounds: 2,
    concurrency: 5,
  },
  voice: { engine: 'qwen', voice: 'genz', rate: '+0%', fallback: 'edge' },
  gate: { maxFallbackScenes: 2, requireHonestyLint: true },
  encode: { maxBytes: 36000000, crf: 24 },
  budget: { perReelUsd: 1 },
}

const modelRow = (id: string, baseUrl: string | null, enabled = true) => ({
  id,
  provider: 'anthropic',
  apiModel: id,
  baseUrl,
  keyEnv: 'KEY',
  price: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
  vision: false,
  maxOutput: 64000,
  enabled,
  updatedAt: new Date(),
})

const FORM = {
  base: 'craft-ds@2',
  script: 'simple',
  writer: 'claude-sonnet-5-5',
  helpers: 'same',
  voice: 'qwen',
  perReelUsd: '2',
  then: 'draft',
}

beforeEach(() => {
  vi.clearAllMocks()
  core.resolveCraftProfile.mockResolvedValue({ name: 'craft-ds', version: 2 })
  core.activateCraftProfile.mockResolvedValue({ activated: true, archivedVersions: [1] })
  core.createCraftProfileDraft.mockResolvedValue({ id: 'p3', name: 'craft-ds', version: 3 })
  core.listLlmModels.mockResolvedValue([
    modelRow('deepseek-flash', 'https://api.deepseek.com/anthropic'),
    modelRow('claude-sonnet-5-5', null),
    modelRow('claude-opus-5-5', null, false),
  ])
})

describe('createReelVersion', () => {
  const configDb = () => scriptedDb(() => [{ config: BASE_CONFIG }])

  it('saves the base recipe with the chosen writer as the next draft of the same name', async () => {
    const { db } = configDb()
    const res = await reelVersion.createReelVersion(db, FORM, log)
    expect(res).toEqual({ ok: true, message: 'craft-ds@3 saved as a draft' })
    const [, name, config] = core.createCraftProfileDraft.mock.calls[0]!
    expect(name).toBe('craft-ds')
    expect(config.roles.writer.model).toBe('claude-sonnet-5-5')
    expect(config.roles.fixer).toMatchObject({ thinking: 'adaptive', effort: 'low' })
    expect(config.budget.perReelUsd).toBe(2)
    expect(config.script.method).toBe('simple')
    expect(core.resolveCraftProfile).toHaveBeenCalledWith(db, 'craft-ds', expect.anything(), {
      version: 3,
    })
    expect(core.activateCraftProfile).not.toHaveBeenCalled()
  })

  it('saves the complex method when it is picked', async () => {
    const { db } = configDb()
    await reelVersion.createReelVersion(db, { ...FORM, script: 'complex' }, log)
    const [, , config] = core.createCraftProfileDraft.mock.calls[0]!
    expect(config.script).toMatchObject({ method: 'complex' })
  })

  it('makes the new version live when asked', async () => {
    core.getSetting.mockImplementation(async (_db, def: { key: string }) =>
      def.key === 'reel_pipeline' ? 'studio-craft' : 'craft-ds',
    )
    const { db } = configDb()
    const res = await reelVersion.createReelVersion(db, { ...FORM, then: 'activate' }, log)
    expect(res).toEqual({ ok: true, message: 'craft-ds@3 is live for new reels' })
    expect(core.activateCraftProfile).toHaveBeenCalledWith(db, 'craft-ds', 3, expect.anything())
  })

  it('keeps the draft but says why when it cannot go live', async () => {
    core.resolveCraftProfile.mockRejectedValue(
      new CraftProfileError('model_missing', 'claude-sonnet-5-5'),
    )
    const { db } = configDb()
    const res = await reelVersion.createReelVersion(db, FORM, log)
    expect(res.ok).toBe(false)
    expect(res.message).toContain('craft-ds@3 saved as a draft, but it cannot go live')
  })

  it('refuses a disabled model before saving anything', async () => {
    const { db } = configDb()
    const res = await reelVersion.createReelVersion(db, { ...FORM, writer: 'claude-opus-5-5' }, log)
    expect(res).toEqual({ ok: false, message: 'model claude-opus-5-5 is not available' })
    expect(core.createCraftProfileDraft).not.toHaveBeenCalled()
  })

  it('refuses a base version that does not exist', async () => {
    const { db } = scriptedDb(() => [])
    const res = await reelVersion.createReelVersion(db, { ...FORM, base: 'craft-ds@9' }, log)
    expect(res).toEqual({ ok: false, message: 'craft-ds@9 was not found' })
  })

  it('refuses bad form input', async () => {
    const { db } = configDb()
    const res = await reelVersion.createReelVersion(db, { ...FORM, perReelUsd: '0' }, log)
    expect(res.ok).toBe(false)
    expect(core.createCraftProfileDraft).not.toHaveBeenCalled()
  })
})

describe('recentTokenProfile', () => {
  it('averages each role over the distinct reels in the window', async () => {
    const { db } = scriptedDb(() => [
      {
        role: 'writer',
        input: '400',
        output: '100',
        cache_read: '0',
        cache_write: '20',
        reels: '2',
      },
      {
        role: 'planner',
        input: '200',
        output: '50',
        cache_read: '10',
        cache_write: '0',
        reels: '2',
      },
    ])
    const profile = await reelVersion.recentTokenProfile(db)
    expect(profile.reels).toBe(2)
    expect(profile.perRole.writer).toEqual({ input: 200, output: 50, cacheRead: 0, cacheWrite: 10 })
    expect(profile.perRole.planner).toEqual({ input: 100, output: 25, cacheRead: 5, cacheWrite: 0 })
  })

  it('is empty without rows', async () => {
    const { db } = scriptedDb(() => [])
    expect(await reelVersion.recentTokenProfile(db)).toEqual({ reels: 0, perRole: {} })
  })
})

describe('resumePipeline', () => {
  it('clears a pause', async () => {
    core.clearPipelinePause.mockResolvedValue(true)
    const { db } = scriptedDb(() => [])
    expect((await reelVersion.resumePipeline(db, log)).message).toContain('Pipeline resumed')
  })
})

describe('activateReelVersion', () => {
  it('activates the version and points new reels at craft when they were on classic', async () => {
    core.getSetting.mockImplementation(async (_db, def: { key: string }) =>
      def.key === 'reel_pipeline' ? 'classic' : 'craft-ds',
    )
    const { db } = scriptedDb(() => [])
    const res = await reelVersion.activateReelVersion(db, { name: 'craft-ds', version: 2 }, log)
    expect(res).toEqual({ ok: true, message: 'craft-ds@2 is live for new reels' })
    expect(core.activateCraftProfile).toHaveBeenCalledWith(db, 'craft-ds', 2, expect.anything())
    expect(savedKeys()).toEqual(['reel_pipeline'])
    expect(core.setSetting.mock.calls[0]?.[2]).toBe('studio-craft')
  })

  it('also switches the live profile name when another profile family is activated', async () => {
    core.getSetting.mockImplementation(async (_db, def: { key: string }) =>
      def.key === 'reel_pipeline' ? 'studio-craft' : 'craft-ds',
    )
    const { db } = scriptedDb(() => [])
    const res = await reelVersion.activateReelVersion(db, { name: 'craft-news', version: 1 }, log)
    expect(res.ok).toBe(true)
    expect(savedKeys()).toEqual(['craft_profile_name'])
    expect(core.setSetting.mock.calls[0]?.[2]).toBe('craft-news')
  })

  it('writes nothing when everything already points at that version', async () => {
    core.activateCraftProfile.mockResolvedValue({ activated: false, archivedVersions: [] })
    core.getSetting.mockImplementation(async (_db, def: { key: string }) =>
      def.key === 'reel_pipeline' ? 'studio-craft' : 'craft-ds',
    )
    const { db } = scriptedDb(() => [])
    expect(
      (await reelVersion.activateReelVersion(db, { name: 'craft-ds', version: 2 }, log)).ok,
    ).toBe(true)
    expect(core.setSetting).not.toHaveBeenCalled()
  })

  it('changes no setting when the profile does not resolve', async () => {
    core.resolveCraftProfile.mockRejectedValue(new CraftProfileError('model_disabled', 'x'))
    const { db } = scriptedDb(() => [])
    const res = await reelVersion.activateReelVersion(db, { name: 'craft-ds', version: 3 }, log)
    expect(res.ok).toBe(false)
    expect(res.message).toContain('model_disabled')
    expect(core.activateCraftProfile).not.toHaveBeenCalled()
    expect(core.setSetting).not.toHaveBeenCalled()
  })
})

describe('switchToClassic', () => {
  it('refuses until the admin ticks the confirmation', async () => {
    const { db } = scriptedDb(() => [])
    const res = await reelVersion.switchToClassic(db, { confirmed: false }, log)
    expect(res.ok).toBe(false)
    expect(core.setSetting).not.toHaveBeenCalled()
  })

  it('sets reel_pipeline to classic without resolving a profile', async () => {
    const { db } = scriptedDb(() => [])
    const res = await reelVersion.switchToClassic(db, { confirmed: true }, log)
    expect(res.ok).toBe(true)
    expect(savedKeys()).toEqual(['reel_pipeline'])
    expect(core.setSetting.mock.calls[0]?.[2]).toBe('classic')
    expect(core.resolveCraftProfile).not.toHaveBeenCalled()
  })
})
