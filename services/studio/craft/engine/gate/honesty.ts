import ts from 'typescript'
import { DISPLAY_WORDS } from './display-words'
import { isEnglishWord } from './english'
import { parseScene } from './safety'

export type HonestyFact = string | Record<string, unknown>
export type HonestyContext = {
  narration: string
  facts?: HonestyFact[]
  allow?: string[]
  sampleComponents?: string[]
  urls?: string[]
}
export type HonestyFlag = { token: string; kind: 'acronym' | 'number' | 'year'; line: number }

const DEFAULT_SAMPLE_COMPONENTS = [
  'Matrix',
  'WeightMatrix',
  'Weights',
  'Code',
  'CodeBlock',
  'CodeCard',
  'Snippet',
  'Sample',
  'SampleData',
  'Terminal',
  'Hexdump',
  'HexDump',
]
const SAMPLE_NAME =
  /^(?:sample|demo|mock|fake|example|dummy|weights?|matri(?:x|ces)|logits?|vectors?|embeddings?|tensors?|code|snippet|pseudo|hex|bits|bytes|blocks?|dump|payload|rows?|cells?)/i

const GENERIC = new Set(
  (
    'THE AND FOR BUT NOR NOT ARE WAS WERE HAS HAD HAVE CAN MAY WILL WITH FROM INTO ONTO THAN THEN ' +
    'THAT THIS THESE THOSE WHO WHAT WHEN WHY HOW ITS OUR YOUR THEIR THEY THEM YOU HIS HER ONE TWO'
  ).split(' '),
)
const CODE_WORDS = new Set(
  (
    'SELECT FROM WHERE JOIN LEFT RIGHT INNER OUTER ON INSERT INTO UPDATE DELETE SET VALUES GROUP ' +
    'ORDER BY LIMIT OFFSET HAVING NULL TRUE FALSE AND OR NOT AS IN IS LIKE RETURN CONST LET VAR ' +
    'FUNCTION IF ELSE FOR WHILE DEF CLASS IMPORT PRINT NEW TRY CATCH THROW'
  ).split(' '),
)

const WEAK_SKIP = new Set(['key', 'id', 'mode', 'variant', 'kind', 'icon', 'name', 'values'])
const SKIP_ATTRS = new Set([
  'className',
  'class',
  'style',
  'fam',
  'font',
  'fontFamily',
  'color',
  'fill',
  'stroke',
  'bg',
  'background',
  'd',
  'points',
  'viewBox',
  'transform',
  'href',
  'xlinkHref',
  'src',
  'clipPath',
  'mask',
  'filter',
  'tone',
  'anchor',
  'ease',
  'easing',
  'dur',
  'keyTimes',
  'strokeDasharray',
  'preserveAspectRatio',
])
const SKIP_PROPS = new Set([...SKIP_ATTRS, 'width', 'height', 'transition', 'boxShadow', 'border'])
const SKIP_CALLS = new Set(['at', 'img', 'clipFor'])

const CSS_FN =
  /\b(?:rgba?|hsla?|hwb|url|rotate[XYZ3d]*|translate[XYZ3d]*|scale[XYZ3d]*|skew[XY]?|matrix(?:3d)?|perspective|calc|var|[a-z-]*gradient|blur|drop-shadow|brightness|contrast|saturate|grayscale|hue-rotate|invert|sepia|cubic-bezier|steps|clamp|polygon|inset)\([^)]*\)/gi
