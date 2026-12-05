import { plainNarration } from './text'
import type { FactLedger, StudioScript } from './shared'

export const QWEN_VOICE = 'genz'
export const QWEN_MAX_SEGMENTS = 24
export const QWEN_MAX_SEGMENT_CHARS = 600
export const QWEN_MAX_TOTAL_CHARS = 4000

/** Acronyms the voice says as a word; every other all-caps token is spelled letter by letter. */
export const SAID_AS_WORDS = new Set(['NASA', 'NIST', 'NATO'])

/** Spoken forms for tokens a plain letter split would get wrong. */
export const SPOKEN_OVERRIDES: Record<string, string> = {
  'ML-KEM': 'M-L-K-E-M',
  'ML-DSA': 'M-L-D-S-A',
}

const ALL_CAPS = /^\p{Lu}{2,6}$/u
const DOTTED_CORE = /^\p{Lu}(?:\.\p{Lu})+$/u
const EDGES = /^([^\p{L}\p{N}]*)(.*?)([^\p{L}\p{N}]*)$/u

export function spellToken(token: string): string {
  const [, lead = '', core = '', trail = ''] = EDGES.exec(token) ?? []
  const override = SPOKEN_OVERRIDES[core]
  if (override) return `${lead}${override}${trail}`
  if (DOTTED_CORE.test(core)) return `${lead}${core.replace(/\./g, '-')}${trail}`
  if (ALL_CAPS.test(core) && !SAID_AS_WORDS.has(core)) {
    return `${lead}${core.split('').join('-')}${trail}`
  }
  return token
}

export function spellAcronyms(text: string): string {
  return text.split(/\s+/).filter(Boolean).map(spellToken).join(' ')
}

const SHOWN_SPOKEN = /\{([^|{}]*)\|([^{}]*)\}/g

/** What the narrator says for one scene: the spoken half of {shown|spoken}, no markup, acronyms spelled. */
export function sceneSpeech(text: string): string {
  const spoken = text.replace(SHOWN_SPOKEN, (_all, _shown: string, said: string) => said)
  return spellAcronyms(plainNarration(spoken)).replace(/\s+/g, ' ').trim()
}

/** One segment per scene, so the voice model pauses between them like prod's hook, beats and outro. */
export function speechSegments(script: Pick<StudioScript, 'scenes'>): string[] {
  return script.scenes.map((s) => sceneSpeech(s.text)).filter(Boolean)
}

export function speechProblems(segments: string[]): string[] {
  const problems: string[] = []
  if (segments.length < 1 || segments.length > QWEN_MAX_SEGMENTS) {
    problems.push(`${segments.length} segments; the Qwen service takes 1 to ${QWEN_MAX_SEGMENTS}`)
  }
  segments.forEach((s, i) => {
    if (s.length > QWEN_MAX_SEGMENT_CHARS) {
      problems.push(`segment ${i + 1} has ${s.length} characters (limit ${QWEN_MAX_SEGMENT_CHARS})`)
    }
  })
  const total = segments.reduce((n, s) => n + s.length, 0)
  if (total > QWEN_MAX_TOTAL_CHARS) {
    problems.push(`${total} characters in total (limit ${QWEN_MAX_TOTAL_CHARS})`)
  }
  return problems
}

export type QwenStitch = {
  pause: number
  edgePause: number
  trim: 'words' | 'level' | 'off'
  trimDb: number
  leadKeep: number
  tailKeep: number
  fadeInMs: number
  fadeOutMs: number
  tailBuffer: string
}
export type QwenTakes = { maxTakes: number; natural: boolean; stitch: QwenStitch }

/** The take settings prod's render worker sends (workers/render/src/chatterbox.ts QWEN_TAKES). */
export const QWEN_TAKES: QwenTakes = {
  maxTakes: 4,
  natural: true,
  stitch: {
    pause: 0.35,
    edgePause: 0.55,
    trim: 'level',
    trimDb: -45,
    leadKeep: 0.06,
    tailKeep: 0.04,
    fadeInMs: 10,
    fadeOutMs: 18,
    tailBuffer: 'okay.',
  },
}

