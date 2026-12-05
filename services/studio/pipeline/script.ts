import { z } from 'zod'
import type { StageDeps } from './deps'
import { HOOK_PROBLEM, hookPrefixProblems, repairHook, type HookChoice } from './hook'
import { renderPrompt, renderPromptSet, type PromptSet } from './prompts'
import { POSES, ScriptSchema, scriptProblems, type ScriptLimits } from './script-rules'
import { extractJson } from './json'
import {
  DEFAULT_STORY_STYLE,
  STUDIO_LIMITS,
  checkCitations,
  claimCoveredByQuote,
  claimTokens,
  type FactLedger,
  type StudioScene,
  type StudioScript,
  type TeachingPlan,
  type StoryStyle,
} from './shared'
import { clip, lines, plainNarration, round } from './text'

const MAX_ATTEMPTS = 3
const PREVIOUS_ANSWER_CHARS = 12_000
const TARGET_WORDS = 215
const WORDS_PER_MINUTE = 174
const WORD_COUNT_PROBLEM = /spoken words; need/
const META_PROBLEM = /^(?:title|caption|chapters): /
const ACRONYM = /^\p{Lu}{2,}(?:-\p{Lu}+)*$/u
const MAX_TOKENS = /max_tokens/

/** The rows of the writer prompt before its answer format, in order. */
export function writerBodyRows(style: StoryStyle): string[] {
  const kind = style === 'educational' ? 'educational' : 'news'
  return [
    `studio.script.head.${kind}`,
    'studio.script.facts',
    `studio.script.beforeAfter.${kind}`,
    `studio.script.shape.${kind}`,
    'studio.script.citations',
    'studio.script.markup',
    'studio.script.example',
  ]
}

export function writerVars(limits: ScriptLimits) {
  const target = Math.min(limits.maxWords, Math.max(limits.minWords, TARGET_WORDS))
  const seconds = Math.round((target / WORDS_PER_MINUTE) * 60)
  return {
    seconds,
    target,
    minScenes: limits.minScenes,
    maxScenes: limits.maxScenes,
    minWords: limits.minWords,
    maxWords: limits.maxWords,
    poses: POSES.join(', '),
  }
}

export function systemPrompt(
  prompts: PromptSet,
  limits: ScriptLimits = STUDIO_LIMITS,
  style: StoryStyle = DEFAULT_STORY_STYLE,
): string {
  return renderPromptSet(
    prompts,
    [...writerBodyRows(style), 'studio.script.output'],
    writerVars(limits),
  )
}

export function compactNote(prompts: PromptSet): string {
  return renderPrompt(prompts, 'studio.script.compactNote')
}

const q = (text: string) => JSON.stringify(text)

function fixedHookBlock(prompts: PromptSet, hook: HookChoice | null | undefined): string {
  if (!hook) return ''
  const ids = hook.chosen.uses.filter((id) => /^[\w-]+$/.test(id))
  return renderPrompt(prompts, 'studio.script.fixedHook', {
    hookText: q(hook.chosen.text),
    hookFactIds: ids.join(', ') || 'none',
  })
}

export function buildUserPrompt(
  prompts: PromptSet,
  plan: TeachingPlan,
  ledger: FactLedger,
  hook?: HookChoice | null,
): string {
  const ladder = plan.steps.map((s, i) =>
    [
      `${i + 1}. ${q(s.concept)} (${s.id})`,
      `   gloss: ${q(s.gloss)}`,
      `   visual: ${q(s.visual)}`,
    ].join('\n'),
  )
  const facts = (kind: 'news' | 'concept') =>
    lines(
      ledger.facts
        .filter((f) => f.kind === kind)
        .map(
          (f) =>
            `- ${f.id}${f.counterweight ? ' (carries the counterweight)' : ''}: claim ${q(f.claim)}\n  quote: ${q(f.quote)}`,
        ),
    )
  return renderPrompt(prompts, 'studio.script.task', {
    bigQuestion: q(plan.bigQuestion),
    runningExample: plan.runningExample
      ? renderPrompt(prompts, 'studio.script.runningExample', { value: q(plan.runningExample) })
      : '',
    reusedIdea: plan.reusedIdea
      ? renderPrompt(prompts, 'studio.script.reusedIdea', { value: q(plan.reusedIdea) })
      : '',
    comparison: plan.comparison ? q(plan.comparison) : 'none',
    counterweight: plan.counterweight ? q(plan.counterweight) : 'none in the news',
    ladder: lines(ladder),
    newsFacts: facts('news'),
    conceptFacts: facts('concept'),
    fixedHook: fixedHookBlock(prompts, hook),
  })
}

