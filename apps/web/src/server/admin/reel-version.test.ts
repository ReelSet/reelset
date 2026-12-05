import { createLogger, CraftProfileError } from '@reelset/core'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { scriptedDb } from './scripted-db'

const log = createLogger({ app: 'test', level: 'silent' })

const core = vi.hoisted(() => ({
  getSetting: vi.fn(),
  setSetting: vi.fn(),
  resolveCraftProfile: vi.fn(),
  activateCraftProfile: vi.fn(),
}))

vi.mock('@reelset/core', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@reelset/core')>()),
  ...core,
}))

const reelVersion = await import('./reel-version')

const savedKeys = () => core.setSetting.mock.calls.map(([, def]) => (def as { key: string }).key)

beforeEach(() => {
  vi.clearAllMocks()
  core.resolveCraftProfile.mockResolvedValue({ name: 'craft-ds', version: 2 })
  core.activateCraftProfile.mockResolvedValue({ activated: true, archivedVersions: [1] })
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
