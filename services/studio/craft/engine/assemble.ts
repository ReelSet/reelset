import { execFile } from 'node:child_process'
import { copyFile, mkdir, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { dirname, join, resolve, sep } from 'node:path'
import type { Logger } from 'pino'
import type { CraftProfileConfig } from '../../contract/job'
import { craftData } from '../kit/src/kit/job-data'
import { styleFromProfile, type Broll, type Img, type ReelData } from '../kit/src/kit/types'
import { installKit } from '../kit/install'
import type { AuthorReel, AuthorResult } from './author/types'
import type { StudioClip } from './broll'
import { defaultExec, type Exec, type StudioImage } from './images'
import { chooseBed } from './music'
import type { Timeline } from './voice'

const SCENE_ID = /^[a-z][a-zA-Z0-9]{1,23}$/
const ASSET_DIRS = ['audio', 'media', 'broll'] as const
const BED_SECONDS = 2

const TSCONFIG = {
  compilerOptions: {
    target: 'ES2022',
    module: 'ESNext',
    moduleResolution: 'Bundler',
    jsx: 'react-jsx',
    strict: true,
    skipLibCheck: true,
    noEmit: true,
    resolveJsonModule: true,
    esModuleInterop: true,
  },
  include: ['src'],
}

export type AssembleInput = {
  jobId: string
  jobDir: string
  /** Folders the earlier stages filled inside the job dir; they become `public/<name>`. */
  assets: Partial<Record<(typeof ASSET_DIRS)[number], string>>
  /** A node_modules to share with the project, or null when the caller provides one. */
  nodeModules: string | null
  /** One bed file to use whatever the job id, or null to pick from `musicDir`. */
  musicBed: string | null
  /** The folder of `bed*.m4a` files one is picked from by job id, or null for a silent bed. */
  musicDir: string | null
  kit: CraftProfileConfig['kit']
  timeline: Timeline
  end: { name: string; subtitle: string }
  sourceLabel: string
  /** Reference title to full URL, for the end card. */
  urls: Map<string, string>
  images: StudioImage[]
  clips: StudioClip[]
  /** The fact ledger as plain lines: what the honesty lint reads. */
  facts: string
}

export type AssembleDeps = {
  link?: (source: string, dest: string) => Promise<void>
  exec?: Exec
  logger?: Logger
}

export type Assembled = {
  reel: AuthorReel
  /** Rewrites src/data.json with the b-roll clip each scene id uses. */
  writeData: (clipOf: Record<string, string>) => Promise<void>
  clips: Record<string, StudioClip>
  warnings: string[]
}

/** Keys the scene code uses for images: the kind, then kind2, kind3 for repeats. */
export function imageKeys(images: Pick<StudioImage, 'kind'>[]): string[] {
  const seen = new Map<string, number>()
  return images.map(({ kind }) => {
    const n = (seen.get(kind) ?? 0) + 1
    seen.set(kind, n)
    return n === 1 ? kind : `${kind}${n}`
  })
}

const defaultLink = (source: string, dest: string): Promise<void> =>
  new Promise((done, fail) => {
    execFile('cp', ['-al', source, dest], (err) => {
      if (!err) return done()
      symlink(source, dest, 'dir').then(done, fail)
    })
  })

function inside(root: string, path: string): boolean {
  const abs = resolve(path)
  return abs.startsWith(resolve(root) + sep)
}

const broll = (clip: StudioClip): Broll => ({
  src: `broll/${clip.file}`,
  seconds: clip.seconds,
  grade: clip.grade,
  about: clip.about ?? '',
  credit: `${clip.creator} / Pexels ${clip.id}`,
})

/**
 * Builds the job project the author and the render server work in: the kit, config files, the
 * voice, image and clip files, the music bed, and a data.json without b-roll. Scenes come later.
 */
export async function assembleProject(
  input: AssembleInput,
  deps: AssembleDeps = {},
): Promise<Assembled> {
  const { jobDir } = input
  const link = deps.link ?? defaultLink
  const exec = deps.exec ?? defaultExec
  const warnings: string[] = []
  for (const dir of Object.values(input.assets)) {
    if (dir && !inside(jobDir, dir)) throw new Error('an asset folder is outside the job dir')
  }

  await installKit(jobDir)
  await writeFile(
    join(jobDir, 'package.json'),
    JSON.stringify({ name: 'studio-job', private: true, type: 'module' }),
  )
  await writeFile(join(jobDir, 'tsconfig.json'), JSON.stringify(TSCONFIG))
  if (input.nodeModules) await link(input.nodeModules, join(jobDir, 'node_modules'))

  const publicDir = join(jobDir, 'public')
  for (const name of ASSET_DIRS) {
    const from = input.assets[name]
    if (!from) continue
    await rm(join(publicDir, name), { recursive: true, force: true })
    await rename(from, join(publicDir, name))
  }

  const bed = join(publicDir, 'music', 'bed.m4a')
  await mkdir(dirname(bed), { recursive: true })
  const chosen = await chooseBed({
    jobId: input.jobId,
    override: input.musicBed,
    dir: input.musicDir,
  })
  if (chosen) {
    await copyFile(chosen.file, bed)
    deps.logger?.info({ jobId: input.jobId, stage: 'assemble', bed: chosen.name }, 'music bed')
  } else {
    await exec('ffmpeg', [
      ...['-y', '-v', 'error', '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo'],
      ...['-t', String(BED_SECONDS), '-c:a', 'aac', bed],
    ])
    warnings.push('no-music-bed')
    deps.logger?.warn({ jobId: input.jobId, stage: 'assemble' }, 'no music bed found, silent bed')
  }

  const keys = imageKeys(input.images)
  const images: Record<string, Img> = Object.fromEntries(
    input.images.map((im, i) => [
      keys[i]!,
      {
        src: `media/${im.file}`,
        w: im.width,
        h: im.height,
        kind: im.kind,
        ...((im.note ?? im.alt) ? { about: im.note ?? im.alt } : {}),
      },
    ]),
  )
  const clips = Object.fromEntries(input.clips.map((c, i) => [`c${i + 1}`, c]))
  const style = styleFromProfile(input.kit)

  const dataFor = (clipOf: Record<string, string>): ReelData =>
    craftData(
      input.timeline,
      {
        images,
        broll: Object.fromEntries(
          Object.entries(clipOf).flatMap(([sceneId, key]) =>
            clips[key] ? [[sceneId, broll(clips[key])]] : [],
          ),
        ),
        end: input.end,
        sourceLabel: input.sourceLabel,
      },
      true,
      input.urls,
      style,
    )
  const writeData = async (clipOf: Record<string, string>) => {
    await writeFile(join(jobDir, 'src', 'data.json'), JSON.stringify(dataFor(clipOf)))
  }
  await writeData({})

  const data = dataFor({})
  const reel: AuthorReel = {
    title: data.title,
    sourceLabel: data.source.label,
    endCardAt: data.endCardAt,
    words: data.words,
    facts: input.facts,
    images: input.images.map((im, i) => ({
      key: keys[i]!,
      kind: im.kind,
      w: im.width,
      h: im.height,
      ...((im.note ?? im.alt) ? { about: im.note ?? im.alt } : {}),
    })),
    clips: Object.entries(clips).map(([key, c]) => ({
      key,
      about: c.about ?? '',
      seconds: c.seconds,
      grade: c.grade,
    })),
  }
  return { reel, writeData, clips, warnings }
}

export type Finalized = { scenes: number; usedClips: StudioClip[] }

/** Makes the project match the authored scenes: scene files, their index and the final data.json. */
export async function finalizeProject(
  jobDir: string,
  result: Pick<AuthorResult, 'plan' | 'scenes' | 'clipOf'>,
  assembled: Pick<Assembled, 'writeData' | 'clips'>,
): Promise<Finalized> {
  const scenesDir = join(jobDir, 'src', 'scenes')
  await mkdir(scenesDir, { recursive: true })
  for (const s of result.scenes) {
    if (!SCENE_ID.test(s.id)) throw new Error('an authored scene id is not safe')
  }
  for (const s of result.scenes) {
    const file = join(scenesDir, `${s.id}.tsx`)
    const current = await readFile(file, 'utf8').catch(() => null)
    if (current !== s.code) await writeFile(file, s.code)
  }
  const ids = result.plan.map((p) => p.id)
  await writeFile(
    join(scenesDir, 'index.ts'),
    [
      "import type { CraftScene } from '../kit/clock'",
      ...ids.map((id) => `import { ${id} } from './${id}'`),
      '',
      `export const SCENES: CraftScene[] = [${ids.join(', ')}]`,
      '',
    ].join('\n'),
  )
  await assembled.writeData(result.clipOf)
  const used = [...new Set(Object.values(result.clipOf))]
  return {
    scenes: result.scenes.length,
    usedClips: used.flatMap((key) => (assembled.clips[key] ? [assembled.clips[key]] : [])),
  }
}
