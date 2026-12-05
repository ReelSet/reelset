import { describe, expect, it } from 'vitest'
import { loadConfig } from './config.js'

describe('loadConfig', () => {
  it('defaults to loopback, one slot, two frames in parallel and a 15 minute render deadline', () => {
    const c = loadConfig({})
    expect(c.host).toBe('127.0.0.1')
    expect(c.slots).toBe(1)
    expect(c.renderConcurrency).toBe(2)
    expect(c.renderTimeoutMs).toBe(15 * 60_000)
    expect(c.roots).toEqual(['/srv/studio/jobs'])
  })

  it('reads overrides', () => {
    const c = loadConfig({
      RENDER_TIMEOUT_MS: '60000',
      STUDIO_PROJECT_ROOTS: '/a:/b',
      RENDER_PORT: '4000',
    })
    expect(c.renderTimeoutMs).toBe(60000)
    expect(c.roots).toEqual(['/a', '/b'])
    expect(c.port).toBe(4000)
  })

  it.each(['0.0.0.0', '::', '10.0.0.5', 'example.com', ''])('refuses to bind %s', (host) => {
    expect(() => loadConfig({ RENDER_HOST: host })).toThrow(/loopback/)
  })

  it.each(['127.0.0.1', 'localhost', '::1'])('allows %s', (host) => {
    expect(loadConfig({ RENDER_HOST: host }).host).toBe(host)
  })
})
