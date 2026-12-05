import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { installKit, isKitFile } from './install'

describe('isKitFile', () => {
  it('skips tests, the placeholder scenes and the sample data', () => {
    expect(isKitFile('src/kit/Reel.tsx')).toBe(true)
    expect(isKitFile('src/Root.tsx')).toBe(true)
    expect(isKitFile('public/fonts/inter-400-normal.woff2')).toBe(true)
    expect(isKitFile('src/kit/urls.test.ts')).toBe(false)
    expect(isKitFile('src/scenes/index.ts')).toBe(false)
    expect(isKitFile('src/data.json')).toBe(false)
    expect(isKitFile('install.ts')).toBe(false)
  })
})

describe('installKit', () => {
  const dirs: string[] = []
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
  })

  it('lays the kit out as a job project, ready for scenes and data.json', async () => {
    const job = mkdtempSync(join(tmpdir(), 'kit-job-'))
    dirs.push(job)
    await installKit(job)
    expect(existsSync(join(job, 'src', 'index.ts'))).toBe(true)
    expect(existsSync(join(job, 'src', 'Root.tsx'))).toBe(true)
    expect(existsSync(join(job, 'src', 'kit', 'Reel.tsx'))).toBe(true)
    expect(existsSync(join(job, 'src', 'kit', 'icons.json'))).toBe(true)
    expect(existsSync(join(job, 'public', 'fonts', 'inter-700-normal.woff2'))).toBe(true)
    expect(existsSync(join(job, 'public', 'fonts', 'licenses', 'inter.OFL.txt'))).toBe(true)
    expect(existsSync(join(job, 'src', 'scenes'))).toBe(false)
    expect(existsSync(join(job, 'src', 'data.json'))).toBe(false)
    expect(readdirSync(join(job, 'src', 'kit')).some((f) => f.endsWith('.test.ts'))).toBe(false)
  })
})
