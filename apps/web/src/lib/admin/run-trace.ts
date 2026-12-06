import { z } from 'zod'

/**
 * The run trace the studio box writes for each craft reel (services/studio/contract/trace.ts).
 * This is the admin panel's own copy of that shape: the web app does not import the box code.
 * It holds prompt and script text, so it only ever reaches admins.
 */
export const TRACE_VERSION = 1

/** The day traces started being kept; older craft reels only have their prompt pins. */
export const TRACES_START_DATE = '6 Dec 2026'

const text = z.string()
const count = z.number().min(0)
const sha = z.string()

const promptRef = z.object({
  slot: text,
  name: text,
  version: z.number().int().min(0),
  sha256: sha,
})

const call = z.object({
  seq: z.number().int(),
  stage: text,
  role: text,
  label: text.nullable(),
  model: text,
  apiModel: text.nullable(),
  systemSha: sha,
  user: text,
  reply: text.nullable(),
  error: text.nullable(),
  prompts: z.array(promptRef),
  usage: z.object({ input: count, output: count, cacheRead: count, cacheWrite: count }),
  usd: count,
  ms: count,
  attempts: z.number().int().min(0),
  stop: text.nullable(),
  at: text,
})

const mention = z.object({ source: text, url: text, title: text.nullable() })

const voiceAttempt = z.object({
  engine: z.enum(['qwen', 'edge']),
  voice: text,
  rate: text,
  ok: z.boolean(),
  error: text.nullable(),
  ms: count,
  segments: z.array(z.object({ sceneId: text, text })),
  takes: z.array(z.object({ scenes: z.array(text), chars: count })).nullable(),
  gpuUsd: count,
  audioSeconds: count.nullable(),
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
    mentions: z.array(mention),
    images: count,
    broll: count,
    prompts: z.array(promptRef),
  }),
  research: z.object({
    evidence: z.object({
      requested: z.array(mention),
      chunks: z.array(
        z.object({
          id: text,
          source: text,
          label: text.nullable(),
          sourceUrl: text.nullable(),
          text,
        }),
      ),
    }),
    background: z.array(
      z.object({
        queries: z.array(text),
        budget: z.record(z.string(), z.number()).nullable(),
        documents: z.array(
          z.object({
            url: text,
            title: text,
            kind: text.nullable(),
            chars: count,
            text,
          }),
        ),
        warnings: z.array(text),
        costUsd: count,
        ok: z.boolean(),
      }),
    ),
    ledger: z
      .object({
        facts: z.array(
          z.object({
            id: text,
            kind: text,
            claim: text,
            quote: text,
            sourceUrl: text,
            counterweight: z.boolean(),
          }),
        ),
        documents: z.array(z.object({ url: text, title: text, kind: text })),
      })
      .nullable(),
  }),
  plan: z.unknown().nullable(),
  hook: z.object({ chosen: text, strategy: text.nullable() }).nullable(),
  systems: z.record(z.string(), text),
  calls: z.array(call),
  script: z
    .object({
      title: text,
      chapters: z.array(text),
      caption: text,
      scenes: z.array(
        z.object({
          id: text,
          theme: text.nullable(),
          chapter: z.number().nullable(),
          text,
          facts: z.array(text),
        }),
      ),
    })
    .nullable(),
  gate: z.object({ ok: z.boolean(), reasons: z.array(text), warnings: z.array(text) }).nullable(),
  fallbacks: z.array(z.object({ sceneId: text, reason: text })),
  voice: z
    .object({
      engine: z.enum(['qwen', 'edge']),
      voice: text,
      rate: text,
      fallbackUsed: z.boolean(),
      gpuUsd: count,
      audioSeconds: count,
      fps: count,
      durationInFrames: count,
      attempts: z.array(voiceAttempt),
      clips: z.array(
        z.object({ sceneId: text, from: count, durationInFrames: count, words: count }),
      ),
    })
    .nullable(),
  truncated: z.boolean(),
})
export type RunTrace = z.infer<typeof runTraceSchema>
export type TraceCall = RunTrace['calls'][number]
export type TraceVoiceAttempt = z.infer<typeof voiceAttempt>

