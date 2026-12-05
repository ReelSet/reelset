import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { existsSync } from 'node:fs'
import { afterEach, describe, expect, it } from 'vitest'
import { DEFAULT_MUSIC_DIR, chooseBed, crc32 } from './music'

const dirs: string[] = []
const tmp = () => {
  const dir = mkdtempSync(join(tmpdir(), 'music-'))
  dirs.push(dir)
  return dir
}
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

describe('crc32', () => {
  it('matches the checksum the classic pipeline uses', () => {
    expect(crc32('abc')).toBe(891568578)
    expect(crc32('job-1')).toBe(1279408703)
    expect(crc32('')).toBe(0)
  })
})

describe('chooseBed', () => {
  it('picks by job id from the sorted bed files and ignores the rest', async () => {
    const dir = tmp()
    for (const name of ['bed2.m4a', 'bed0.m4a', 'notes.txt', 'index.json']) {
      writeFileSync(join(dir, name), 'x')
    }
    mkdirSync(join(dir, 'bed9.m4a'))
    const first = await chooseBed({ jobId: 'job-4', override: null, dir })
    expect(first?.name).toBe('bed0.m4a')
    const second = await chooseBed({ jobId: 'job-1', override: null, dir })
    expect(second?.name).toBe('bed2.m4a')
  })

  it('returns null without a folder, a bed or a readable folder', async () => {
    expect(await chooseBed({ jobId: 'j', override: null, dir: null })).toBeNull()
    expect(await chooseBed({ jobId: 'j', override: null, dir: tmp() })).toBeNull()
    expect(await chooseBed({ jobId: 'j', override: null, dir: '/nowhere/at/all' })).toBeNull()
  })

  it('ships the four classic beds in the package', () => {
    for (let i = 0; i < 4; i++)
      expect(existsSync(join(DEFAULT_MUSIC_DIR, `bed${i}.m4a`))).toBe(true)
  })
})
