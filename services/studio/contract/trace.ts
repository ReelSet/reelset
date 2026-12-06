import { z } from 'zod'

/**
 * The run trace: everything that went into one craft reel's script and narration. It carries
 * prompt and script text, so it only ever travels from the box to private storage and to admins:
 * never into the report, `pipeline_meta`, logs or git.
 */
export const TRACE_VERSION = 1
export const TRACE_FILE = 'trace.json'
export const TRACE_STRING_MAX = 200_000
export const TRACE_MAX_BYTES = 12 * 1024 * 1024
export const TRUNCATION_MARK = '\n[trace: truncated]'

const count = z.number().min(0)
const text = z.string()
const sha = z.string().regex(/^[0-9a-f]{64}$/)

export const traceUsageSchema = z.object({
  input: count,
  output: count,
  cacheRead: count,
  cacheWrite: count,
})

export const tracePromptRefSchema = z.object({
  slot: text,
  name: text,
  version: z.number().int().min(0),
  sha256: sha,
})
export type TracePromptRef = z.infer<typeof tracePromptRefSchema>

export const traceCallSchema = z.object({
  seq: z.number().int().min(1),
  stage: text,
  role: text,
  label: text.nullable(),
  model: text,
  apiModel: text.nullable(),
  /** Key into `systems`: the shared system text is stored once per distinct text. */
  systemSha: sha,
  user: text,
  /** The visible reply only: thinking blocks are never kept. */
  reply: text.nullable(),
  error: text.nullable(),
  prompts: z.array(tracePromptRefSchema),
  usage: traceUsageSchema,
  usd: count,
  ms: count,
  attempts: z.number().int().min(0),
  stop: text.nullable(),
  at: text,
})
export type TraceCall = z.infer<typeof traceCallSchema>

export const traceChunkSchema = z.object({
  id: text,
  source: text,
  label: text.nullable(),
  sourceUrl: text.nullable(),
  text,
})

export const traceDocumentSchema = z.object({
  url: text,
  title: text,
  kind: text.nullable(),
  chars: count,
  text,
})

export const traceResearchCallSchema = z.object({
  queries: z.array(text),
  budget: z.record(z.string(), z.number()).nullable(),
  documents: z.array(traceDocumentSchema),
  warnings: z.array(text),
  costUsd: count,
  ok: z.boolean(),
})

export const traceFactSchema = z.object({
  id: text,
  kind: text,
  claim: text,
  quote: text,
  sourceUrl: text,
  counterweight: z.boolean(),
})

export const traceSceneSchema = z.object({
  id: text,
  theme: text.nullable(),
  chapter: z.number().nullable(),
  text,
  facts: z.array(text),
})

export const traceTakeSchema = z.object({
  /** Scene ids voiced in this take, in order. */
  scenes: z.array(text),
  chars: count,
})

export const traceVoiceAttemptSchema = z.object({
  engine: z.enum(['qwen', 'edge']),
  voice: text,
  rate: text,
  ok: z.boolean(),
  error: text.nullable(),
  ms: count,
  /** What the engine was handed, per scene: the spoken text, not the marked-up script text. */
  segments: z.array(z.object({ sceneId: text, text })),
  /** The take grouping the Qwen service applies (same rule as `group_parts`); null for edge. */
  takes: z.array(traceTakeSchema).nullable(),
  gpuUsd: count,
  audioSeconds: count.nullable(),
})
export type TraceVoiceAttempt = z.infer<typeof traceVoiceAttemptSchema>

export const traceVoiceSchema = z.object({
  engine: z.enum(['qwen', 'edge']),
  voice: text,
  rate: text,
  fallbackUsed: z.boolean(),
  gpuUsd: count,
  audioSeconds: count,
  fps: count,
  durationInFrames: count,
  attempts: z.array(traceVoiceAttemptSchema),
  /** Per-scene clip spans on the reel's clock, in frames. */
  clips: z.array(z.object({ sceneId: text, from: count, durationInFrames: count, words: count })),
})

export const runTraceSchema = z.object({
  v: z.literal(TRACE_VERSION),
  jobId: text,
  itemId: text,
  createdAt: text,
  inputs: z.object({
    title: text,
    source: text,
    canonicalUrl: text,
    profile: text,
    promptSet: text,
    kitVersion: z.number().int(),
    roles: z.record(
      z.string(),
      z.object({
        model: text,
        apiModel: text.nullable(),
        maxTokens: z.number(),
        effort: text.nullable(),
        thinking: text.nullable(),
      }),
    ),
    evidence: text.nullable(),
    angle: z.object({ hook: text.nullable(), summary: text.nullable() }).nullable(),
    mentions: z.array(z.object({ source: text, url: text, title: text.nullable() })),
    images: count,
    broll: count,
    prompts: z.array(tracePromptRefSchema),
  }),
  research: z.object({
    evidence: z.object({
      requested: z.array(z.object({ source: text, url: text, title: text.nullable() })),
      chunks: z.array(traceChunkSchema),
    }),
    background: z.array(traceResearchCallSchema),
    ledger: z
      .object({
        facts: z.array(traceFactSchema),
        documents: z.array(z.object({ url: text, title: text, kind: text })),
      })
      .nullable(),
  }),
  plan: z.unknown().nullable(),
  hook: z.object({ chosen: text, strategy: text.nullable() }).nullable(),
  systems: z.record(z.string(), text),
  calls: z.array(traceCallSchema),
  script: z
    .object({
      title: text,
      chapters: z.array(text),
      caption: text,
      scenes: z.array(traceSceneSchema),
    })
    .nullable(),
  gate: z.object({ ok: z.boolean(), reasons: z.array(text), warnings: z.array(text) }).nullable(),
  fallbacks: z.array(z.object({ sceneId: text, reason: text })),
  voice: traceVoiceSchema.nullable(),
  /** True when any string was cut to fit the size caps. */
  truncated: z.boolean(),
})
export type RunTrace = z.infer<typeof runTraceSchema>

/** Cuts one string to `max` characters and marks the cut. */
export function capString(value: string, max: number = TRACE_STRING_MAX): string {
  if (value.length <= max) return value
  return `${value.slice(0, Math.max(0, max - TRUNCATION_MARK.length))}${TRUNCATION_MARK}`
}