export const PROMPT_STATUSES = ['ok', 'mismatch', 'missing'] as const
export type PromptStatus = (typeof PROMPT_STATUSES)[number]

/** One prompt a reel pinned, with the stored row it was checked against. */
export type PromptView = {
  slot: string
  name: string
  version: number
  /** The hash the render recorded when it ran. */
  pinnedSha: string
  /** The hash stored with the row now, or null when the row is gone. */
  storedSha: string | null
  status: PromptStatus
  content: string | null
}

export type TraceState =
  | { state: 'ok'; trace: RunTrace; bytes: number }
  /** No pointer on the render: it was made before traces were kept. */
  | { state: 'none' }
  /** A pointer, but nothing to read: the object is gone or no bucket is bound here. */
  | { state: 'missing'; reason: 'object_gone' | 'no_bucket' }
  | { state: 'invalid'; reason: string }

export type TracePageData = {
  render: {
    id: string
    itemId: string
    itemTitle: string
    status: string
    createdAt: string
    finishedAt: string | null
    profile: string | null
    promptSet: string | null
    kitVersion: number | null
    totalUsd: number | null
  }
  trace: TraceState
  prompts: PromptView[]
  script: { hook: string; beats: { text: string; visualType: string }[]; outro: string } | null
}

export const traceApiPath = (renderId: string) => `/api/admin/trace/${renderId}`

/** A call's place in the run: calls group by the stage that was running. */
export function callsByStage(calls: readonly TraceCall[]): { stage: string; calls: TraceCall[] }[] {
  const groups: { stage: string; calls: TraceCall[] }[] = []
  for (const c of calls) {
    const last = groups[groups.length - 1]
    if (last && last.stage === c.stage) last.calls.push(c)
    else groups.push({ stage: c.stage, calls: [c] })
  }
  return groups
}

/** Where a call's system text came from, or null when the trace lost it. */
export function systemOf(trace: RunTrace, call: TraceCall): string | null {
  return trace.systems[call.systemSha] ?? null
}

export type TraceTotals = { calls: number; usd: number; input: number; output: number; ms: number }

export function traceTotals(calls: readonly TraceCall[]): TraceTotals {
  return calls.reduce<TraceTotals>(
    (t, c) => ({
      calls: t.calls + 1,
      usd: t.usd + c.usd,
      input: t.input + c.usage.input,
      output: t.output + c.usage.output,
      ms: t.ms + c.ms,
    }),
    { calls: 0, usd: 0, input: 0, output: 0, ms: 0 },
  )
}

export const fmtTokens = (n: number): string =>
  n >= 10_000 ? `${(n / 1000).toFixed(1)}k` : n.toLocaleString('en-US')

/** The first line of a long text, clipped: what a collapsed block shows. */
export function previewOf(value: string, max = 160): string {
  const flat = value.replace(/\s+/g, ' ').trim()
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat
}

/** Field paths of the first schema problems, never the values. */
export function issuePaths(error: z.ZodError, max = 3): string {
  return error.issues
    .slice(0, max)
    .map((i) => i.path.join('.') || '(root)')
    .join(', ')
}

const pinSchema = z.object({
  slot: z.string(),
  name: z.string(),
  version: z.number().int().min(0),
  sha256: z.string(),
})

/** The prompt pins in a render's pipeline_meta: anything malformed is dropped. */
export function promptPinsOf(meta: unknown): z.infer<typeof pinSchema>[] {
  const list =
    typeof meta === 'object' && meta !== null ? (meta as Record<string, unknown>).prompts : null
  if (!Array.isArray(list)) return []
  return list.flatMap((entry) => {
    const parsed = pinSchema.safeParse(entry)
    return parsed.success ? [parsed.data] : []
  })
}