const FactsSchema = z.object({
  scenes: z.array(z.object({ facts: z.array(z.string()) })),
})


function issues(error: z.ZodError): string[] {
  return error.issues.map((i) => {
    const path = i.path.join('.')
    return path ? `${path}: ${i.message}` : i.message
  })
}

type Parsed = { script: StudioScript; problems: string[] } | { script: null; problems: string[] }

export function parseScript(text: string): Parsed {
  let raw: unknown
  try {
    raw = extractJson(text)
  } catch (err) {
    const why = err instanceof Error ? err.message : 'unreadable'
    return { script: null, problems: [`the answer is not valid JSON (${why})`] }
  }
  // the runner's schema strips unknown keys, so the facts arrays are checked on their own
  const base = ScriptSchema.safeParse(raw)
  if (!base.success) return { script: null, problems: issues(base.error) }
  const cites = FactsSchema.safeParse(raw)
  if (!cites.success) {
    return {
      script: null,
      problems: issues(cites.error).map((p) => `${p} (every scene needs a "facts" array of ids)`),
    }
  }
  const scenes: StudioScene[] = base.data.scenes.map((s, i) => ({
    id: s.id,
    theme: s.theme,
    chapter: s.chapter,
    text: s.text,
    facts: cites.data.scenes[i]?.facts ?? [],
  }))
  return {
    script: {
      title: base.data.title,
      chapters: base.data.chapters,
      scenes,
      caption: base.data.caption,
    },
    problems: [],
  }
}

const SHOWN_SPOKEN = /\{([^|}]*)\|([^}]*)\}/g

function spokenProblems(scene: StudioScene): string[] {
  const out: string[] = []
  for (const m of scene.text.matchAll(SHOWN_SPOKEN)) {
    const shown = m[1] ?? ''
    const spoken = m[2] ?? ''
    const shownNumbers: string[] = shown.match(/\d+/g) ?? []
    const extra = (spoken.match(/\d+/g) ?? []).filter((d) => !shownNumbers.includes(d))
    if (extra.length > 0) {
      out.push(
        `scene ${scene.id}: the spoken half of {${shown}|${spoken}} says ${extra.join(', ')}, which the shown half does not; write numbers plainly, outside {shown|spoken}`,
      )
    }
  }
  return out
}

/** Title Case is not a name: lowercase every capitalised word except acronyms (NSA, ML-KEM). */
function sentenceCase(title: string): string {
  return title
    .split(/(\s+)/)
    .map((word) => {
      const core = word
        .replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}-]+$/gu, '')
        .replace(/['\u2019]s$/i, '')
      return ACRONYM.test(core) ? word : word.toLowerCase()
    })
    .join('')
}

