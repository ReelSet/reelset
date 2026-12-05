import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { FONT_FACES, FONT_LICENSES } from './font-faces'
import { KIT_VERSION } from './version'

const KIT_DIR = fileURLToPath(new URL('.', import.meta.url))
const FONTS = fileURLToPath(new URL('../../public/fonts/', import.meta.url))

describe('kit version', () => {
  it('is 1', () => {
    expect(KIT_VERSION).toBe(1)
  })
})

describe('self-hosted fonts', () => {
  it('ships every face the kit loads', () => {
    for (const face of FONT_FACES) {
      expect(existsSync(join(FONTS, face.file)), face.file).toBe(true)
      expect(statSync(join(FONTS, face.file)).size, face.file).toBeGreaterThan(5_000)
    }
  })

  it('loads Inter at 400 and 700 from disk', () => {
    const inter = FONT_FACES.filter((f) => f.family === 'Inter')
    expect(inter.map((f) => f.weight).sort()).toEqual(['400', '700'])
  })

  it('ships an OFL licence for every font file', () => {
    const files = readdirSync(FONTS).filter((f) => f.endsWith('.woff2'))
    for (const file of files) {
      const licence = FONT_LICENSES.find((l) => file.startsWith(l.prefix))
      expect(licence, file).toBeDefined()
      const text = readFileSync(join(FONTS, 'licenses', licence!.file), 'utf8')
      expect(text, licence!.file).toMatch(/SIL OPEN FONT LICENSE Version 1\.1/i)
      expect(text, licence!.file).toMatch(/^Copyright/)
    }
  })

  it('never reaches the network for fonts or anything else', () => {
    const sources = readdirSync(KIT_DIR).filter(
      (f) => /\.(ts|tsx)$/.test(f) && !f.endsWith('.test.ts'),
    )
    expect(sources.length).toBeGreaterThan(5)
    for (const file of sources) {
      const text = readFileSync(join(KIT_DIR, file), 'utf8')
      expect(text, file).not.toMatch(/google-fonts|googleapis|gstatic|@import\s+url/i)
      expect(text, file).not.toMatch(/\bfetch\(|XMLHttpRequest|WebSocket/)
      const urls = [...text.matchAll(/https?:\/\/[^\s'"`)]+/g)].map((m) => m[0])
      for (const url of urls) expect(url, file).toMatch(/^http:\/\/www\.w3\.org\//)
    }
  })
})
