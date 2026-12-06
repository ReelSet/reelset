import {
  CraftProfileError,
  resolveCraftProfile,
  sha256Hex,
  type ResolvedCraftProfile,
} from '@reelset/core'
import { craftProfileFixture } from '../../../packages/core/src/domain/craft-profile.fixtures'
import { fakeDb } from '../../../packages/core/src/repos/fake-db'
import { PROMPT_CATALOG } from '../../../services/studio/pipeline/prompts'
import type { CraftDeps, StudioJob, StudioReport, StudioState } from './craft'
import { RenderJobError } from './errors'
import type { StudioClient } from './studio-client'

export const SHA = 'a'.repeat(64)
export const MB = 1024 * 1024

export const PROMPT_SENTINEL = 'SENTINEL-PROMPT-TEXT-DO-NOT-LEAK'

export function makeResolved(over: Partial<ResolvedCraftProfile> = {}): ResolvedCraftProfile {
  const profile = craftProfileFixture()
  const prompt = (name: string) => ({ name, version: 1, sha256: SHA, content: PROMPT_SENTINEL })
  return {
    name: 'craft-ds',
    version: 1,
    profile,
    models: {
      'deepseek-flash': {
        id: 'deepseek-flash',
        provider: 'anthropic',
        apiModel: 'deepseek-v4-flash',
        baseUrl: 'https://api.deepseek.com/anthropic',
        keyEnv: 'DEEPSEEK_API_KEY',
        price: { input: 0.15, output: 0.6, cacheRead: 0.003, cacheWrite: 0.15 },
        vision: false,
        maxOutput: 64000,
      },
      'claude-haiku-5-5': {
        id: 'claude-haiku-5-5',
        provider: 'anthropic',
        apiModel: 'claude-haiku-5-5',
        baseUrl: null,
        keyEnv: 'CLAUDE_API_KEY',
        price: { input: 1, output: 5, cacheRead: 0.1, cacheWrite: 1.25 },
        vision: true,
        maxOutput: 8000,
      },
    },
    prompts: {
      system: prompt('craft.system'),
      guide: prompt('craft.guide'),
      examples: prompt('craft.examples'),
      planTask: prompt('craft.planTask'),
      sceneTask: prompt('craft.sceneTask'),
      fixTask: prompt('craft.fixTask'),
      reviewTask: prompt('craft.reviewTask'),
      imageCaptionTask: prompt('craft.imageCaptionTask'),
      reelContext: prompt('craft.reelContext'),
      planFeedbackInvalid: prompt('craft.planFeedback.invalid'),
      planFeedbackNotJson: prompt('craft.planFeedback.notJson'),
    },
    scriptPrompts: Object.fromEntries(
      Object.keys(PROMPT_CATALOG).map((name) => [name, prompt(name)]),
    ),
    promptSetHash: 'b'.repeat(64),
    ...over,
  }
}

export function makeReport(over: Partial<StudioReport> = {}): StudioReport {
  return {
    profile: 'craft-ds@1',
    promptSet: 'b'.repeat(64),
    kitVersion: 1,
    prompts: [{ slot: 'system', name: 'craft.system', version: 1, sha256: SHA }],
    stages: [
      { name: 'script', ms: 40_000, ok: true },
      { name: 'author', ms: 90_000, ok: true },
      { name: 'render', ms: 430_000, ok: true },
    ],
    llm: [
      {
        role: 'planner',
        model: 'deepseek-flash',
        calls: 1,
        inputTokens: 12_000,
        outputTokens: 4_000,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        costUsd: 0.0042,
        peak: false,
      },
      {
        role: 'writer',
        model: 'deepseek-flash',
        calls: 4,
        inputTokens: 80_000,
        outputTokens: 30_000,
        cacheReadTokens: 20_000,
        cacheWriteTokens: 1_000,
        costUsd: 0.031,
        peak: true,
      },
      {
        role: 'imageCaption',
        model: 'claude-haiku-5-5',
        calls: 2,
        inputTokens: 3_000,
        outputTokens: 200,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        costUsd: 0.004,
        peak: false,
      },
    ],
    totalUsd: 0.0392,
    fallbacks: [],
    gateReasons: [],
    warnings: [],
    pexelsCredits: [
      {
        creator: 'Ana Lee',
        creatorUrl: 'https://www.pexels.com/@ana',
        pageUrl: 'https://www.pexels.com/video/server-rack-1/',
      },
      {
        creator: 'Bo Chen',
        creatorUrl: 'https://www.pexels.com/@bo',
        pageUrl: 'https://www.pexels.com/video/cables-2/',
      },
    ],
    video: { bytes: 1000, durationSec: 97.3, width: 1080, height: 1920, crf: 24 },
    poster: { bytes: 50 },
    references: [],
    ...over,
  }
}

export const doneState = (over: Partial<StudioReport> = {}): StudioState => ({
  state: 'done',
  report: makeReport(over),
})

function chunkedStream(total: number, chunk = MB): ReadableStream<Uint8Array> {
  let sent = 0
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (sent >= total) return controller.close()
      const n = Math.min(chunk, total - sent)
      sent += n
      controller.enqueue(new Uint8Array(n))
    },
  })
}

