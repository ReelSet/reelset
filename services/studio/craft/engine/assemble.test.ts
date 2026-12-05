import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import pino from 'pino'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  assembleProject,
  finalizeProject,
  imageKeys,
  type AssembleDeps,
  type AssembleInput,
} from './assemble'
import type { StudioClip } from './broll'
import type { StudioImage } from './images'
import type { Timeline } from './voice'
import type { AuthorResult } from './author/types'

const dirs: string[] = []
const tmp = () => {
  const dir = mkdtempSync(join(tmpdir(), 'assemble-'))
  dirs.push(dir)
  return dir
}
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

const timeline: Timeline = {
  fps: 30,
  durationInFrames: 400,
  scenes: [
    {
      id: 'one',
      from: 0,
      durationInFrames: 150,
      words: [
        { text: 'Hello', box: true, chunk: 0, start: 3, end: 20 },
        { text: 'world.', box: false, chunk: 0, start: 22, end: 60 },
      ],
    },
    {
      id: 'two',
      from: 150,
      durationInFrames: 190,
      words: [{ text: 'Bye.', box: false, chunk: 0, start: 0, end: 30 }],
    },
  ],
  references: [{ host: 'example.com', title: 'Example page' }],
  referencesFrom: 340,
}

const image = (file: string, kind: StudioImage['kind']): StudioImage => ({
  file,
  url: `https://example.com/${file}`,
  kind,
  width: 800,
  height: 450,
  alt: 'an alt text',
  note: 'a factual note',
})
const clip = (id: string): StudioClip => ({
  id,
  file: `${id}-lime.mp4`,
  seconds: 12,
  width: 720,
  height: 1280,
  grade: 'lime',
  about: `about ${id}`,
  creator: `Creator ${id}`,
  creatorUrl: `https://www.pexels.com/@${id}`,
  pageUrl: `https://www.pexels.com/video/${id}`,
})

function setup(over: Partial<AssembleInput> = {}) {
  const jobDir = tmp()
  const assets = join(jobDir, '.assets')
  for (const [name, file] of [
    ['audio', 'one.mp3'],
    ['media', 'img0.jpg'],
    ['broll', '1-lime.mp4'],
  ] as const) {
    mkdirSync(join(assets, name), { recursive: true })
    writeFileSync(join(assets, name, file), 'x')
  }
  const bed = join(tmp(), 'bed.m4a')
  writeFileSync(bed, 'music')
  const input: AssembleInput = {
    jobId: 'job-1',
    jobDir,
    assets: {
      audio: join(assets, 'audio'),
      media: join(assets, 'media'),
      broll: join(assets, 'broll'),
    },
    nodeModules: '/opt/studio/app/node_modules',
    musicBed: bed,
    musicDir: null,
    kit: { version: 1, captions: 'studio', progress: false, sources: 'truncate' },
    timeline,
    end: { name: 'A title', subtitle: 'A subtitle' },
    sourceLabel: 'example.com',
    urls: new Map([['Example page', 'https://example.com/page']]),
    images: [image('img0.jpg', 'og')],
    clips: [clip('1')],
    facts: '- [f1] a fact',
    ...over,
  }
  const link = vi.fn(async () => {})
  const exec = vi.fn(async (_file: string, args: string[]) => {
    writeFileSync(args[args.length - 1]!, 'silence')
    return { stdout: Buffer.alloc(0), stderr: '' }
  })
  const deps: AssembleDeps = { link, exec }
  return { input, deps, link, exec, jobDir }
}

const readData = (jobDir: string) =>
  JSON.parse(readFileSync(join(jobDir, 'src', 'data.json'), 'utf8')) as Record<string, any>

