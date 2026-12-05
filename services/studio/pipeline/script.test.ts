import { describe, expect, it } from 'vitest'
import { fakeDeps, reply } from '../test/fake-deps'
import { fakePromptSet } from '../test/fake-prompts'
import { fixtureHook, fixtureLedger, fixturePlan, fixtureScript } from '../test/fixtures'
import { hookPrefixProblems, type HookChoice } from './hook'
import { MissingPromptError } from './prompts'
import { POSES, SCRIPT_LIMITS, scriptProblems } from './script-rules'
import {
  blockingProblems,
  buildUserPrompt,
  compactNote,
  isSoftProblem,
  parseScript,
  readHook,
  retryPrompt,
  runScript,
  spokenWords,
  studioScriptProblems,
  systemPrompt,
  writerBodyRows,
  writerVars,
} from './script'
import { STUDIO_LIMITS, checkCitations, type StudioScript } from './shared'
import { plainNarration } from './text'

const plan = fixturePlan()
const ledger = fixtureLedger()
const golden = fixtureScript()
const hook: HookChoice = fixtureHook()
const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T
const base = { limits: STUDIO_LIMITS, style: 'news' } as const
const input = { plan, ledger, hook: null }

function withScene(index: number, text: string): StudioScript {
  const s = clone(golden)
  s.scenes[index] = { ...s.scenes[index]!, text }
  return s
}

function withHookOpening(): StudioScript {
  const s = clone(golden)
  const first = s.scenes[0]!
  first.text = `@point ${hook.chosen.text.replace('. ', '. / @think ')}`
  first.facts = [...hook.chosen.uses, ...first.facts]
  return s
}

describe('the fixture script', () => {
  it('passes the runner rules and the citation check against the fixture ledger', () => {
    expect(scriptProblems(golden, STUDIO_LIMITS)).toEqual([])
    expect(checkCitations(golden, ledger)).toEqual([])
    expect(studioScriptProblems(golden, ledger)).toEqual([])
    expect(spokenWords(golden)).toBeGreaterThanOrEqual(190)
  })
})

describe('writer prompt', () => {
  const prompts = fakePromptSet()

  it('uses the rows of the story style, shared rows in the fixed order, the answer format last', () => {
    expect(writerBodyRows('news')).toEqual([
      'studio.script.head.news',
      'studio.script.facts',
      'studio.script.beforeAfter.news',
      'studio.script.shape.news',
      'studio.script.citations',
      'studio.script.markup',
      'studio.script.example',
    ])
    expect(writerBodyRows('educational')[0]).toBe('studio.script.head.educational')
    const text = systemPrompt(prompts, STUDIO_LIMITS, 'news')
    const order = [...writerBodyRows('news'), 'studio.script.output'].map((n) => text.indexOf(`[fake ${n}]`))
    expect(order.every((at) => at >= 0)).toBe(true)
    expect([...order].sort((a, b) => a - b)).toEqual(order)
    expect(systemPrompt(prompts)).toBe(text)
  })

  it('fills the limits, the target, the narration length and the poses', () => {
    const fill = writerVars(STUDIO_LIMITS)
    expect(fill).toMatchObject({
      minScenes: 6,
      maxScenes: 7,
      minWords: 190,
      maxWords: 240,
      target: 215,
      seconds: 74,
      poses: POSES.join(', '),
    })
    const odd = writerVars({ ...STUDIO_LIMITS, minWords: 300, maxWords: 400 })
    expect(odd.target).toBe(300)
    expect(odd.seconds).toBe(103)
    const text = systemPrompt(prompts, STUDIO_LIMITS, 'educational')
    expect(text).toContain('6 7 190 240 215 74')
    expect(text).toContain(POSES.join(', '))
  })

  it('throws MissingPromptError for a missing row, naming it only', () => {
    const { 'studio.script.example': _x, ...rest } = prompts as Record<string, string>
    expect(() => systemPrompt(rest)).toThrow('missing prompt: studio.script.example')
    expect(() => systemPrompt(rest)).toThrow(MissingPromptError)
  })

  it('reads the compact note from its row', () => {
    expect(compactNote(prompts)).toContain('studio.script.compactNote')
  })
})

