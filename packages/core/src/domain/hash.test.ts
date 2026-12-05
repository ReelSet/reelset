import { describe, expect, it } from 'vitest'
import { contentHash, renderKey, sha256Hex, type RenderKeyInput } from './hash'

const base: RenderKeyInput = {
  itemId: '7f0c8b7e-6a3c-4e4a-9a51-2f1f5d0c9b11',
  contentHash: 'abc123',
  promptVersion: 'p1',
  templateVersion: 't1',
  voice: 'en-US-AriaNeural',
}

describe('sha256Hex', () => {
  it('matches the known SHA-256 of "abc"', async () => {
    expect(await sha256Hex('abc')).toBe(
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    )
  })
})

describe('renderKey', () => {
  it('is stable for the same inputs, so duplicate queue messages map to one render', async () => {
    expect(await renderKey(base)).toBe(await renderKey({ ...base }))
    expect(await renderKey(base)).toMatch(/^[0-9a-f]{64}$/)
  })

  it('changes when any versioned input changes, so re-renders are possible', async () => {
    const original = await renderKey(base)
    for (const field of Object.keys(base) as (keyof RenderKeyInput)[]) {
      expect(await renderKey({ ...base, [field]: `${base[field]}-v2` })).not.toBe(original)
    }
  })

  it('does not collide when text shifts between fields', async () => {
    const a = await renderKey({ ...base, promptVersion: 'p1t', templateVersion: '1' })
    const b = await renderKey({ ...base, promptVersion: 'p1', templateVersion: 't1' })
    expect(a).not.toBe(b)
  })

  it('refuses empty fields instead of silently hashing them', async () => {
    await expect(renderKey({ ...base, voice: '  ' })).rejects.toThrow(/voice is empty/)
  })
})

describe('renderKey pipeline field', () => {
  // Pinned from the key function before the pipeline field existed: classic keys must never move,
  // or every reel in the feed would re-render.
  const TODAYS_CLASSIC_KEY = '38f7cc8ce8517c05a94f36f95799171f8d27eedc9d1dc9cf1047f95fc2ee0e16'

  it('keeps classic keys byte-identical to today', async () => {
    expect(await renderKey(base)).toBe(TODAYS_CLASSIC_KEY)
    expect(await renderKey({ ...base, pipeline: 'classic' })).toBe(TODAYS_CLASSIC_KEY)
    expect(await renderKey({ ...base, pipeline: undefined })).toBe(TODAYS_CLASSIC_KEY)
  })

  it('appends the pipeline as one extra field for a non-classic version', async () => {
    const SEP = '\u001f'
    const fields = [
      base.itemId,
      base.contentHash,
      base.promptVersion,
      base.templateVersion,
      base.voice,
    ]
    const key = await renderKey({ ...base, pipeline: 'studio-craft' })
    expect(key).toBe(await sha256Hex([...fields, 'studio-craft'].join(SEP)))
    expect(key).not.toBe(TODAYS_CLASSIC_KEY)
  })

  it('gives each version its own key', async () => {
    const a = await renderKey({ ...base, pipeline: 'studio-craft' })
    const b = await renderKey({ ...base, pipeline: 'studio-craft-2' })
    expect(a).not.toBe(b)
  })

  it('refuses an empty pipeline instead of treating it as classic', async () => {
    await expect(renderKey({ ...base, pipeline: ' ' })).rejects.toThrow(/pipeline is empty/)
  })
})

describe('contentHash', () => {
  it('separates parts so ["ab","c"] and ["a","bc"] differ', async () => {
    expect(await contentHash(['ab', 'c'])).not.toBe(await contentHash(['a', 'bc']))
  })
})