describe('assembleProject', () => {
  it('lays out the kit, config files, media and the first data.json', async () => {
    const { input, deps, link, jobDir } = setup()
    const out = await assembleProject(input, deps)
    for (const f of [
      'package.json',
      'tsconfig.json',
      'src/Root.tsx',
      'src/kit/Reel.tsx',
      'src/data.json',
      'public/fonts/inter-700-normal.woff2',
      'public/audio/one.mp3',
      'public/media/img0.jpg',
      'public/broll/1-lime.mp4',
      'public/music/bed.m4a',
    ]) {
      expect(existsSync(join(jobDir, f)), f).toBe(true)
    }
    expect(existsSync(join(jobDir, '.assets', 'audio'))).toBe(false)
    expect(link).toHaveBeenCalledWith('/opt/studio/app/node_modules', join(jobDir, 'node_modules'))
    expect(out.warnings).toEqual([])
    const tsconfig = JSON.parse(readFileSync(join(jobDir, 'tsconfig.json'), 'utf8'))
    expect(tsconfig.include).toEqual(['src'])
  })

  it('builds data.json with the clock, style, audio, images and references', async () => {
    const { input, deps, jobDir } = setup()
    await assembleProject(input, deps)
    const data = readData(jobDir)
    expect(data.title).toBe('A title')
    expect(data.endCardAt).toBeCloseTo(340 / 30, 3)
    expect(data.words[0]).toEqual(['Hello', 0.1, 0.667, true])
    expect(data.style).toEqual({ captions: 'studio', progress: false, sources: 'truncate' })
    expect(data.audio).toEqual([
      { src: 'audio/one.mp3', at: 0 },
      { src: 'audio/two.mp3', at: 5 },
    ])
    expect(data.source).toEqual({ label: 'example.com', kind: 'news' })
    expect(data.end).toEqual({
      name: 'A title',
      subtitle: 'A subtitle',
      sources: ['https://example.com/page'],
    })
    expect(data.images.og).toMatchObject({ src: 'media/img0.jpg', w: 800, h: 450, kind: 'og' })
    expect(data.broll).toEqual({})
  })

  it('returns the reel the author needs: keys, clock, facts and clips', async () => {
    const { input, deps } = setup()
    const { reel } = await assembleProject(input, deps)
    expect(reel.title).toBe('A title')
    expect(reel.sourceLabel).toBe('example.com')
    expect(reel.facts).toBe('- [f1] a fact')
    expect(reel.endCardAt).toBeCloseTo(340 / 30, 3)
    expect(reel.words).toHaveLength(3)
    expect(reel.images).toEqual([
      expect.objectContaining({ key: 'og', kind: 'og', w: 800, h: 450, about: 'a factual note' }),
    ])
    expect(reel.clips).toEqual([{ key: 'c1', about: 'about 1', seconds: 12, grade: 'lime' }])
  })

  it('writes b-roll into data.json for the scenes that use a clip', async () => {
    const { input, deps, jobDir } = setup()
    const { writeData } = await assembleProject(input, deps)
    await writeData({ hook: 'c1' })
    expect(readData(jobDir).broll).toEqual({
      hook: {
        src: 'broll/1-lime.mp4',
        seconds: 12,
        grade: 'lime',
        about: 'about 1',
        credit: 'Creator 1 / Pexels 1',
      },
    })
    await writeData({})
    expect(readData(jobDir).broll).toEqual({})
  })

  it('makes a silent bed and warns when there is no music file', async () => {
    const { input, deps, exec, jobDir } = setup({ musicBed: null, musicDir: null })
    const out = await assembleProject(input, deps)
    expect(out.warnings).toEqual(['no-music-bed'])
    expect(exec).toHaveBeenCalledTimes(1)
    expect(existsSync(join(jobDir, 'public', 'music', 'bed.m4a'))).toBe(true)
  })

  describe('music bed', () => {
    const bedsDir = () => {
      const dir = tmp()
      for (let i = 0; i < 4; i++) writeFileSync(join(dir, `bed${i}.m4a`), `bed ${i}`)
      writeFileSync(join(dir, 'index.json'), '[]')
      return dir
    }
    const bedOf = async (jobId: string, dir: string) => {
      const { input, deps, jobDir } = setup({ jobId, musicBed: null, musicDir: dir })
      const out = await assembleProject(input, deps)
      return { out, text: readFileSync(join(jobDir, 'public', 'music', 'bed.m4a'), 'utf8') }
    }

    it('picks the bed by the crc32 of the job id, as the classic pipeline does', async () => {
      const dir = bedsDir()
      for (const [jobId, n] of [
        ['job-1', 3],
        ['job-2', 1],
        ['job-3', 3],
        ['job-4', 0],
        ['job-5', 2],
      ] as const) {
        const { out, text } = await bedOf(jobId, dir)
        expect(text).toBe(`bed ${n}`)
        expect(out.warnings).toEqual([])
      }
    })

    it('keeps the same bed for the same job id', async () => {
      const dir = bedsDir()
      expect((await bedOf('job-9', dir)).text).toBe((await bedOf('job-9', dir)).text)
    })

    it('logs the bed it chose', async () => {
      const lines: string[] = []
      const logger = pino({ level: 'info' }, { write: (l: string) => void lines.push(l) })
      const { input, deps } = setup({ jobId: 'job-4', musicBed: null, musicDir: bedsDir() })
      await assembleProject(input, { ...deps, logger })
      expect(lines.map((l) => JSON.parse(l))).toContainEqual(
        expect.objectContaining({ bed: 'bed0.m4a', jobId: 'job-4', msg: 'music bed' }),
      )
    })

    it('lets an explicit bed file win over the folder', async () => {
      const { input, deps, jobDir } = setup({ musicDir: bedsDir() })
      await assembleProject(input, deps)
      expect(readFileSync(join(jobDir, 'public', 'music', 'bed.m4a'), 'utf8')).toBe('music')
    })

    it('uses the folder when the explicit bed file is missing', async () => {
      const { input, deps, jobDir } = setup({
        jobId: 'job-4',
        musicBed: '/nowhere/bed.m4a',
        musicDir: bedsDir(),
      })
      await assembleProject(input, deps)
      expect(readFileSync(join(jobDir, 'public', 'music', 'bed.m4a'), 'utf8')).toBe('bed 0')
    })

    it('makes a silent bed and warns when the folder is missing or has no bed', async () => {
      for (const dir of [join(tmp(), 'absent'), tmp()]) {
        const lines: string[] = []
        const logger = pino({ level: 'warn' }, { write: (l: string) => void lines.push(l) })
        const { input, deps, exec } = setup({ musicBed: null, musicDir: dir })
        const out = await assembleProject(input, { ...deps, logger })
        expect(out.warnings).toEqual(['no-music-bed'])
        expect(exec).toHaveBeenCalledTimes(1)
        expect(lines).toHaveLength(1)
      }
    })
  })

  it('skips the node_modules link when none is given', async () => {
    const { input, deps, link } = setup({ nodeModules: null })
    await assembleProject(input, deps)
    expect(link).not.toHaveBeenCalled()
  })

  it('refuses asset folders that are outside the job dir', async () => {
    const { input, deps } = setup()
    input.assets.audio = tmp()
    await expect(assembleProject(input, deps)).rejects.toThrow(/outside the job/)
  })
})

