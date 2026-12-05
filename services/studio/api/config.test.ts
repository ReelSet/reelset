import { describe, expect, it } from 'vitest'
import { DEFAULT_MUSIC_DIR } from '../craft/engine/music'
import { loadApiConfig } from './config'

const env = { STUDIO_BOX_TOKEN: 'tok' }

describe('loadApiConfig', () => {
  it('has the box defaults: loopback 3200, jobs under /srv/studio/jobs, 35 min, 1000 MB floor', () => {
    const c = loadApiConfig(env)
    expect(c).toMatchObject({
      host: '127.0.0.1',
      port: 3200,
      jobsRoot: '/srv/studio/jobs',
      renderUrl: 'http://127.0.0.1:3123',
      researchUrl: 'http://127.0.0.1:8088',
      jobTimeoutMs: 35 * 60_000,
      retainMs: 6 * 60 * 60_000,
      minFreeMb: 1000,
      python: 'python3',
      musicBed: null,
      musicDir: DEFAULT_MUSIC_DIR,
      qwenUrl: null,
      qwenToken: null,
    })
    expect(c.token).toBe('tok')
    expect(c.researchToken).toBe('tok')
  })

  it('takes STUDIO_MIN_FREE_MB=0 as no floor and ignores a negative or junk value', () => {
    expect(loadApiConfig({ ...env, STUDIO_MIN_FREE_MB: '0' }).minFreeMb).toBe(0)
    expect(loadApiConfig({ ...env, STUDIO_MIN_FREE_MB: '-5' }).minFreeMb).toBe(1000)
    expect(loadApiConfig({ ...env, STUDIO_MIN_FREE_MB: 'lots' }).minFreeMb).toBe(1000)
    expect(loadApiConfig({ ...env, STUDIO_JOB_TIMEOUT_MS: '0' }).jobTimeoutMs).toBe(35 * 60_000)
  })

  it('refuses to start without a token', () => {
    expect(() => loadApiConfig({})).toThrow(/STUDIO_BOX_TOKEN/)
    expect(() => loadApiConfig({ STUDIO_BOX_TOKEN: '  ' })).toThrow(/STUDIO_BOX_TOKEN/)
  })

  it('only listens on loopback', () => {
    expect(() => loadApiConfig({ ...env, STUDIO_API_HOST: '0.0.0.0' })).toThrow(/loopback/)
    expect(loadApiConfig({ ...env, STUDIO_API_HOST: 'localhost' }).host).toBe('localhost')
  })

  it('reads the venv python, the floors and the urls from the environment', () => {
    const c = loadApiConfig({
      ...env,
      STUDIO_VENV: '/opt/studio/venv',
      STUDIO_MIN_FREE_MB: '1500',
      STUDIO_JOB_TIMEOUT_MS: '60000',
      STUDIO_API_PORT: '3300',
      RESEARCH_TOKEN: 'rt',
      STUDIO_MUSIC_BED: '/opt/studio/bed.m4a',
    })
    expect(c).toMatchObject({
      python: '/opt/studio/venv/bin/python',
      minFreeMb: 1500,
      jobTimeoutMs: 60000,
      port: 3300,
      researchToken: 'rt',
      musicBed: '/opt/studio/bed.m4a',
    })
  })

  it('ships the music folder inside the package and lets STUDIO_MUSIC_DIR move it', () => {
    expect(DEFAULT_MUSIC_DIR).toMatch(/craft\/audio\/music$/)
    expect(loadApiConfig({ ...env, STUDIO_MUSIC_DIR: '/srv/beds' }).musicDir).toBe('/srv/beds')
  })

  it('reads the Qwen address and token, and rebuilds the deployed address from the dev one', () => {
    const direct = loadApiConfig({
      ...env,
      QWEN_TTS_URL: 'https://x--reelset-qwen-tts-web.modal.run',
      CHATTERBOX_TOKEN: ' qt ',
    })
    expect(direct.qwenUrl).toBe('https://x--reelset-qwen-tts-web.modal.run/synthesize')
    expect(direct.qwenToken).toBe('qt')
    const dev = loadApiConfig({
      ...env,
      QWEN_DEV_URL: 'https://x--reelset-qwen-tts-web-dev.modal.run',
    })
    expect(dev.qwenUrl).toBe('https://x--reelset-qwen-tts-web.modal.run/synthesize')
    expect(loadApiConfig({ ...env, QWEN_TTS_URL: '  ', CHATTERBOX_TOKEN: '' })).toMatchObject({
      qwenUrl: null,
      qwenToken: null,
    })
  })

  it('falls back to the default for a number that is not one', () => {
    expect(loadApiConfig({ ...env, STUDIO_MIN_FREE_MB: 'lots' }).minFreeMb).toBe(1000)
    expect(loadApiConfig({ ...env, STUDIO_MIN_FREE_MB: '-5' }).minFreeMb).toBe(1000)
  })
})
