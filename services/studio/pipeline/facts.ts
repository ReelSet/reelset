import type { StageDeps } from './deps'
import { extractJson } from './json'
import { renderPrompt, type PromptSet } from './prompts'
import {
  claimCoveredByQuote,
  untrusted,
  verifyQuote,
  type Fact,
  type FactLedger,
  type NewsEvidence,
  type TeachingPlan,
} from './shared'
import { clip, hostOf, round } from './text'

export const MAX_DOC_CHARS = 30_000
export const MAX_DOCS = 12
export const MAX_FACTS = 40
export const MAX_CANDIDATES = 60
export const QUOTE_MIN = 25
export const QUOTE_MAX = 300
const CLAIM_MAX = 300
const MIN_NEWS_DOCS = 6
const MAX_ATTEMPTS = 2
const MIN_QUOTE_WORDS = 5
const MIN_QUOTE_LETTERS = 15
const BOILERPLATE_DOCS = 3
const BOILERPLATE_MAX_WORDS = 8
const MIN_CONTENT_SHARE = 0.3
const MIN_CONTENT_WORDS = 3
const NEGATION_WINDOW = 8
const DEBUG_FILE = 'facts-debug.json'

export type FactsGateRule = 'thin_ledger' | 'no_concept_fact' | 'counterweight_not_verified'

/** The facts gate refused the ledger. The rule id is safe to log; the message carries claim text. */
export class FactsGateError extends Error {
  constructor(
    readonly rule: FactsGateRule,
    message: string,
  ) {
    super(message)
    this.name = 'FactsGateError'
  }
}

export type Kind = 'news' | 'concept'
export type Doc = { url: string; title: string; text: string; researchKind?: string }
export type KindedDoc = Doc & { kind: Kind }

const AUTHORITY_HOSTS = [
  'nist.gov',
  'nsa.gov',
  'cisa.gov',
  'wikipedia.org',
  'cloudflare.com',
  'ibm.com',
  'arxiv.org',
]
const AUTHORITY_SUFFIXES = ['.gov', '.edu']

/** Mirrors services/research/research/config.py is_authority. */
export function isAuthority(url: string): boolean {
  let host = ''
  try {
    host = new URL(url).hostname.toLowerCase().replace(/\.$/, '')
  } catch {
    return false
  }
  if (!host) return false
  if (AUTHORITY_SUFFIXES.some((s) => host.endsWith(s))) return true
  return AUTHORITY_HOSTS.some((h) => host === h || host.endsWith(`.${h}`))
}


export type Candidate = { doc: number | null; quote: string; claim: string }

export type DropReason =
  | 'malformed entry'
  | 'quote length'
  | 'quote too thin (under 5 words or 15 letters)'
  | 'quote is mostly short or filler words'
  | 'quote looks like page boilerplate (repeated, no sentence)'
  | 'claim length'
  | 'quote not found in any document'
  | 'claim not covered by quote'
  | 'duplicate quote'
  | 'over the ledger cap'

export type Dropped = { reason: DropReason; quote: string; claim: string }
export type Verified = { cand: Candidate; doc: KindedDoc; docIndex: number; also: number }

const DUMP_KINDS = 'article|comments|readme|release|issue|search-page|page|repo|discussion|video'
const DUMP_HEADER = new RegExp(
  `^\\[(${DUMP_KINDS}), [^\\],]+(?:, part \\d+ of \\d+)?\\] (.*) \\(source: (\\S+)\\)$`,
)

/**
 * The news pages of a research dump. Dump mode adds each page to the evidence as chunks whose text is
 * "[kind, host] title (source: url)\n<part>". Only those chunks count: they hold the page text
 * itself, never a model-written statement, and the story text that came with the item has no url.
 */
export function newsDocuments(evidence: NewsEvidence): Doc[] {
  const byUrl = new Map<string, { title: string; kind: string; parts: string[] }>()
  for (const chunk of evidence.chunks) {
    const url = chunk.sourceUrl
    if (!url) continue
    const newline = chunk.text.indexOf('\n')
    if (newline < 0) continue
    const header = DUMP_HEADER.exec(chunk.text.slice(0, newline))
    if (!header || header[3] !== url || header[1] !== chunk.label) continue
    const body = chunk.text.slice(newline + 1).trim()
    if (!body) continue
    const doc = byUrl.get(url) ?? {
      title: (header[2] ?? '').trim(),
      kind: header[1] ?? '',
      parts: [],
    }
    doc.parts.push(body)
    byUrl.set(url, doc)
  }
  return [...byUrl].map(([url, d]) => ({
    url,
    title: d.title && d.title !== url ? d.title : url,
    text: d.parts.join('\n\n'),
    researchKind: d.kind,
  }))
}