describe('imageKeys', () => {
  it('names images by kind, numbering repeats', () => {
    expect(
      imageKeys([image('a.jpg', 'og'), image('b.jpg', 'figure'), image('c.jpg', 'og')]),
    ).toEqual(['og', 'figure', 'og2'])
  })
})

describe('finalizeProject', () => {
  const result = (over: Partial<AuthorResult> = {}): AuthorResult =>
    ({
      plan: [
        {
          id: 'hook',
          t0: 0,
          t1: 5,
          tone: 'ink',
          exit: null,
          clip: 'c1',
          beat: '',
          treatment: '',
          focal: '',
          cause: '',
        },
        {
          id: 'end',
          t0: 5,
          t1: 10,
          tone: 'bone',
          exit: 'up',
          clip: null,
          beat: '',
          treatment: '',
          focal: '',
          cause: '',
        },
      ],
      scenes: [
        { id: 'hook', code: 'export const hook = 1', fallback: false },
        { id: 'end', code: 'export const end = 2', fallback: true },
      ],
      clipOf: { hook: 'c1' },
      gate: {} as AuthorResult['gate'],
      report: {} as AuthorResult['report'],
      ...over,
    }) as AuthorResult

  it('writes every scene, the index and the final data.json', async () => {
    const { input, deps, jobDir } = setup()
    const assembled = await assembleProject(input, deps)
    const out = await finalizeProject(jobDir, result(), assembled)
    const scenes = join(jobDir, 'src', 'scenes')
    expect(readFileSync(join(scenes, 'hook.tsx'), 'utf8')).toBe('export const hook = 1')
    expect(readFileSync(join(scenes, 'end.tsx'), 'utf8')).toBe('export const end = 2')
    const index = readFileSync(join(scenes, 'index.ts'), 'utf8')
    expect(index).toContain("import { hook } from './hook'")
    expect(index).toContain('export const SCENES: CraftScene[] = [hook, end]')
    expect(readData(jobDir).broll.hook.src).toBe('broll/1-lime.mp4')
    expect(out.scenes).toBe(2)
    expect(out.usedClips.map((c) => c.id)).toEqual(['1'])
  })

  it('refuses an authored scene with an unsafe id', async () => {
    const { input, deps, jobDir } = setup()
    const assembled = await assembleProject(input, deps)
    await expect(
      finalizeProject(
        jobDir,
        result({ scenes: [{ id: '../x', code: 'x', fallback: false }] }),
        assembled,
      ),
    ).rejects.toThrow(/scene id/)
  })
})