export class FakeStudio implements StudioClient {
  calls: string[] = []
  submitted: StudioJob[] = []
  submitError: RenderJobError | null = null
  stateError: RenderJobError | null = null
  state_: StudioState = { state: 'running' }
  videoBytes = 1000
  videoLengthHeader: number | null = 1000
  posterBytes = 50
  failVideoDownload: RenderJobError | null = null
  /** The trace file the box serves; null means it kept none (404). */
  traceText: string | null = null
  traceError: RenderJobError | null = null
  traceLengthHeader: number | null | undefined = undefined

  async submit(job: StudioJob) {
    this.calls.push('submit')
    if (this.submitError) throw this.submitError
    this.submitted.push(job)
    return { state: 'running' as const }
  }
  async state() {
    this.calls.push('state')
    if (this.stateError) throw this.stateError
    return this.state_
  }
  async download(_jobId: string, asset: 'video' | 'poster') {
    this.calls.push(`download:${asset}`)
    if (asset === 'video') {
      if (this.failVideoDownload) throw this.failVideoDownload
      return { body: chunkedStream(this.videoBytes), contentLength: this.videoLengthHeader }
    }
    return { body: chunkedStream(this.posterBytes), contentLength: this.posterBytes }
  }
  async trace() {
    this.calls.push('trace')
    if (this.traceError) throw this.traceError
    if (this.traceText === null) return null
    const bytes = new TextEncoder().encode(this.traceText)
    return {
      body: new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(bytes)
          controller.close()
        },
      }),
      contentLength:
        this.traceLengthHeader === undefined ? bytes.byteLength : this.traceLengthHeader,
    }
  }
  async remove() {
    this.calls.push('remove')
  }
}

export function craftDeps(
  studio: StudioClient | null,
  over: Partial<CraftDeps> = {},
  resolved: ResolvedCraftProfile | Error = makeResolved(),
): CraftDeps {
  return {
    client: studio,
    settings: async () => ({
      reelPipeline: 'studio-craft',
      craftProfileName: 'craft-ds',
      studioDailySpendCapUsd: 2,
    }),
    resolveProfile: async () => {
      if (resolved instanceof Error) throw resolved
      return resolved
    },
    ...over,
  }
}

export const missingModel = () =>
  new CraftProfileError('model_missing', 'deepseek-flash for planner')

const SLOT_KIND: Record<string, string> = { system: 'system', guide: 'guide', examples: 'example' }

export type FixtureWorld = {
  profile: Record<string, unknown>
  models: Record<string, unknown>[]
  craftPrompts: Record<string, unknown>[]
  scriptPrompts: Record<string, unknown>[]
}

async function promptRow(name: string, version: number, kind: string) {
  const content = `${PROMPT_SENTINEL} ${name}@${version}`
  return { name, version, kind, content, sha256: await sha256Hex(content) }
}

/** Database rows as the repos read them: an active profile, its models, craft and script prompts. */
export async function fixtureWorld(): Promise<FixtureWorld> {
  const config = craftProfileFixture()
  const craftPrompts = await Promise.all(
    Object.entries(config.prompts).map(([slot, pin]) => {
      const [name, version] = pin.split('@') as [string, string]
      return promptRow(name, Number(version), SLOT_KIND[slot] ?? 'task')
    }),
  )
  const scriptPrompts = await Promise.all(
    Object.keys(PROMPT_CATALOG).map((name) => promptRow(name, 2, 'task')),
  )
  const model = (id: string, vision: boolean, baseUrl: string | null) => ({
    id,
    provider: 'anthropic',
    api_model: id,
    base_url: baseUrl,
    key_env: id === 'deepseek-flash' ? 'DEEPSEEK_API_KEY' : 'CLAUDE_API_KEY',
    price: { input: 1, output: 2, cacheRead: 0.1, cacheWrite: 1 },
    vision,
    max_output: 64000,
    enabled: true,
    updated_at: new Date('2026-12-05T00:00:00Z'),
  })
  return {
    profile: { id: 'cp1', name: 'craft-ds', version: 1, status: 'active', config },
    models: [
      model('deepseek-flash', false, 'https://api.deepseek.com/anthropic'),
      model('claude-haiku-5-5', true, null),
    ],
    craftPrompts,
    scriptPrompts,
  }
}

/** The real core resolver over a scripted database: what production hands the worker. */
export async function resolveFromWorld(
  world: FixtureWorld,
  log: Parameters<typeof resolveCraftProfile>[2] = undefined,
): Promise<ResolvedCraftProfile> {
  const { db } = fakeDb((sql) => {
    if (sql.includes('from "craft_profile"')) return [world.profile]
    if (sql.includes('from "llm_model"')) return world.models
    if (sql.includes('from "studio_prompt"')) {
      return sql.includes('like') ? world.scriptPrompts : world.craftPrompts
    }
    throw new Error(`unexpected statement: ${sql}`)
  })
  return resolveCraftProfile(db, 'craft-ds', log)
}