function metaProblems(script: StudioScript, ledger: FactLedger): string[] {
  const evidence = ledger.facts.map((f) => `${f.claim}\n${f.quote}`)
  const inLedger = (token: string) => evidence.some((e) => claimCoveredByQuote(token, e))
  const text = {
    title: sentenceCase(String(script.title ?? '')),
    caption: String(script.caption ?? '').replace(/#\S+/g, ' '),
  }
  const meta = (['title', 'caption'] as const).flatMap((field) =>
    claimTokens(text[field].replace(/\//g, ' '))
      .filter((token) => !inLedger(token))
      .map((token) => `${field}: "${token}" is not in any ledger fact`),
  )
  // chapter labels are all caps by rule, so a word the narration already says is not a name
  const narration = script.scenes.map((s) => plainNarration(s.text)).join('\n')
  const chapterTokens = (Array.isArray(script.chapters) ? script.chapters : []).flatMap((c) =>
    claimTokens(String(c).replace(/\//g, ' ')),
  )
  const chapters = [...new Set(chapterTokens)]
    .filter((token) => !inLedger(token) && !claimCoveredByQuote(token, narration))
    .map((token) => `chapters: "${token}" is not in any ledger fact`)
  return [...meta, ...chapters]
}

function counterweightProblems(script: StudioScript, ledger: FactLedger): string[] {
  const ids = ledger.facts.filter((f) => f.counterweight === true).map((f) => f.id)
  if (ids.length === 0) return []
  if (script.scenes.some((s) => s.facts.some((id) => ids.includes(id)))) return []
  return [
    `counterweight: no scene cites ${ids.join(' or ')}, the fact that carries the plan's counterweight; state it in one scene with its full wording and who said it, and cite it`,
  ]
}

/** Problems that are never waved through: word count, title, caption and chapter labels are soft. */
export function isSoftProblem(problem: string): boolean {
  return WORD_COUNT_PROBLEM.test(problem) || META_PROBLEM.test(problem)
}

/**
 * Everything a studio script must pass: runner rules, citations, spoken halves, title and caption,
 * and, when a fixed hook is given, an opening scene that starts with it.
 */
export function studioScriptProblems(
  script: StudioScript,
  ledger: FactLedger,
  limits: ScriptLimits = STUDIO_LIMITS,
  hook?: HookChoice | null,
): string[] {
  const missing = script.scenes
    .filter((s) => !Array.isArray(s.facts))
    .map((s) => `scene ${s.id}: missing "facts" array of ledger ids`)
  const safe = {
    ...script,
    scenes: script.scenes.map((s) => ({ ...s, facts: Array.isArray(s.facts) ? s.facts : [] })),
  }
  return [
    ...scriptProblems(safe, limits),
    ...missing,
    ...checkCitations(safe, ledger),
    ...safe.scenes.flatMap(spokenProblems),
    ...counterweightProblems(safe, ledger),
    ...metaProblems(safe, ledger),
    ...(hook ? hookPrefixProblems(safe, hook) : []),
  ]
}

/** Everything except the soft classes (word count, title, caption, chapter labels). */
export function blockingProblems(
  script: StudioScript,
  ledger: FactLedger,
  limits: ScriptLimits = STUDIO_LIMITS,
): string[] {
  return studioScriptProblems(script, ledger, limits).filter((p) => !isSoftProblem(p))
}


export function retryPrompt(
  prompts: PromptSet,
  user: string,
  previous: string,
  problems: string[],
): string {
  return renderPrompt(prompts, 'studio.script.retry', {
    user,
    problems: lines(problems.map((p) => `- ${p}`)),
    previous:
      previous.length > PREVIOUS_ANSWER_CHARS
        ? `${previous.slice(0, PREVIOUS_ANSWER_CHARS)}…`
        : previous,
  })
}

export function readHook(value: unknown): HookChoice | null {
  if (value === undefined || value === null) return null
  const hook = value as Partial<HookChoice>
  if (typeof hook.chosen?.text !== 'string' || !Array.isArray(hook.chosen.uses)) {
    throw new Error(
      'the hook input is not a studio.hook output (needs chosen.text and chosen.uses)',
    )
  }
  return hook as HookChoice
}


export function spokenWords(script: StudioScript): number {
  return script.scenes.reduce(
    (n, s) => n + plainNarration(s.text).split(' ').filter(Boolean).length,
    0,
  )
}


export type ScriptOptions = {
  model?: string
  effort?: string
  limits: ScriptLimits
  style: StoryStyle
}

export type ScriptRun = {
  /** The accepted script, with the sample and style marks the outputs carry. */
  script: StudioScript
  attempts: number
  costUsd: number
  rejections: string[][]
  cannedProblems: string[]
  wordProblems: string[]
  metaOnly: string[]
  hookRepaired: string[]
  canned: boolean
}

export async function runScript(
  deps: StageDeps,
  input: { plan: TeachingPlan; ledger: FactLedger; hook: HookChoice | null },
  opts: ScriptOptions,
): Promise<ScriptRun> {
  const { plan, ledger, hook } = input
  const { prompts, llm } = deps
  const { model, effort, limits, style } = opts
  const system = systemPrompt(prompts, limits, style)
  const log = deps.log.child({ stage: 'studio.script' })
  log.info(
    {
      model,
      effort,
      steps: plan.steps.length,
      facts: ledger.facts.length,
      minWords: limits.minWords,
      maxWords: limits.maxWords,
      fixedHook: hook !== null,
      style,
    },
    'script start',
  )

  const baseUser = buildUserPrompt(prompts, plan, ledger, hook)
  const note = compactNote(prompts)
  const rejections: string[][] = []
  let costUsd = 0
  let user = baseUser
  let accepted: StudioScript | null = null
  let cannedProblems: string[] = []
  let wordProblems: string[] = []
  let metaOnly: string[] = []
  let hookRepaired: string[] = []
  let attempts = 0
  let calls = 0
  let cannedCalls = 0

  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    attempts = attempt
    deps.progress?.(Math.round(((attempt - 1) / MAX_ATTEMPTS) * 90), `model call ${attempt}`)
    let out: Awaited<ReturnType<typeof llm>>
    try {
      out = await llm({ system, user, label: 'studio.script', model, effort })
    } catch (err) {
      if (!(err instanceof Error) || !MAX_TOKENS.test(err.message)) throw err
      rejections.push([
        `the answer stopped at the output limit (max_tokens) before the JSON was complete; retried with the compact note`,
      ])
      log.warn({ attempt, effort }, 'script answer hit max_tokens, retrying with a compact note')
      if (!user.endsWith(note)) user = `${user}\n\n${note}`
      continue
    }
    calls++
    if (out.canned) cannedCalls++
    costUsd += out.costUsd
    const parsed = parseScript(out.text)
    let script = parsed.script
    let problems = script ? studioScriptProblems(script, ledger, limits, hook) : parsed.problems
    const hookMiss = problems.filter((p) => HOOK_PROBLEM.test(p))
    const onlyHookOrSoft = problems.every((p) => HOOK_PROBLEM.test(p) || isSoftProblem(p))
    if (
      script &&
      hook &&
      hookMiss.length > 0 &&
      (out.canned || (attempt === MAX_ATTEMPTS && onlyHookOrSoft))
    ) {
      // the writer would not keep the fixed hook: put it in by hand rather than lose the script
      const repaired = repairHook(script, hook)
      const after = studioScriptProblems(repaired, ledger, limits, hook)
      if (out.canned || after.every(isSoftProblem)) {
        script = repaired
        problems = after
        hookRepaired = hookMiss
        log.warn({ attempt, canned: out.canned === true }, 'fixed hook put into the opening scene by hand')
      }
    }
    if (script && problems.length === 0) {
      accepted = script
      break
    }
    const soft = problems.length > 0 && problems.every(isSoftProblem)
    if (script && soft && attempt === MAX_ATTEMPTS) {
      // like the runner: a length miss, or a title/caption word (never narrated), is not worth
      // losing an otherwise valid script
      accepted = script
      wordProblems = problems.filter((p) => WORD_COUNT_PROBLEM.test(p))
      metaOnly = problems.filter((p) => META_PROBLEM.test(p))
      log.warn(
        { attempt, words: wordProblems.length, meta: metaOnly.length },
        `script accepted with only ${[
          wordProblems.length ? 'word count' : '',
          metaOnly.length ? 'title or caption or chapter' : '',
        ]
          .filter(Boolean)
          .join(' and ')} problems`,
      )
      break
    }
    if (out.canned && script) {
      // the hand-written sample cites the canned ledger; a live ledger upstream can break it
      accepted = script
      cannedProblems = problems
      log.warn({ attempt, problems: problems.length }, 'canned script does not fit this ledger')
      break
    }
    rejections.push(problems)
    log.warn(
      {
        attempt,
        canned: out.canned === true,
        problems: problems.length,
        first: problems.slice(0, 3).map((p) => clip(p, 160)),
      },
      'script answer rejected',
    )
    if (out.canned) break
    user = retryPrompt(prompts, baseUser, out.text, problems)
  }

  if (!accepted) {
    const last = rejections[rejections.length - 1] ?? []
    throw new Error(
      `the script failed validation after ${attempts} attempt${attempts === 1 ? '' : 's'} (${last.length} problems): ${last.slice(0, 12).join('; ')}`,
    )
  }

  const canned = calls > 0 && cannedCalls === calls
  const words = spokenWords(accepted)
  const citedIds = new Set(accepted.scenes.flatMap((s) => s.facts))
  log.info(
    {
      attempts,
      scenes: accepted.scenes.length,
      words,
      chapters: accepted.chapters.length,
      factsCited: citedIds.size,
      costUsd: round(costUsd, 5),
    },
    'script accepted',
  )

  const base: StudioScript = canned ? { ...accepted, canned: true } : accepted
  const script: StudioScript = style === 'educational' ? { ...base, style } : base
  return {
    script,
    attempts,
    costUsd,
    rejections,
    cannedProblems,
    wordProblems,
    metaOnly,
    hookRepaired,
    canned,
  }
}
