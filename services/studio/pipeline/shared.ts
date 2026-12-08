import { plainNarration } from './text'

export const STORY_STYLES = ['news', 'educational'] as const
export type StoryStyle = (typeof STORY_STYLES)[number]
export const DEFAULT_STORY_STYLE: StoryStyle = 'news'
/** What the Story style setting starts at: the reels teach the idea, the news is the reason to care. */
export const DEFAULT_PLAN_STYLE: StoryStyle = 'educational'

export function storyStyleOf(value: unknown): StoryStyle {
  return STORY_STYLES.find((s) => s === value) ?? DEFAULT_STORY_STYLE
}

export type EvidenceChunk = {
  id: string
  mentionId?: string
  source: string
  label?: string
  sourceUrl?: string
  text: string
}

/** The slice of the Lab's evidence output that the script pipeline reads. */
export type NewsEvidence = { chunks: EvidenceChunk[]; promptChunkIds: string[] }

export type TeachingPlan = {
  style?: StoryStyle
  bigQuestion: string
  runningExample?: string
  reusedIdea?: string
  comparison?: string | null
  steps: {
    id: string
    concept: string
    gloss: string
    visual: string
    needs: { newsFactHint?: string; conceptQuery?: string }
  }[]
  conceptQueries: string[]
  counterweight: string | null
}

export type Fact = {
  id: string
  kind: 'news' | 'concept'
  claim: string
  quote: string
  sourceUrl: string
  /** Set by studio.facts on the verified fact that carries the plan's counterweight. */
  counterweight?: boolean
}

export type FactLedger = {
  facts: Fact[]
  documents: { url: string; title: string; kind: 'news' | 'concept' }[]
  /** The hand-written sample from an offline run: never verified, never to be rendered for money. */
  canned?: boolean
}

export type StudioScene = {
  id: string
  theme: 'light' | 'dark'
  chapter: number
  text: string
  facts: string[]
}

export type StudioScript = {
  title: string
  chapters: string[]
  scenes: StudioScene[]
  caption: string
  canned?: boolean
  /** The story style the writer used, so the critic reviews it the same way. */
  style?: StoryStyle
}

/** Studio reel script limits: the Supabase reference is 19 scenes, 523 words, about 2:45. */
export const STUDIO_LIMITS = { minScenes: 6, maxScenes: 7, minWords: 190, maxWords: 240 }

const MIN_QUOTE_CHARS = 25