export function qwenRequest(
  segments: string[],
  voice: string = QWEN_VOICE,
): Record<string, unknown> {
  return {
    segments,
    voice,
    chunks: Math.max(1, Math.min(QWEN_TAKES.maxTakes, segments.length)),
    natural: QWEN_TAKES.natural,
    stitch: QWEN_TAKES.stitch,
  }
}

/** The deployed endpoint: QWEN_TTS_URL, else the dev address with its "-dev" suffix removed. */
export function qwenEndpoint(env: { get(name: string): string | undefined }): string | null {
  const direct = env.get('QWEN_TTS_URL')
  const base = direct ?? env.get('QWEN_DEV_URL')?.replace(/-web-dev\./, '-web.')
  if (!base) return null
  return /\/synthesize\/?$/.test(base) ? base : `${base.replace(/\/+$/, '')}/synthesize`
}

export type QwenNarration = {
  audio: Uint8Array
  words: { text: string; start: number; end: number }[]
  seconds: number
  costUsd: number
  meta: Record<string, unknown>
}

export function parseQwenResponse(body: unknown): QwenNarration {
  const b = (body ?? {}) as Record<string, unknown>
  if (typeof b.audioBase64 !== 'string' || b.audioBase64.length === 0) {
    throw new Error('the Qwen service returned no audio')
  }
  const words = Array.isArray(b.words) ? (b.words as QwenNarration['words']) : []
  const { audioBase64: _audio, words: _words, ...meta } = b
  return {
    audio: Uint8Array.from(Buffer.from(b.audioBase64, 'base64')),
    words,
    seconds: typeof b.audioSeconds === 'number' ? b.audioSeconds : 0,
    costUsd: typeof b.gpuUsd === 'number' ? b.gpuUsd : 0,
    meta,
  }
}

export const QWEN_TIMEOUT_MS = 8 * 60 * 1000

/** Calls the deployed Qwen narrator once for a whole script and returns audio plus word timings. */
export async function narrateWithQwen(opts: {
  url: string
  token: string
  segments: string[]
  voice?: string
  fetchImpl?: typeof fetch
  timeoutMs?: number
}): Promise<QwenNarration> {
  const call = opts.fetchImpl ?? fetch
  const response = await call(opts.url, {
    method: 'POST',
    headers: { authorization: `Bearer ${opts.token}`, 'content-type': 'application/json' },
    body: JSON.stringify(qwenRequest(opts.segments, opts.voice)),
    signal: AbortSignal.timeout(opts.timeoutMs ?? QWEN_TIMEOUT_MS),
  })
  if (!response.ok) throw new Error(`the Qwen service answered ${response.status}`)
  return parseQwenResponse(await response.json())
}

export type Reference = { host: string; title: string }
export const MAX_REFERENCES = 6

const hostOf = (url: string): string | null => {
  try {
    return new URL(url).hostname.replace(/^www\./, '')
  } catch {
    return null
  }
}

export type ReferenceLink = Reference & { url: string; kind: 'news' | 'concept' }

/** The pages the script cites, in the order they are first cited, one per page, for the closing card. */
export function referenceLinksFor(
  script: Pick<StudioScript, 'scenes'>,
  ledger: Pick<FactLedger, 'facts' | 'documents'>,
): ReferenceLink[] {
  const fact = new Map(ledger.facts.map((f) => [f.id, f]))
  const document = new Map(ledger.documents.map((d) => [d.url, d]))
  const seen = new Set<string>()
  const out: ReferenceLink[] = []
  for (const scene of script.scenes) {
    for (const id of scene.facts) {
      const cited = fact.get(id)
      const url = cited?.sourceUrl
      if (!cited || !url || seen.has(url)) continue
      const host = hostOf(url)
      if (!host) continue
      seen.add(url)
      const doc = document.get(url)
      out.push({
        host,
        title: (doc?.title ?? '').trim() || host,
        url,
        kind: doc?.kind ?? cited.kind,
      })
    }
  }
  return out.slice(0, MAX_REFERENCES)
}

export function referencesFor(
  script: Pick<StudioScript, 'scenes'>,
  ledger: Pick<FactLedger, 'facts' | 'documents'>,
): Reference[] {
  return referenceLinksFor(script, ledger).map(({ host, title }) => ({ host, title }))
}
