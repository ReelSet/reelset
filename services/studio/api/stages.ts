import { existsSync } from 'node:fs'
import {
  buildAuthorSystem,
  createJobWorkspace,
  loadKitSource,
  runAuthor,
} from '../craft/engine/author'
import { assembleProject, finalizeProject } from '../craft/engine/assemble'
import { runBroll } from '../craft/engine/broll'
import {
  createDownloader,
  defaultExec,
  runImages,
  type Downloader,
  type Exec,
  type MediaCtx,
} from '../craft/engine/images'
import type { Stages } from '../craft/engine/run'
import { tapSynth } from '../craft/engine/trace'
import { runVoiceWithRetry, type SynthFn, type VoiceRetry } from '../craft/engine/voice'
import type { RenderClient } from './render-client'
import { hostOf, type ResearchClient } from './research'
import { createScriptStage, type ScriptPipeline } from './script-stage'

export type StagesDeps = {
  research: ResearchClient
  render: RenderClient
  /** Base url of the render server, which the author's compile and render checks also call. */
  renderUrl: string
  synth: SynthFn
  /** The Qwen synth for profiles that ask for it; absent when the box has no Qwen address or token. */
  qwen?: SynthFn
  /** A node_modules to share with every job project, or null. */
  nodeModules: string | null
  /** One bed file to use for every job, or null to pick from `musicDir` by job id. */
  musicBed: string | null
  musicDir: string | null
  /** A page screenshot for the images stage; the research service has none yet, so the stage skips it quietly. */
  screenshot?: (url: string) => Promise<Buffer | null>
  exec?: Exec
  download?: Downloader
  pipeline?: ScriptPipeline
  voiceRetry?: VoiceRetry
}

/** The engine stages as the box runs them: each one wires a module to the job's context. */
export function createStages(deps: StagesDeps): Stages {
  const exec = deps.exec ?? defaultExec
  const download = deps.download ?? createDownloader()

  const media = (ctx: Parameters<Stages['images']>[0], assetsDir: string): MediaCtx => ({
    jobId: ctx.job.jobId,
    itemId: ctx.job.itemId,
    assetsDir,
    exec,
    download,
    logger: ctx.log,
  })

  return {
    script: createScriptStage({ research: deps.research, pipeline: deps.pipeline }),

    voice: async (ctx, script) => {
      const config = ctx.job.profile.voice
      const out = await runVoiceWithRetry(
        {
          script: script.script,
          references: script.references,
          config,
          audioDir: ctx.assets.audio,
        },
        {
          synth: tapSynth(ctx.trace, 'edge', deps.synth),
          qwen: deps.qwen ? tapSynth(ctx.trace, 'qwen', deps.qwen) : undefined,
          logger: ctx.log,
        },
        { signal: ctx.signal, ...deps.voiceRetry },
      )
      ctx.trace.setVoice(out.timeline, out, config)
      return out
    },

    images: (ctx) => {
      const profile = ctx.job.profile
      const llm = ctx.makeLlm(ctx.slots.prompt('system'))
      return runImages(
        {
          ...media(ctx, ctx.assets.media),
          callRole: (role, content) => llm.callRole(role, content),
          prompt: (slot, vars) => ctx.slots.prompt(slot, vars),
          screenshot: deps.screenshot,
        },
        {
          source: ctx.job.source,
          canonicalUrl: ctx.job.canonicalUrl,
          title: ctx.job.title,
          images: ctx.job.images,
          config: { screenshot: profile.stages.screenshot, caption: !!profile.roles.imageCaption },
        },
      )
    },

    broll: (ctx) =>
      runBroll(media(ctx, ctx.assets.broll), {
        picks: ctx.job.broll,
        config: ctx.job.profile.stages.broll,
      }),

    assemble: (ctx, { script, voice, images, broll }) =>
      assembleProject(
        {
          jobId: ctx.job.jobId,
          jobDir: ctx.jobDir,
          assets: {
            ...(existsSync(ctx.assets.audio) ? { audio: ctx.assets.audio } : {}),
            ...(existsSync(ctx.assets.media) ? { media: ctx.assets.media } : {}),
            ...(existsSync(ctx.assets.broll) ? { broll: ctx.assets.broll } : {}),
          },
          nodeModules: deps.nodeModules,
          musicBed: deps.musicBed,
          musicDir: deps.musicDir,
          kit: ctx.job.profile.kit,
          timeline: voice.timeline,
          end: script.end,
          sourceLabel: hostOf(ctx.job.canonicalUrl),
          urls: script.urls,
          images: images.images,
          clips: broll.clips,
          facts: script.facts,
        },
        { exec, logger: ctx.log },
      ),

    author: (ctx, { reel, assembled }) => {
      const llm = ctx.makeLlm(buildAuthorSystem(ctx.slots.prompt, reel, loadKitSource()))
      return runAuthor(
        {
          jobId: ctx.job.jobId,
          itemId: ctx.job.itemId,
          profile: ctx.job.profile,
          callRole: (role, content) => llm.callRole(role, content),
          prompt: ctx.slots.prompt,
          hasPrompt: ctx.slots.hasPrompt,
          promptRefs: ctx.slots.promptRefs,
          meter: ctx.meter,
          workspace: createJobWorkspace({
            jobDir: ctx.jobDir,
            renderUrl: deps.renderUrl,
            writeData: assembled.writeData,
          }),
          logger: ctx.log,
        },
        reel,
      )
    },

    finalize: (ctx, { authored, assembled }) => finalizeProject(ctx.jobDir, authored, assembled),

    render: (ctx) => deps.render.render(ctx.jobDir),

    encode: (ctx) => deps.render.encode(ctx.jobDir, ctx.job.profile.encode),
  }
}