const HEX_COLOR = /#[0-9a-fA-F]{3,8}\b/g
const PATH_DATA = /^(?=.*\d)\s*[MmLlHhVvCcSsQqTtAaZz][\s\d.,eE+\-_MmLlHhVvCcSsQqTtAaZz]*$/
const NUM_LIST = /^\s*-?\d+(?:\.\d+)?(?:[\s,]+-?\d+(?:\.\d+)?)+\s*$/
const DISPLAY_SUFFIX = new Set([
  'k',
  'm',
  'b',
  'x',
  's',
  'kb',
  'mb',
  'gb',
  'tb',
  'hz',
  'khz',
  'mhz',
  'ghz',
])
const ACRONYM = /(?<![A-Za-z0-9_])[A-Z]{3,}(?![A-Za-z0-9_])/g
const NUMBER = /(?<![\w#.])\d[\d,]*(?:\.\d+)?/g

const UNITS: Record<string, number> = {
  zero: 0,
  one: 1,
  two: 2,
  three: 3,
  four: 4,
  five: 5,
  six: 6,
  seven: 7,
  eight: 8,
  nine: 9,
  ten: 10,
  eleven: 11,
  twelve: 12,
  thirteen: 13,
  fourteen: 14,
  fifteen: 15,
  sixteen: 16,
  seventeen: 17,
  eighteen: 18,
  nineteen: 19,
}
const TENS: Record<string, number> = {
  twenty: 20,
  thirty: 30,
  forty: 40,
  fifty: 50,
  sixty: 60,
  seventy: 70,
  eighty: 80,
  ninety: 90,
}
const SCALE: Record<string, number> = { hundred: 100, thousand: 1000, million: 1e6, billion: 1e9 }
const isNumWord = (w: string) => w in UNITS || w in TENS || w in SCALE

function standardValue(words: string[]): number | undefined {
  let total = 0
  let cur = 0
  for (const w of words) {
    if (w in UNITS) cur += UNITS[w]!
    else if (w in TENS) cur += TENS[w]!
    else if (w === 'hundred') cur = Math.max(cur, 1) * 100
    else if (w in SCALE) {
      total += Math.max(cur, 1) * SCALE[w]!
      cur = 0
    } else return undefined
  }
  return total + cur
}

function smallValue(words: string[]): number | undefined {
  if (words.length === 0 || words.length > 2) return undefined
  const v = standardValue(words)
  return v !== undefined && v < 100 ? v : undefined
}

function spokenNumbers(words: string[], out: Set<string>) {
  let i = 0
  while (i < words.length) {
    if (!isNumWord(words[i]!)) {
      i += 1
      continue
    }
    let j = i
    while (j < words.length && isNumWord(words[j]!)) j += 1
    const run = words.slice(i, j)
    const point = words[j] === 'point'
    for (let a = 0; a < run.length; a++) {
      for (let b = a + 1; b <= run.length; b++) {
        const sub = run.slice(a, b)
        const v = standardValue(sub)
        if (v !== undefined) out.add(String(v))
        for (let k = 1; k < sub.length; k++) {
          const left = smallValue(sub.slice(0, k))
          const right = smallValue(sub.slice(k))
          if (left !== undefined && left >= 10 && right !== undefined) {
            out.add(String(left * 100 + right))
          }
        }
      }
    }
    if (point) {
      let k = j + 1
      let frac = ''
      while (k < words.length && words[k]! in UNITS && UNITS[words[k]!]! < 10) {
        frac += UNITS[words[k]!]
        k += 1
      }
      const intPart = standardValue(run)
      if (frac && intPart !== undefined) out.add(`${intPart}.${frac}`)
    }
    i = j
  }
}

const SUFFIXES = [
  'ations',
  'ation',
  'ings',
  'ing',
  'ions',
  'ion',
  'ers',
  'ed',
  'er',
  'es',
  'ly',
  's',
]
function stem(w: string): string {
  for (const s of SUFFIXES) {
    if (w.endsWith(s) && w.length - s.length >= 4) return w.slice(0, -s.length)
  }
  return w
}

const CONNECTORS = new Set(['of', 'the', 'and', 'for', 'a', 'an', 'to', 'in', 'on', 'with'])

function factParts(f: HonestyFact): { text: string; urls: string[] } {
  if (typeof f === 'string') return { text: f, urls: [] }
  const parts: string[] = []
  const urls: string[] = []
  const walk = (v: unknown, key: string) => {
    if (typeof v === 'string') {
      if (/url|uri/i.test(key)) urls.push(v)
      else if (!/^id$/i.test(key)) parts.push(v)
    } else if (Array.isArray(v)) v.forEach((x) => walk(x, key))
    else if (v && typeof v === 'object') {
      for (const [k, x] of Object.entries(v)) walk(x, k)
    }
  }
  walk(f, '')
  return { text: parts.join(' '), urls }
}

function hostWords(url: string): string[] {
  try {
    return new URL(url).hostname
      .toLowerCase()
      .split('.')
      .filter((w) => /^[a-z]+$/.test(w))
  } catch {
    return []
  }
}

type Corpus = {
  words: Set<string>
  stems: Set<string>
  initials: Set<string>
  numbers: Set<string>
}

function buildCorpus(ctx: HonestyContext): Corpus {
  const parts = (ctx.facts ?? []).map(factParts)
  const texts = [ctx.narration, ...parts.map((p) => p.text)]
  const corpus: Corpus = {
    words: new Set(),
    stems: new Set(),
    initials: new Set(),
    numbers: new Set(),
  }
  for (const url of [...(ctx.urls ?? []), ...parts.flatMap((p) => p.urls)]) {
    for (const w of hostWords(url)) {
      corpus.words.add(w)
      corpus.stems.add(stem(w))
    }
  }
  for (const text of texts) {
    const words = text.toLowerCase().match(/[a-z]+/g) ?? []
    for (const w of words) {
      corpus.words.add(w)
      corpus.stems.add(stem(w))
    }
    for (const m of text.matchAll(/\b(?:[A-Za-z][-.]){2,}[A-Za-z]\b/g)) {
      corpus.words.add(m[0].replace(/[-.]/g, '').toLowerCase())
    }
    for (let i = 0; i < words.length; i++) {
      let acc = ''
      for (let len = 1; len <= 8 && i + len <= words.length; len++) {
        const w = words[i + len - 1]!
        if (w.length < 3 && !CONNECTORS.has(w)) break
        acc += w[0]
        if (len >= 3 && !CONNECTORS.has(words[i]!) && !CONNECTORS.has(w)) corpus.initials.add(acc)
      }
    }
    for (const m of text.matchAll(/\d[\d,]*(?:\.\d+)?/g)) {
      corpus.numbers.add(m[0].replace(/,/g, '').replace(/[.,]$/, ''))
    }
    spokenNumbers(words, corpus.numbers)
  }
  return corpus
}

function acronymOk(token: string, corpus: Corpus, allow: Set<string>): boolean {
  const lower = token.toLowerCase()
  if (allow.has(token) || GENERIC.has(token)) return true
  if (corpus.words.has(lower) || corpus.words.has(lower.replace(/s$/, ''))) return true
  if (DISPLAY_WORDS.has(lower) || DISPLAY_WORDS.has(stem(lower))) return true
  if (isEnglishWord(lower)) return true
  const st = stem(lower)
  if (st.length >= 4 && corpus.stems.has(st)) return true
  return corpus.initials.has(lower)
}

const isCounter = (n: string) => /^(?:\d|10)$/.test(n)
const isYear = (n: string) => /^\d{4}$/.test(n) && Number(n) >= 1900 && Number(n) <= 2099

function isHexDump(s: string): boolean {
  const tokens = s.split(/[\s·:.\-]+/).filter(Boolean)
  if (tokens.length < 2 || !tokens.every((t) => /^[0-9A-Fa-f]{2,8}$/.test(t))) return false
  if (tokens.some((t) => /^[A-Fa-f]{3,}$/.test(t) || isYear(t))) return false
  return tokens.some((t) => /\d/.test(t) && /[A-Fa-f]/.test(t))
}

function cleanText(s: string): string | undefined {
  if (PATH_DATA.test(s) || isHexDump(s)) return undefined
  if (NUM_LIST.test(s)) {
    const nums = s.trim().split(/[\s,]+/)
    if (!nums.every(isYear)) return undefined
  }
  return s.replace(CSS_FN, ' ').replace(HEX_COLOR, ' ')
}

const nameOf = (n: ts.PropertyName | ts.JsxAttributeName): string | undefined =>
  ts.isIdentifier(n) || ts.isStringLiteral(n) ? n.text : undefined

export function checkHonesty(code: string, ctx: HonestyContext): HonestyFlag[] {
  const sf = parseScene(code)
  const corpus = buildCorpus(ctx)
  const allow = new Set((ctx.allow ?? []).map((a) => a.toUpperCase()))
  const sampleTags = new Set([...DEFAULT_SAMPLE_COMPONENTS, ...(ctx.sampleComponents ?? [])])
  const found = new Map<string, HonestyFlag>()

  const lineOf = (n: ts.Node) => sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1
  const flag = (token: string, kind: HonestyFlag['kind'], node: ts.Node) => {
    if (!found.has(token)) found.set(token, { token, kind, line: lineOf(node) })
  }

  const inType = (n: ts.Node) => {
    for (let p = n.parent; p; p = p.parent)
      if (ts.isTypeNode(p) && !ts.isTypeQueryNode(p)) return true
    return false
  }

  const skipLevel = (n: ts.Node): 0 | 1 | 2 => {
    const p = n.parent
    if (!p) return 0
    if (ts.isImportDeclaration(p) || ts.isExportDeclaration(p) || ts.isExternalModuleReference(p)) {
      return 2
    }
    if (ts.isPropertyAssignment(p) && p.name === n) return 2
    if (ts.isElementAccessExpression(p) && p.argumentExpression === n) return 2
    if (ts.isCaseClause(p) && p.expression === n) return 2
    if (
      ts.isBinaryExpression(p) &&
      [
        ts.SyntaxKind.EqualsEqualsToken,
        ts.SyntaxKind.EqualsEqualsEqualsToken,
        ts.SyntaxKind.ExclamationEqualsToken,
        ts.SyntaxKind.ExclamationEqualsEqualsToken,
      ].includes(p.operatorToken.kind)
    ) {
      return 2
    }
    if (
      ts.isCallExpression(p) &&
      ts.isIdentifier(p.expression) &&
      SKIP_CALLS.has(p.expression.text)
    ) {
      return 2
    }
    if (inType(n)) return 2
    if (
      ts.isArrayLiteralExpression(p) &&
      p.elements.length > 1 &&
      p.elements.every((e) => ts.isStringLiteral(e) && e.text.length === 1)
    ) {
      return 2
    }
    let level: 0 | 1 = 0
    for (let a: ts.Node | undefined = p; a; a = a.parent) {
      if (ts.isBlock(a) || ts.isFunctionLike(a) || ts.isJsxElement(a) || ts.isSourceFile(a)) break
      if (ts.isJsxAttribute(a)) {
        const name = nameOf(a.name)
        if (name !== undefined && SKIP_ATTRS.has(name)) return 2
        if (name !== undefined && WEAK_SKIP.has(name)) level = 1
      }
      if (ts.isPropertyAssignment(a)) {
        const name = nameOf(a.name)
        if (name !== undefined && SKIP_PROPS.has(name)) return 2
        if (name !== undefined && WEAK_SKIP.has(name)) level = 1
      }
    }
    return level
  }
  const skipped = (n: ts.Node) => skipLevel(n) > 0

  const inSample = (n: ts.Node): boolean => {
    for (let a: ts.Node | undefined = n.parent; a; a = a.parent) {
      if (ts.isJsxSelfClosingElement(a) && sampleTags.has(a.tagName.getText(sf))) return true
      if (ts.isJsxElement(a) && sampleTags.has(a.openingElement.tagName.getText(sf))) return true
      if (ts.isVariableDeclaration(a) && ts.isIdentifier(a.name) && SAMPLE_NAME.test(a.name.text)) {
        return true
      }
      if (ts.isPropertyAssignment(a)) {
        const name = nameOf(a.name)
        if (name !== undefined && SAMPLE_NAME.test(name)) return true
      }
    }
    return false
  }

  const scanText = (node: ts.Node, raw: string) => {
    const level = skipLevel(node)
    if (level === 2) return
    const text = cleanText(raw)
    if (text === undefined) return
    const sample = inSample(node)
    for (const m of text.matchAll(ACRONYM)) {
      const token = m[0]
      if (sample && CODE_WORDS.has(token)) continue
      if (!acronymOk(token, corpus, allow)) flag(token, 'acronym', node)
    }
    if (level === 1) return
    for (const m of text.matchAll(NUMBER)) {
      const end = (m.index ?? 0) + m[0].length
      const suffix = /^[A-Za-z]+/.exec(text.slice(end))?.[0]
      if (suffix !== undefined && !DISPLAY_SUFFIX.has(suffix.toLowerCase())) continue
      const norm = m[0].replace(/,/g, '')
      const year = isYear(norm)
      const start = m.index ?? 0
      const unit =
        suffix !== undefined ||
        /^\s*(?:%|percent\b|out of\b)/i.test(text.slice(end)) ||
        /[$€£]\s*$/.test(text.slice(0, start))
      if (!year && (sample || /^0\d$/.test(norm) || (isCounter(norm) && !unit))) continue
      if (!corpus.numbers.has(norm)) flag(norm, year ? 'year' : 'number', node)
    }
  }

  const shownYearLiteral = (n: ts.NumericLiteral): boolean => {
    if (!isYear(n.text) || inType(n)) return false
    let cur: ts.Node = n
    for (let p = n.parent; p; cur = p, p = p.parent) {
      if (ts.isTemplateSpan(p)) return true
      if (ts.isJsxExpression(p)) return ts.isJsxElement(p.parent) || ts.isJsxFragment(p.parent)
      const through =
        ts.isParenthesizedExpression(p) ||
        ts.isBinaryExpression(p) ||
        ts.isConditionalExpression(p) ||
        ts.isPrefixUnaryExpression(p) ||
        ts.isCallExpression(p) ||
        ts.isPropertyAccessExpression(p) ||
        ts.isAsExpression(p)
      if (!through) return false
      if (ts.isCallExpression(p) && p.expression === cur) return false
    }
    return false
  }

  const visit = (n: ts.Node): void => {
    if (ts.isTemplateExpression(n)) {
      const text = n.head.text + n.templateSpans.map((s) => '_' + s.literal.text).join('')
      scanText(n, text)
      for (const span of n.templateSpans) visit(span.expression)
      return
    }
    if (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) {
      scanText(n, n.text)
    } else if (ts.isJsxText(n)) {
      scanText(n, n.text)
    } else if (ts.isNumericLiteral(n)) {
      const p = n.parent
      const child =
        ts.isJsxExpression(p) && (ts.isJsxElement(p.parent) || ts.isJsxFragment(p.parent))
      const yearArray =
        ts.isArrayLiteralExpression(p) &&
        p.elements.every((e) => ts.isNumericLiteral(e) && isYear(e.text))
      if ((child || yearArray) && !inType(n)) {
        const norm = n.text
        const year = isYear(norm)
        if (
          (year || !inSample(n)) &&
          !/^0\d$/.test(norm) &&
          !isCounter(norm) &&
          !corpus.numbers.has(norm)
        ) {
          flag(norm, year ? 'year' : 'number', n)
        }
      } else if (shownYearLiteral(n) && !skipped(n) && !corpus.numbers.has(n.text)) {
        flag(n.text, 'year', n)
      }
    }
    ts.forEachChild(n, visit)
  }
  visit(sf)

  return [...found.values()].sort((a, b) => a.line - b.line)
}