describe('user and retry prompts', () => {
  const prompts = fakePromptSet()

  it('shows plan and ledger text as JSON strings, with the fact ids and counterweight mark', () => {
    const user = buildUserPrompt(prompts, plan, ledger)
    expect(user).toContain(JSON.stringify(plan.bigQuestion))
    expect(user).toContain(`- n2 (carries the counterweight): claim ${JSON.stringify(ledger.facts[1]!.claim)}`)
    expect(user).toContain('1. ')
    expect(user).not.toContain('studio.script.fixedHook')
    expect(user).not.toContain('studio.script.runningExample')
  })

  it('adds the optional fragments only when the plan or the hook has them', () => {
    const rich = { ...plan, runningExample: 'a box', reusedIdea: 'the lock' }
    const user = buildUserPrompt(prompts, rich, ledger, hook)
    expect(user).toContain('[fake studio.script.runningExample] "a box"')
    expect(user).toContain('[fake studio.script.reusedIdea] "the lock"')
    expect(user).toContain('[fake studio.script.fixedHook]')
    expect(user).toContain(JSON.stringify(hook.chosen.text))
    expect(user).toContain('n1, n2, n3')
  })

  it('keeps only plain fact ids in the hook block and says none otherwise', () => {
    const odd = { ...hook, chosen: { ...hook.chosen, uses: ['n1" injected', 'n2'] } }
    expect(buildUserPrompt(prompts, plan, ledger, odd)).toContain(' n2')
    const none = { ...hook, chosen: { ...hook.chosen, uses: [] } }
    expect(buildUserPrompt(prompts, plan, ledger, none)).toContain('none')
  })

  it('cuts the previous answer at 12,000 characters', () => {
    const rows = fakePromptSet({ 'studio.script.retry': '{{user}}|{{problems}}|{{previous}}' })
    const text = retryPrompt(rows, 'U', 'x'.repeat(13_000), ['a', 'b'])
    expect(text.startsWith('U|- a\n- b\n|')).toBe(true)
    expect(text.endsWith(`${'x'.repeat(12_000)}…`)).toBe(true)
    expect(retryPrompt(rows, 'U', 'short', ['a'])).toBe('U|- a\n|short')
  })

  it('reads a hook input only when it has chosen.text and chosen.uses', () => {
    expect(readHook(undefined)).toBeNull()
    expect(readHook(hook)).toBe(hook)
    expect(() => readHook({ chosen: {} })).toThrow(/not a studio.hook output/)
  })
})

describe('parseScript and the checks', () => {
  it('reads a script with fact arrays and names a missing one', () => {
    expect(parseScript(JSON.stringify(golden)).script?.scenes).toHaveLength(7)
    const missing = clone(golden) as unknown as { scenes: Record<string, unknown>[] }
    delete missing.scenes[2]!.facts
    expect(parseScript(JSON.stringify(missing)).problems.join(' ')).toMatch(/every scene needs a "facts" array/)
    expect(parseScript('nope').problems[0]).toMatch(/not valid JSON/)
  })

  it('takes other limits as the third argument', () => {
    expect(studioScriptProblems(golden, ledger, SCRIPT_LIMITS).join('\n')).toMatch(
      /spoken words; need 260-330/,
    )
  })

  it('checks the title and caption tokens against the whole ledger', () => {
    const bad = { ...clone(golden), caption: 'Microsoft says the NSA moved first. #crypto' }
    const problems = studioScriptProblems(bad, ledger)
    expect(problems).toContain('caption: "Microsoft" is not in any ledger fact')
    const title = studioScriptProblems({ ...clone(golden), title: 'Why 2031 matters' }, ledger)
    expect(title).toContain('title: "2031" is not in any ledger fact')
  })

  it('flags a number that no cited fact contains and a spoken half that differs', () => {
    const num = studioScriptProblems(withScene(3, `${golden.scenes[3]!.text} / @think Since *2099.*`), ledger)
    expect(num.some((p) => p.includes('"2099"'))).toBe(true)
    const spoken = studioScriptProblems(withScene(3, `${golden.scenes[3]!.text} / @think {soon|by 2099}`), ledger)
    expect(spoken.some((p) => /spoken/.test(p) && p.includes('2099'))).toBe(true)
  })

  it('counts a word-count or title miss as soft and a citation miss as blocking', () => {
    expect(isSoftProblem('250 spoken words; need 190-240')).toBe(true)
    expect(isSoftProblem('title: "X" is not in any ledger fact')).toBe(true)
    expect(isSoftProblem('scene a: "2099" is not in any cited fact')).toBe(false)
    expect(blockingProblems(golden, ledger)).toEqual([])
    expect(blockingProblems(golden, ledger, SCRIPT_LIMITS)).toEqual(['7 scenes; need 15-19'])
  })

  it('wants the hook word for word at the start of the opening scene', () => {
    expect(hookPrefixProblems(withHookOpening(), hook)).toEqual([])
    expect(studioScriptProblems(golden, ledger, STUDIO_LIMITS, hook).some((p) => p.startsWith('hook: '))).toBe(true)
  })
})