function authorityFirst<T extends { url: string }>(docs: T[]): T[] {
  return docs
    .map((doc, i) => ({ doc, i, rank: isAuthority(doc.url) ? 0 : 1 }))
    .sort((a, b) => a.rank - b.rank || a.i - b.i)
    .map((e) => e.doc)
}

/** At most MAX_DOCS in all, news first. Each kind gets half the room, and a short kind lends the rest. */
export function selectDocuments(news: Doc[], concept: Doc[]): KindedDoc[] {
  const seen = new Set<string>()
  const fresh = (docs: Doc[]) =>
    docs.filter((d) => {
      if (!d.text.trim() || seen.has(d.url)) return false
      seen.add(d.url)
      return true
    })
  const newsDocs = authorityFirst(fresh(news))
  const conceptDocs = authorityFirst(fresh(concept))
  const newsTake = Math.min(newsDocs.length, Math.max(MIN_NEWS_DOCS, MAX_DOCS - conceptDocs.length))
  const conceptTake = Math.min(conceptDocs.length, MAX_DOCS - newsTake)
  return [
    ...newsDocs.slice(0, newsTake).map((d) => ({ ...d, kind: 'news' as const })),
    ...conceptDocs.slice(0, conceptTake).map((d) => ({ ...d, kind: 'concept' as const })),
  ]
}

function planSummary(plan: TeachingPlan): string {
  const lines = [`Big question: ${plan.bigQuestion}`, 'Steps:']
  for (const step of plan.steps) {
    const needs = [
      step.needs.newsFactHint ? `news: ${step.needs.newsFactHint}` : '',
      step.needs.conceptQuery ? `background: ${step.needs.conceptQuery}` : '',
    ].filter(Boolean)
    lines.push(
      `- ${step.concept}: ${step.gloss}${needs.length ? ` (needs ${needs.join('; ')})` : ''}`,
    )
  }
  lines.push(`Counterweight: ${plan.counterweight ?? 'none'}`)
  return lines.join('\n')
}


export function buildUserPrompt(prompts: PromptSet, plan: TeachingPlan, docs: KindedDoc[]): string {
  return renderPrompt(prompts, 'studio.facts.task', {
    planBlock: untrusted('teaching plan', 'plan', planSummary(plan)),
    documents: docs
      .map(
        (d, i) =>
          `${untrusted(
            `document ${i + 1} (${d.kind === 'news' ? 'news' : 'background'}): ${clip(d.title, 100)}`,
            d.url,
            d.text.slice(0, MAX_DOC_CHARS),
          )}\n\n`,
      )
      .join(''),
  })
}

export function systemPrompt(prompts: PromptSet): string {
  return renderPrompt(prompts, 'studio.facts.system', { maxCandidates: MAX_CANDIDATES })
}

export function retryPrompt(prompts: PromptSet, user: string): string {
  return renderPrompt(prompts, 'studio.facts.retry', { user })
}

export function parseCandidates(
  text: string,
): { candidates: Candidate[]; malformed: number } | { error: string } {
  let raw: unknown
  try {
    raw = extractJson(text)
  } catch {
    return { error: 'the answer is not a valid JSON object' }
  }
  const list = (raw as { facts?: unknown } | null)?.facts
  if (!Array.isArray(list)) return { error: 'the JSON object has no "facts" array' }
  const candidates: Candidate[] = []
  let malformed = 0
  for (const entry of list.slice(0, MAX_CANDIDATES * 2)) {
    const e = entry as { doc?: unknown; quote?: unknown; claim?: unknown } | null
    if (!e || typeof e.quote !== 'string' || typeof e.claim !== 'string') {
      malformed++
      continue
    }
    const doc = typeof e.doc === 'number' ? e.doc : Number(e.doc)
    candidates.push({
      doc: Number.isInteger(doc) && doc > 0 ? doc : null,
      quote: e.quote,
      claim: e.claim,
    })
  }
  return { candidates, malformed }
}

function dedupeKey(quote: string): string {
  return quote
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
}