function normaliseQuoteText(text: string): string {
  return text
    .replace(/[‘’‚‛′]/g, "'")
    .replace(/[“”„‟″]/g, '"')
    .replace(/[‐-―−]/g, '-')
    .replace(/…/g, '...')
    .replace(/ /g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase()
}

export function verifyQuote(
  quote: string,
  documents: { url: string; text: string }[],
): { url: string } | null {
  const needle = normaliseQuoteText(quote)
  if (needle.length < MIN_QUOTE_CHARS) return null
  for (const doc of documents) {
    if (normaliseQuoteText(doc.text).includes(needle)) return { url: doc.url }
  }
  return null
}

const SENTENCE_END = /[.!?\u2026]["'\u2019\u201D)\]]*$/
const ABBREVIATIONS = new Set(['mr', 'mrs', 'ms', 'dr', 'prof', 'st', 'jr', 'sr', 'vs'])
const ALL_CAPS = /^\p{Lu}{2,}(?:-\p{Lu}+)*$/u
const I_CONTRACTION = /^i['\u2019](m|ll|ve|d)$/

const NUMBER_WORDS = [
  'one',
  'two',
  'three',
  'four',
  'five',
  'six',
  'seven',
  'eight',
  'nine',
  'ten',
  'eleven',
  'twelve',
]
const TENS_WORDS = ['twenty', 'thirty', 'forty', 'fifty', 'sixty', 'seventy', 'eighty', 'ninety']
const SCALE_WORDS: Record<string, string> = {
  million: 'million',
  millions: 'million',
  billion: 'billion',
  billions: 'billion',
  trillion: 'trillion',
  trillions: 'trillion',
  thousand: 'thousand',
  thousands: 'thousand',
  hundred: 'hundred',
  hundreds: 'hundred',
  percent: 'percent',
  decade: 'decade',
  decades: 'decade',
  century: 'century',
  centuries: 'century',
}
const QUANTITY_WORDS = new Set([...Object.values(SCALE_WORDS), ...TENS_WORDS])
const NUMBER_WORD_SET = new Set(NUMBER_WORDS)
const TENS_SET = new Set(TENS_WORDS)
const UNIT_WORDS = new Set([
  ...Object.keys(SCALE_WORDS),
  'year',
  'years',
  'months',
  'weeks',
  'days',
  'hours',
  'minutes',
  'seconds',
  'times',
  'qubit',
  'qubits',
  'bit',
  'bits',
  'byte',
  'bytes',
  'digit',
  'digits',
])

// ordinary sentence openers: lowercase, so a capitalised one is never read as a name
const OPENERS = new Set(
  (
    'the a an this that these those it its they their them we us our you your i me my he she his her ' +
    'so but and or nor if when why how what who whom whose where which whether now then here there ' +
    'step think imagine picture suppose remember notice look let say today yesterday tomorrow every ' +
    'each most some many much few more less all any both another other only same such no not yes ' +
    'okay well just also even still instead once after before while until since because as at in on ' +
    'of for to with without from by like into over under about around between through during maybe ' +
    'perhaps sure first second third next last finally meanwhile anyway nothing everything something ' +
    'anything nobody everyone someone anyone never always often sometimes do does did is are was ' +
    'were can could will would should must may might have has had be being ' +
    'skip leave buy keep pick turn send copy save use try check watch wait stop go make take give ask ' +
    'tell call open close lock hit press click see run move switch swap update plan start build write ' +
    'read find get put grab hold sit trust ignore forget add drop pay bet guess count wonder hope ' +
    'follow share yes right tonight oh hey ok sorry exactly honestly really actually basically frankly plus alright anyway ' +
    'nope yep yeah nah wow whoa huh ' +
    'mr mrs ms dr prof st jr sr vs ' +
    NUMBER_WORDS.join(' ')
  ).split(' '),
)

const CONTRACTED = new Set(
  'don can won isn aren doesn didn wasn weren haven hasn hadn wouldn couldn shouldn mustn ain'.split(
    ' ',
  ),
)
const APOSTROPHE = /['\u2019]/

/** "Don't", "You're", "We're": a contraction of an opener or an auxiliary is not a name. */
function safeContraction(lower: string): boolean {
  if (!APOSTROPHE.test(lower)) return false
  const head = lower.split(APOSTROPHE)[0] ?? ''
  return OPENERS.has(head) || CONTRACTED.has(head)
}

function cleanToken(raw: string): string {
  return raw
    .replace(/^[^\p{L}\p{N}]+/u, '')
    .replace(/[^\p{L}\p{N}%]+$/u, '')
    .replace(/['\u2019]s$/i, '')
}

function endsSentence(raw: string): boolean {
  if (!SENTENCE_END.test(raw)) return false
  const bare = raw.replace(/[^\p{L}.]/gu, '')
  if (ABBREVIATIONS.has(bare.replace(/\.+$/, '').toLowerCase())) return false
  if (/^(?:\p{L}\.){2,}$/u.test(bare) || /^\p{Lu}\.$/u.test(bare)) return false
  return true
}

function quantityToken(lower: string, nextLower: string): string | null {
  const scale = SCALE_WORDS[lower]
  if (scale) return scale
  const head = lower.split('-')[0] ?? lower
  if (TENS_SET.has(head)) return head
  if (NUMBER_WORD_SET.has(lower) && UNIT_WORDS.has(nextLower)) return lower
  return null
}

/**
 * Checkable tokens of plain narration, in order: tokens with a digit; all-caps acronyms (2+ letters)
 * anywhere; capitalised words that are not an ordinary opener (mid-sentence or sentence-start); and
 * quantity words: scale words (million, billion, trillion, thousand, hundred, percent, decade,
 * century), tens words (twenty..ninety, also in "twenty-five"), and one..twelve only when the next
 * word is a unit (years, bits, qubits, digits, seconds, times, scale words ...).
 */
export function claimTokens(text: string): string[] {
  const out: string[] = []
  const push = (token: string) => {
    if (!out.includes(token)) out.push(token)
  }
  const words = text.split(/\s+/).filter(Boolean)
  let atStart = true
  for (const [i, raw] of words.entries()) {
    const token = cleanToken(raw)
    atStart = endsSentence(raw)
    if (!token) continue
    if (/\d/.test(token) || ALL_CAPS.test(token)) {
      push(token)
      continue
    }
    const lower = token.toLowerCase()
    const quantity = quantityToken(lower, cleanToken(words[i + 1] ?? '').toLowerCase())
    if (quantity) {
      push(quantity)
      continue
    }
    if (
      /^\p{Lu}/u.test(token) &&
      !OPENERS.has(lower) &&
      !I_CONTRACTION.test(lower) &&
      !safeContraction(lower)
    ) {
      push(token)
    }
  }
  return out
}

function tokenVariants(token: string): string[] {
  const lower = token.toLowerCase()
  const variants = new Set([lower])
  if (/\d/.test(token)) {
    const plain = lower.replace(/(\d),(?=\d)/g, '$1')
    variants.add(plain)
    variants.add(plain.replace(/(s|%)$/, ''))
  } else if (QUANTITY_WORDS.has(lower)) {
    variants.add(lower === 'century' ? 'centuries' : `${lower}s`)
    if (lower === 'percent') {
      variants.add('%')
      variants.add('per cent')
    }
  }
  return [...variants].filter(Boolean)
}

const WORD_CHAR = /[\p{L}\p{N}]/u
const DIGIT = /\d/

function hasBoundaries(text: string, at: number, variant: string): boolean {
  const first = variant[0] ?? ''
  const last = variant[variant.length - 1] ?? ''
  const before = text[at - 1]
  const after = text[at + variant.length]
  if (WORD_CHAR.test(first) && before && WORD_CHAR.test(before)) return false
  if (WORD_CHAR.test(last) && after && WORD_CHAR.test(after)) return false
  if (DIGIT.test(first) && before && '.,'.includes(before) && DIGIT.test(text[at - 2] ?? '')) {
    return false
  }
  if (
    DIGIT.test(last) &&
    after &&
    '.,'.includes(after) &&
    DIGIT.test(text[at + variant.length + 1] ?? '')
  ) {
    return false
  }
  return true
}

function containsToken(haystack: string, token: string): boolean {
  const lower = haystack.toLowerCase()
  const flat = lower.replace(/(\d),(?=\d)/g, '$1')
  for (const variant of tokenVariants(token)) {
    for (const text of [lower, flat]) {
      let at = text.indexOf(variant)
      while (at >= 0) {
        if (hasBoundaries(text, at, variant)) return true
        at = text.indexOf(variant, at + 1)
      }
    }
  }
  return false
}

/** True when every claim token (digits, names, quantity words) of the claim is also in the quote. */
export function claimCoveredByQuote(claim: string, quote: string): boolean {
  return claimTokens(claim.replace(/\//g, ' ')).every((token) => containsToken(quote, token))
}

export function checkCitations(script: StudioScript, ledger: FactLedger): string[] {
  const byId = new Map(ledger.facts.map((f) => [f.id, f]))
  const problems: string[] = []
  for (const scene of script.scenes) {
    const ids = scene.facts ?? []
    const cited: Fact[] = []
    for (const id of ids) {
      const known = byId.get(id)
      if (known) cited.push(known)
      else problems.push(`scene ${scene.id}: unknown fact id "${id}"`)
    }
    const evidence = cited.map((f) => `${f.claim}\n${f.quote}`)
    for (const token of claimTokens(plainNarration(scene.text.replace(/\//g, ' ')))) {
      if (evidence.some((e) => containsToken(e, token))) continue
      problems.push(
        cited.length === 0
          ? `scene ${scene.id}: "${token}" is a checkable claim but the scene cites no fact`
          : `scene ${scene.id}: "${token}" is not in any cited fact (${ids.join(', ')})`,
      )
    }
  }
  return problems
}

export const HYPE_WORDS = [
  'shocking',
  'game changer',
  'game-changing',
  'mind-blowing',
  'insane',
  'crazy',
  'unbelievable',
  'revolutionary',
  'jaw-dropping',
  'incredible',
  "you won't believe",
  'terrifying',
  'huge',
  'massive',
  'groundbreaking',
  'earth-shattering',
  'blow your mind',
  'nobody is talking about',
  'mind-bending',
  'next-level',
  'bombshell',
  'stunning',
  'epic',
] as const

function hypePattern(phrase: string): RegExp {
  const body = phrase
    .split(/[\s-]+/)
    .map((part) => part.replace(/'/g, "['’]?"))
    .join('[\\s-]?')
  return new RegExp(`(?<![\\p{L}\\p{N}])${body}(?![\\p{L}\\p{N}])`, 'iu')
}

const HYPE_PATTERNS = HYPE_WORDS.map((word) => ({ word, re: hypePattern(word) }))

/** The hype words (fixed list) found in plain text. */
export function hypeWordsInText(text: string): string[] {
  return HYPE_PATTERNS.filter(({ re }) => re.test(text)).map(({ word }) => word)
}

function attr(value: string): string {
  return value
    .replace(/[\r\n]+/g, ' ')
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
}

export function untrusted(label: string, url: string, text: string): string {
  const safe = text.replace(/<(\s*\/?\s*)untrusted_source/gi, '&lt;$1untrusted_source')
  return `<untrusted_source label="${attr(label)}" url="${attr(url)}">\n${safe}\n</untrusted_source>`
}
