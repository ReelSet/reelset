import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

const unit = readFileSync(new URL('../deploy/studio-api.service', import.meta.url), 'utf8')
const lines = unit.split('\n')
const has = (line: string) => lines.includes(line)

describe('deploy/studio-api.service', () => {
  it('runs as the studio user with the box env files', () => {
    expect(has('User=studio')).toBe(true)
    expect(has('EnvironmentFile=/etc/reelset/studio.env')).toBe(true)
    expect(has('EnvironmentFile=-/opt/studio/paths.env')).toBe(true)
  })

  it('binds loopback 3200 and starts through the package script with the node on PATH', () => {
    expect(has('Environment=STUDIO_API_HOST=127.0.0.1')).toBe(true)
    expect(has('Environment=STUDIO_API_PORT=3200')).toBe(true)
    expect(has('ExecStart=/usr/bin/env npm run start:api')).toBe(true)
    expect(
      JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).scripts[
        'start:api'
      ],
    ).toBe('tsx api/server.ts')
  })

  it('restarts on failure and carries no secret', () => {
    expect(has('Restart=on-failure')).toBe(true)
    expect(unit).not.toMatch(/TOKEN=|API_KEY=/)
  })
})