/** Finds the document a quote is verbatim in and how many other documents have it too. Only a match
 * decides the credit, never the model's tag: an authoritative host first, then a news document before
 * a background one, then the first in document order. A quote that several outlets carry is
 * corroborated, not boilerplate. */
function locate(quote: string, docs: KindedDoc[]): { index: number; others: number } {
  const hits = docs.flatMap((d, i) => (verifyQuote(quote, [d]) ? [i] : []))
  if (hits.length === 0) return { index: -1, others: 0 }
  const rank = (i: number) => {
    const d = docs[i]
    return (d && isAuthority(d.url) ? 0 : 2) + (d?.kind === 'news' ? 0 : 1)
  }
  const best = [...hits].sort((x, y) => rank(x) - rank(y) || x - y)[0] ?? -1
  return { index: best, others: hits.length - 1 }
}

const FILLER = new Set(
  (
    'that this with from have been were will would could should their there which about also than ' +
    'then them they what when your into over such only more most some very says said here does ' +
    'just like many much each other both any'
  ).split(' '),
)
const SENTENCE_PUNCTUATION = /[.!?\u2026]["'\u201D\u2019)\]]*(?:\s|$)/

function contentShare(quote: string): { words: number; share: number } {
  const tokens = quote.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []
  const words = tokens.filter((t) => t.length >= 4 && !FILLER.has(t)).length
  return { words, share: tokens.length === 0 ? 0 : words / tokens.length }
}

const countLetters = (text: string) => (text.match(/\p{L}/gu) ?? []).length

export function verifyCandidates(
  candidates: Candidate[],
  docs: KindedDoc[],
): { kept: Verified[]; dropped: Dropped[] } {
  let kept: (Verified & { key: string })[] = []
  const dropped: Dropped[] = []
  for (const raw of candidates) {
    const quote = raw.quote.replace(/\s+/g, ' ').trim()
    const claim = raw.claim.replace(/\s+/g, ' ').trim()
    const drop = (reason: DropReason) => dropped.push({ reason, quote, claim })
    if (!claim || !quote) {
      drop('malformed entry')
      continue
    }
    if (quote.length < QUOTE_MIN || quote.length > QUOTE_MAX) {
      drop('quote length')
      continue
    }
    if (quote.split(' ').length < MIN_QUOTE_WORDS || countLetters(quote) < MIN_QUOTE_LETTERS) {
      drop('quote too thin (under 5 words or 15 letters)')
      continue
    }
    if (claim.length > CLAIM_MAX) {
      drop('claim length')
      continue
    }
    const { index: docIndex, others } = locate(quote, docs)
    const doc = docs[docIndex]
    if (!doc) {
      drop('quote not found in any document')
      continue
    }
    const content = contentShare(quote)
    if (content.words < MIN_CONTENT_WORDS || content.share < MIN_CONTENT_SHARE) {
      drop('quote is mostly short or filler words')
      continue
    }
    if (
      others + 1 >= BOILERPLATE_DOCS &&
      !SENTENCE_PUNCTUATION.test(quote) &&
      quote.split(' ').length < BOILERPLATE_MAX_WORDS
    ) {
      drop('quote looks like page boilerplate (repeated, no sentence)')
      continue
    }
    if (!claimCoveredByQuote(claim, quote)) {
      drop('claim not covered by quote')
      continue
    }
    const key = dedupeKey(quote)
    if (kept.some((k) => k.key.includes(key))) {
      drop('duplicate quote')
      continue
    }
    const nested = kept.filter((k) => key.includes(k.key))
    for (const k of nested) {
      dropped.push({ reason: 'duplicate quote', quote: k.cand.quote, claim: k.cand.claim })
    }
    kept = kept.filter((k) => !nested.includes(k))
    kept.push({ cand: { doc: raw.doc, quote, claim }, doc, docIndex, also: others, key })
  }
  return {
    kept: kept.map(({ cand, doc, docIndex, also }) => ({ cand, doc, docIndex, also })),
    dropped,
  }
}

const STOPWORDS = new Set(
  (
    'that this with from have been were will would could should their there which about also than ' +
    'then them they what when your into over such only more most some very says said here does ' +
    'just like many much each other both any'
  ).split(' '),
)

const stemOf = (word: string) => word.slice(0, 5)
const tokensOf = (text: string) =>
  text
    .toLowerCase()
    .replace(/[\u2018\u2019]/g, "'")
    .match(/[\p{L}\p{N}]+(?:'\p{L}+)?/gu) ?? []

const NEGATIONS = new Set(['no', 'not', 'never', 'without', 'cannot', 'nor', 'none', 'neither'])
const isNegation = (token: string) => NEGATIONS.has(token) || token.endsWith("n't")
// the nuance phrase plan.ts looks for in the news
const NUANCE_PHRASE = /\b(?:no|not an?) (?:immediate|imminent)\b|immediate,? (?:and )?widespread/i

const hasNuance = (counterweight: string) =>
  tokensOf(counterweight).some(isNegation) || NUANCE_PHRASE.test(counterweight)

const isKeyWord = (w: string) => w.length >= 4 && !STOPWORDS.has(w)

/** Key words of the counterweight (4+ letters, no stopwords). A quote must hold at least half of them,
 * and at least 2 (all of them when there are fewer). Matching is by the first 5 letters. */
export function counterweightKeywords(text: string): { words: string[]; required: number } {
  const words = [...new Set(tokensOf(text).filter(isKeyWord))]
  const required =
    words.length === 0 ? 0 : Math.min(words.length, Math.max(2, Math.ceil(words.length / 2)))
  return { words, required }
}

/**
 * How many key words of the counterweight the QUOTE holds, or 0 when it does not carry the
 * counterweight. The model-written claim is never read. It must hold the key-word threshold, at least
 * one two-word phrase of the counterweight (two key words in a row, such as "immediate, widespread"),
 * and, when the counterweight is a negation, a negation word (no, not, never, without, cannot, nor,
 * n't) within 8 words of that phrase, so the same words with the opposite meaning do not pass.
 */
const QUOTED_FRAGMENT = /(?:^|[\s(])["\u201c\u2018']([^"\u201c\u201d\u2018\u2019']{25,}?)["\u201d\u2019'](?=[\s.,;:)]|$)/

/**
 * A planner sometimes wraps the source's words in its own commentary ("a statement quoted in the
 * discussion says ... 'do not present an immediate and widespread threat' ..."). The words inside
 * the quotation marks are the counterweight; the rest is the planner talking.
 */
export function counterweightCore(counterweight: string): string {
  return QUOTED_FRAGMENT.exec(counterweight)?.[1]?.trim() ?? counterweight
}

export function quoteCarriesCounterweight(fullCounterweight: string, quote: string): number {
  const counterweight = counterweightCore(fullCounterweight)
  const { words, required } = counterweightKeywords(counterweight)
  if (required === 0) return 0
  const q = tokensOf(quote)
  const have = new Set(q.map(stemOf))
  const score = words.filter((w) => have.has(stemOf(w))).length
  if (score < required) return 0
  const cw = tokensOf(counterweight)
  const phrases = new Set<string>()
  for (let i = 0; i + 1 < cw.length; i++) {
    const [a, b] = [cw[i] ?? '', cw[i + 1] ?? '']
    if (isKeyWord(a) && isKeyWord(b)) phrases.add(`${stemOf(a)} ${stemOf(b)}`)
  }
  const nuance = hasNuance(counterweight)
  if (phrases.size === 0) return nuance && !q.some(isNegation) ? 0 : score
  const hits = q.flatMap((t, j) =>
    phrases.has(`${stemOf(t)} ${stemOf(q[j + 1] ?? '')}`) ? [j] : [],
  )
  if (hits.length === 0) return 0
  if (!nuance) return score
  const negations = q.flatMap((t, i) => (isNegation(t) ? [i] : []))
  const near = negations.some((i) => hits.some((j) => Math.abs(i - j) <= NEGATION_WINDOW))
  return near ? score : 0
}

function bestCounterweight(counterweight: string, facts: Verified[]): Verified | null {
  let best: Verified | null = null
  let bestScore = 0
  for (const v of facts) {
    if (v.doc.kind !== 'news') continue
    const score = quoteCarriesCounterweight(counterweight, v.cand.quote)
    if (score > bestScore) {
      best = v
      bestScore = score
    }
  }
  return best
}

/** The counterweight as a candidate, when the plan's text is itself a sentence of a sent news document
 * (plan.ts is told to stay close to the source). It still goes through every check. */
export function counterweightCandidate(
  counterweight: string | null,
  docs: KindedDoc[],
): Candidate | null {
  const text = counterweight?.replace(/\s+/g, ' ').trim() ?? ''
  const news = docs.filter((d) => d.kind === 'news')
  const fits = text.length >= QUOTE_MIN && text.length <= QUOTE_MAX
  const hit = fits ? verifyQuote(text, news) : null
  if (hit) return { doc: docs.findIndex((d) => d.url === hit.url) + 1, quote: text, claim: text }
  return text ? closestCounterweightSentence(text, docs) : null
}

/** Splits on sentence ends and drops a lead-in before a forum quote marker ("... today: > Our ..."). */
function sentencesOf(text: string): string[] {
  return text
    .split(/(?<=[.!?])\s+/)
    .map((s) => s.replace(/^[^>]{0,160}>\s*/, '').replace(/\s+/g, ' ').trim())
}

/**
 * A plan that paraphrased the counterweight still points at a real sentence. The best news sentence
 * (by the same key-word, phrase and negation test the gate uses) becomes the candidate; the quote is
 * a verbatim slice of a sent document and goes through every check like any other candidate.
 */
export function closestCounterweightSentence(
  counterweight: string,
  docs: KindedDoc[],
): Candidate | null {
  let best: { doc: number; sentence: string; score: number } | null = null
  docs.forEach((d, i) => {
    if (d.kind !== 'news') return
    for (const sentence of sentencesOf(d.text)) {
      if (sentence.length < QUOTE_MIN || sentence.length > QUOTE_MAX) continue
      const score = quoteCarriesCounterweight(counterweight, sentence)
      if (score > (best?.score ?? 0)) best = { doc: i + 1, sentence, score }
    }
  })
  if (!best) return null
  const { doc, sentence } = best as { doc: number; sentence: string }
  if (!verifyQuote(sentence, [docs[doc - 1]!])) return null
  return { doc, quote: sentence, claim: sentence }
}

/** Why the counterweight is missing: whether its sentence is in a sent news document. */
export function explainCounterweight(counterweight: string, docs: KindedDoc[]): string {
  const text = counterweight.replace(/\s+/g, ' ').trim()
  const hit = verifyQuote(
    text,
    docs.filter((d) => d.kind === 'news'),
  )
  if (hit) return `the sentence is in ${hostOf(hit.url)}`
  return 'the sentence is not in any news document that was sent (cut or not fetched); the plan may have paraphrased it, and the model found no verifiable sentence that says it'
}

/** Returns the error message of the first failed gate, or null. `explain` adds the reason a
 * counterweight is missing. */
export function gateFailure(
  kept: Verified[],
  counterweight: string | null,
  minFacts: number,
  explain: () => string = () => '',
): { rule: FactsGateRule; message: string } | null {
  if (kept.length < minFacts) {
    return {
      rule: 'thin_ledger',
      message: `thin ledger: ${kept.length} verified facts, need at least ${minFacts} (minFacts)`,
    }
  }
  if (!kept.some((v) => v.doc.kind === 'concept')) {
    return {
      rule: 'no_concept_fact',
      message:
        'no verified concept fact: nothing in the background documents backed a fact, so the script would have to explain how things work from memory',
    }
  }
  if (counterweight && !bestCounterweight(counterweight, kept)) {
    const why = explain()
    return {
      rule: 'counterweight_not_verified',
      message: `counterweight not verified: ${counterweight}${why ? ` (${why})` : ''}`,
    }
  }
  return null
}

export function gateProblem(
  kept: Verified[],
  counterweight: string | null,
  minFacts: number,
  explain: () => string = () => '',
): string | null {
  return gateFailure(kept, counterweight, minFacts, explain)?.message ?? null
}

/** At most `max`, one fact per document per round so no page crowds out the rest. A fact in
 * `pinned` always stays. */
export function capFacts(kept: Verified[], max: number, pinned: Verified | null): Verified[] {
  if (kept.length <= max) return kept
  const chosen = new Set<Verified>(pinned ? [pinned] : [])
  const queues = new Map<number, Verified[]>()
  for (const v of kept) queues.set(v.docIndex, [...(queues.get(v.docIndex) ?? []), v])
  const order = [...queues.keys()].sort((a, b) => a - b)
  while (chosen.size < max) {
    let progressed = false
    for (const key of order) {
      const next = queues.get(key)?.find((v) => !chosen.has(v))
      if (!next) continue
      chosen.add(next)
      progressed = true
      if (chosen.size >= max) break
    }
    if (!progressed) break
  }
  return kept.filter((v) => chosen.has(v))
}

export function explainMissing(
  counterweight: string,
  docs: KindedDoc[],
  forced: Candidate | null,
  dropped: Dropped[],
): string {
  const base = explainCounterweight(counterweight, docs)
  if (!forced) {
    return base.startsWith('the sentence is in')
      ? `${base}, but it is longer than ${QUOTE_MAX} characters, so it cannot be used as a quote`
      : base
  }
  const gone = dropped.find((d) => dedupeKey(d.quote) === dedupeKey(forced.quote))
  return gone
    ? `${base} but it was dropped (${gone.reason}), see the dropped list`
    : `${base} and was kept, but no kept quote passed the polarity checks`
}

export function countBy(items: string[]): Record<string, number> {
  const out: Record<string, number> = {}
  for (const item of items) out[item] = (out[item] ?? 0) + 1
  return out
}

export type FactsInput = { plan: TeachingPlan; newsDocs: Doc[]; conceptDocs: Doc[] }

export type FactsOptions = {
  model?: string
  effort?: string
  minFacts: number
  /** Stop before the model call when there is nothing to verify the plan against. */
  requireDocuments: boolean
}

export type DebugDump = {
  documents: KindedDoc[]
  candidates: Candidate[]
  verified: { quote: string; claim: string; source: string; kind: Kind }[]
  dropped: Dropped[]
}

export type FactsDeps = StageDeps & {
  /** Saves the pages and the rejected candidates for a person to read; returns where, or null. */
  saveDebug?: (dump: DebugDump) => Promise<string | null>
}

export type FactsRun =
  | { canned: true; costUsd: number; attempts: number }
  | {
      canned: false
      ledger: FactLedger
      /** The plan the later stages must use: without its counterweight when that was dropped. */
      plan: TeachingPlan
      /** Short ids of the degradations that did not stop the run. */
      warnings: string[]
      ordered: Verified[]
      dropped: Dropped[]
      candidates: Candidate[]
      docs: KindedDoc[]
      counters: { news: number; concept: number }
      attempts: number
      costUsd: number
      newsDocs: number
      conceptDocs: number
    }

export const DEBUG_FILE_NAME = DEBUG_FILE
export const COUNTERWEIGHT_DROPPED = 'counterweight-dropped'

export async function runFacts(
  deps: FactsDeps,
  input: FactsInput,
  opts: FactsOptions,
): Promise<FactsRun> {
  const { prompts, llm } = deps
  const { model, effort, minFacts } = opts
  const log = deps.log.child({ stage: 'studio.facts' })

  const docs = selectDocuments(input.newsDocs, input.conceptDocs)
  const sentChars = docs.reduce((n, d) => n + Math.min(d.text.length, MAX_DOC_CHARS), 0)
  const newsSent = docs.filter((d) => d.kind === 'news').length
  const warnings: string[] = []
  // With no news page there is nothing to verify the counterweight against, so the requirement goes
  // and the plan the later stages see says so; the caller's plan is left as it was.
  const dropCounterweight = newsSent === 0 && input.plan.counterweight !== null
  const plan: TeachingPlan = dropCounterweight ? { ...input.plan, counterweight: null } : input.plan
  if (dropCounterweight) {
    warnings.push(COUNTERWEIGHT_DROPPED)
    log.warn({ newsDocs: input.newsDocs.length }, 'counterweight dropped')
  }
  log.info(
    {
      model,
      effort,
      strict: opts.requireDocuments,
      minFacts,
      newsDocs: input.newsDocs.length,
      conceptDocs: input.conceptDocs.length,
      docsSent: docs.length,
      newsSent,
      sentChars,
      counterweight: plan.counterweight !== null,
      counterweightDropped: dropCounterweight,
    },
    'facts start',
  )

  if (opts.requireDocuments) {
    if (docs.length - newsSent === 0) {
      throw new Error(
        'no background documents to verify concept facts against, so nothing was sent to the model',
      )
    }
  }

  const system = systemPrompt(prompts)
  const baseUser = buildUserPrompt(prompts, plan, docs)
  let user = baseUser
  let costUsd = 0
  let attempts = 0
  let candidates: Candidate[] | null = null
  let malformed = 0
  let lastProblem = ''
  for (let attempt = 1; attempt <= MAX_ATTEMPTS && !candidates; attempt++) {
    attempts = attempt
    deps.progress?.(Math.round(((attempt - 1) / MAX_ATTEMPTS) * 80), `model call ${attempt}`)
    const out = await llm({ system, user, label: 'studio.facts', model, effort })
    costUsd += out.costUsd
    if (out.canned) {
      log.info({}, 'facts canned, nothing verified')
      return { canned: true, costUsd, attempts }
    }
    const parsed = parseCandidates(out.text)
    if ('error' in parsed) {
      lastProblem = parsed.error
      log.warn({ attempt, problem: parsed.error }, 'facts answer rejected')
      user = retryPrompt(prompts, baseUser)
      continue
    }
    candidates = parsed.candidates
    malformed = parsed.malformed
  }
  if (!candidates) {
    throw new Error(
      `the fact answer was unusable after ${attempts} attempt${attempts === 1 ? '' : 's'}: ${lastProblem}`,
    )
  }

  const forced = counterweightCandidate(plan.counterweight, docs)
  if (forced)
    log.info(
      { host: hostOf(docs[(forced.doc ?? 1) - 1]?.url ?? '') },
      'counterweight sentence found in a news document, added as a candidate',
    )
  const { kept: verified, dropped } = verifyCandidates(
    [...candidates.slice(0, MAX_CANDIDATES), ...(forced ? [forced] : [])],
    docs,
  )
  for (let i = 0; i < malformed; i++) {
    dropped.push({ reason: 'malformed entry', quote: '', claim: '' })
  }
  const byReason = countBy(dropped.map((d) => d.reason))
  log.info(
    {
      candidates: candidates.length,
      verified: verified.length,
      dropped: dropped.length,
      byReason,
      costUsd: round(costUsd, 5),
    },
    'facts verified',
  )
  for (const d of dropped) {
    log.debug({ reason: d.reason, quote: clip(d.quote, 80) }, 'candidate dropped')
  }

  const failure = gateFailure(verified, plan.counterweight, minFacts, () =>
    explainMissing(plan.counterweight ?? '', docs, forced, dropped),
  )
  if (failure) {
    log.warn(
      { rule: failure.rule, problem: clip(failure.message, 160), verified: verified.length },
      'facts gate failed',
    )
    const where = deps.saveDebug
      ? await deps.saveDebug({
          documents: docs,
          candidates,
          verified: verified.map((v) => ({
            quote: v.cand.quote,
            claim: v.cand.claim,
            source: v.doc.url,
            kind: v.doc.kind,
          })),
          dropped,
        })
      : null
    throw new FactsGateError(
      failure.rule,
      `${failure.message} (${where ? `the documents and the rejected candidates are saved in ${DEBUG_FILE}, in ${where}` : 'the documents could not be saved'})`,
    )
  }

  const pinned = plan.counterweight ? bestCounterweight(plan.counterweight, verified) : null
  const finalists = capFacts(verified, MAX_FACTS, pinned)
  for (const v of verified) {
    if (!finalists.includes(v)) {
      dropped.push({ reason: 'over the ledger cap', quote: v.cand.quote, claim: v.cand.claim })
    }
  }
  const ordered = [...finalists].sort((a, b) => a.docIndex - b.docIndex)
  const counters = { news: 0, concept: 0 }
  const ledgerFacts: Fact[] = ordered.map((v) => {
    const kind = v.doc.kind
    counters[kind]++
    return {
      id: `${kind === 'news' ? 'n' : 'c'}${counters[kind]}`,
      kind,
      claim: v.cand.claim,
      quote: v.cand.quote,
      sourceUrl: v.doc.url,
      ...(v === pinned ? { counterweight: true } : {}),
    }
  })
  const usedUrls = new Set(ledgerFacts.map((f) => f.sourceUrl))
  const ledger: FactLedger = {
    facts: ledgerFacts,
    documents: docs
      .filter((d) => usedUrls.has(d.url))
      .map((d) => ({ url: d.url, title: d.title, kind: d.kind })),
  }
  log.info(
    {
      facts: ledgerFacts.length,
      news: counters.news,
      concept: counters.concept,
      documentsUsed: ledger.documents.length,
      capped: verified.length - finalists.length,
    },
    'facts accepted',
  )
  return {
    canned: false,
    ledger,
    plan,
    warnings,
    ordered,
    dropped,
    candidates,
    docs,
    counters,
    attempts,
    costUsd,
    newsDocs: input.newsDocs.length,
    conceptDocs: input.conceptDocs.length,
  }
}