describe('runScript', () => {
  it('accepts a valid script on the first attempt and passes model, effort, label and cost through', async () => {
    const { deps, calls } = fakeDeps([reply(golden, 0.03)])
    const out = await runScript(deps, input, { ...base, model: 'm-1', effort: 'high' })
    expect(calls).toHaveLength(1)
    expect(calls[0]).toMatchObject({ label: 'studio.script', model: 'm-1', effort: 'high' })
    expect(calls[0]!.system).toBe(systemPrompt(deps.prompts, STUDIO_LIMITS, 'news'))
    expect(out.script).toEqual(golden)
    expect(out.costUsd).toBeCloseTo(0.03, 6)
    expect(out.attempts).toBe(1)
    expect(out.canned).toBe(false)
  })

  it('stamps the educational style, and the sample mark on a canned reply', async () => {
    const { deps } = fakeDeps([{ ...reply(golden, 0), canned: true }])
    const out = await runScript(deps, input, { ...base, style: 'educational' })
    expect(out.script).toEqual({ ...golden, canned: true, style: 'educational' })
    expect(out.canned).toBe(true)
  })

  it('retries with the problem list and the previous answer, then accepts', async () => {
    const bad = withScene(3, `${golden.scenes[3]!.text} / @think Since *2099.*`)
    const { deps, calls } = fakeDeps([reply(bad), reply(golden)])
    const out = await runScript(deps, input, base)
    expect(calls).toHaveLength(2)
    expect(calls[1]!.user).toContain('[fake studio.script.retry]')
    expect(calls[1]!.user).toContain('2099')
    expect(out.attempts).toBe(2)
    expect(out.rejections).toHaveLength(1)
  })

  it('fails after three bad answers and lists the problems', async () => {
    const bad = withScene(3, `${golden.scenes[3]!.text} / @think Since *2099.*`)
    const { deps, calls } = fakeDeps([reply(bad)])
    await expect(runScript(deps, input, base)).rejects.toThrow(
      /failed validation after 3 attempts.*"2099"/,
    )
    expect(calls).toHaveLength(3)
  })

  it('accepts a length miss alone after the last attempt', async () => {
    const wide = { ...STUDIO_LIMITS, minWords: 300, maxWords: 400 }
    expect(studioScriptProblems(golden, ledger, wide).every(isSoftProblem)).toBe(true)
    const { deps, calls } = fakeDeps([reply(golden)])
    const out = await runScript(deps, input, { ...base, limits: wide })
    expect(calls).toHaveLength(3)
    expect(out.wordProblems.join(' ')).toMatch(/spoken words; need 300-400/)
    expect(out.script.scenes).toHaveLength(7)
  })

  it('treats a max_tokens stop as a failed attempt and asks for compact JSON', async () => {
    const { deps, calls } = fakeDeps([new Error('claude output hit max_tokens before finishing the JSON'), reply(golden)])
    const out = await runScript(deps, input, base)
    expect(calls).toHaveLength(2)
    expect(calls[1]!.user.startsWith(calls[0]!.user)).toBe(true)
    expect(calls[1]!.user).toContain('studio.script.compactNote')
    expect(out.rejections[0]![0]).toMatch(/max_tokens/)
  })

  it('does not swallow other errors, and gives up after three max_tokens stops', async () => {
    const other = fakeDeps([new Error('CLAUDE_API_KEY is not set')])
    await expect(runScript(other.deps, input, base)).rejects.toThrow(/CLAUDE_API_KEY/)
    expect(other.calls).toHaveLength(1)
    const limit = fakeDeps([new Error('hit max_tokens')])
    await expect(runScript(limit.deps, input, base)).rejects.toThrow(/after 3 attempts/)
    expect(limit.calls).toHaveLength(3)
  })

  it('keeps a script that starts with the fixed hook', async () => {
    const { deps, calls } = fakeDeps([reply(withHookOpening())])
    const out = await runScript(deps, { ...input, hook }, base)
    expect(calls).toHaveLength(1)
    expect(out.hookRepaired).toEqual([])
    expect(calls[0]!.user).toContain('studio.script.fixedHook')
  })

  it('puts the hook in by hand on the last attempt when the writer will not keep it', async () => {
    const { deps, calls } = fakeDeps([reply(golden)])
    const out = await runScript(deps, { ...input, hook }, base)
    expect(calls).toHaveLength(3)
    expect(out.hookRepaired.length).toBeGreaterThan(0)
    expect(hookPrefixProblems(out.script, hook)).toEqual([])
  })

  it('repairs the hook at once for a canned reply', async () => {
    const { deps, calls } = fakeDeps([{ ...reply(golden, 0), canned: true }])
    const out = await runScript(deps, { ...input, hook }, base)
    expect(calls).toHaveLength(1)
    expect(out.hookRepaired.length).toBeGreaterThan(0)
    expect(out.script.canned).toBe(true)
  })

  it('keeps a canned script that does not fit the ledger and names why', async () => {
    const bad = withScene(3, `${golden.scenes[3]!.text} / @think Since *2099.*`)
    const { deps, calls } = fakeDeps([{ ...reply(bad, 0), canned: true }])
    const out = await runScript(deps, input, base)
    expect(calls).toHaveLength(1)
    expect(out.cannedProblems.join(' ')).toMatch(/2099/)
  })

  it('logs with the job ids and without the narration', async () => {
    const { deps, lines } = fakeDeps([reply(golden)])
    await runScript(deps, input, base)
    expect(lines.find((l) => l.msg === 'script accepted')?.obj).toMatchObject({
      jobId: 'job-1',
      stage: 'studio.script',
      scenes: 7,
    })
    expect(JSON.stringify(lines)).not.toContain(plainNarration(golden.scenes[1]!.text).slice(0, 30))
  })
})
