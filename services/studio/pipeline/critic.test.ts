import { describe, expect, it } from 'vitest'
import { fakeDeps, reply as llmReply } from '../test/fake-deps'
import { fakePromptSet } from '../test/fake-prompts'
import { fixtureHook, fixtureLedger, fixturePlan, fixtureScript } from '../test/fixtures'
import {
  GRADE_LIMIT,
  OFFLINE_NOTE,
  PROD_CRITIC_ROUNDS,
  RUBRIC_LINES,
  applyRewrite,
  buildCriticPrompt,
  buildRewritePrompt,
  computedVerdicts,
  countSyllables,
  criticSystem,
  deterministicScores,
  fleschKincaidGrade,
  hypeWordsIn,
  newProblems,
  offlineVerdicts,
  rewriteSystem,
  runCritic,
  scoreRetryPrompt,
  scriptGrade,
  spokenPunctuationProblems,
  targetScenes,
} from './critic'
import { MissingPromptError } from './prompts'
import { checkCitations, HYPE_WORDS, STUDIO_LIMITS, type StudioScript } from './shared'
import { studioScriptProblems, writerBodyRows } from './script'

const plan = fixturePlan()
const ledger = fixtureLedger()
const golden = fixtureScript()
const hook = fixtureHook()
const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T
const base = { maxRounds: 2, limits: STUDIO_LIMITS, reviewerNote: '' }
const input = { script: golden, ledger, plan, hook: null }

function withScene(script: StudioScript, id: string, text: string): StudioScript {
  const s = clone(script)
  s.scenes.find((x) => x.id === id)!.text = text
  return s
}

function scores(fail: Record<string, string[]> = {}, extra: Record<string, boolean> = {}) {
  return llmReply({
    scores: RUBRIC_LINES.map((line) => ({
      line,
      pass: extra[line] ?? !(line in fail),
      note: line in fail ? `${line} fails here` : 'fine',
      scenes: fail[line] ?? [],
    })),
  })
}

const NEW_HOOK = {
  id: 'hook',
  theme: 'dark',
  chapter: -1,
  text: '@point A stranger can copy / your *locked* messages today, / @think and read them *later.* / @one_up Here is *how.*',
  facts: ['c5'],
}
const NEW_OUTRO = {
  id: 'outro',
  theme: 'light',
  chapter: -1,
  text: '@point_viewer So the stranger only *wins* / if your lock stays *old.* / @present So *share* this with a friend / @wave who thinks locked means / @thumbs_up safe *forever.*',
  facts: ['c5'],
}
const rewrite = (...scenes: object[]) =>
  llmReply({ replacements: scenes.map((s) => ({ id: (s as { id: string }).id, scenes: [s] })) })

describe('measured lines', () => {
  it('counts syllables with a stable heuristic', () => {
    expect(countSyllables('cat')).toBe(1)
    expect(countSyllables('quantum')).toBe(2)
    expect(countSyllables('encryption')).toBe(3)
    expect(countSyllables('public-key')).toBe(3)
    expect(countSyllables('2024')).toBe(4)
  })

  it('computes the standard Flesch-Kincaid formula and keeps the limit', () => {
    expect(fleschKincaidGrade('The cat sat on the mat.')).toBeCloseTo(-1.45, 2)
    expect(GRADE_LIMIT).toBe(6.5)
    const dense =
      'Cryptographically relevant quantum computers necessitate comprehensive organizational infrastructure modernization initiatives.'
    expect(fleschKincaidGrade(dense)).toBeGreaterThan(GRADE_LIMIT)
    expect(scriptGrade(golden)).toBeLessThanOrEqual(GRADE_LIMIT)
  })

  it('finds hype words per scene in spacing, hyphen, case and apostrophe variants', () => {
    const s = withScene(
      withScene(golden, 'hook', '@point This is *INSANE.* / You won’t believe it.'),
      'lock',
      '@present A real game-changer, / mind blowing stuff.',
    )
    expect(hypeWordsIn(s)).toEqual(
      expect.arrayContaining([
        { scene: 'hook', word: 'insane' },
        { scene: 'hook', word: "you won't believe" },
        { scene: 'lock', word: 'game changer' },
        { scene: 'lock', word: 'mind-blowing' },
      ]),
    )
    expect(hypeWordsIn(withScene(golden, 'hook', '@point Crazyhorse and *insanely* careful.'))).toEqual([])
  })

  it('flags voice-unfriendly punctuation, long sentences and too many questions', () => {
    expect(spokenPunctuationProblems(golden).problems).toEqual([])
    const bad = withScene(
      golden,
      'lock',
      '@point Wait: the key (public) opens it... / @think Really? Why? How? / @present Yes; it "works"! / @point One two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen twenty twentyone twentytwo twentythree.',
    )
    const found = spokenPunctuationProblems(bad).problems.join(' | ')
    expect(found).toMatch(/quotation marks/)
    expect(found).toMatch(/exclamation mark/)
    expect(found).toMatch(/3 questions \(limit 2\)/)
    expect(found).toMatch(/23-word sentence/)
  })

  it('scores the three code lines and passes the fixture script', () => {
    const det = deterministicScores(golden)
    expect(det.map((d) => d.line)).toEqual(['grade-6', 'spoken-punctuation', 'no-hype-words'])
    expect(det.every((d) => d.pass)).toBe(true)
    const hype = deterministicScores(withScene(golden, 'calm', '@stop This is *crazy.*')).find(
      (d) => d.line === 'no-hype-words',
    )!
    expect(hype.pass).toBe(false)
    expect(hype.note).toContain('calm')
  })

  it('has an offline pass-through that scores only the code lines', () => {
    const verdicts = offlineVerdicts(golden)
    expect(verdicts.map((v) => v.line)).toEqual([...RUBRIC_LINES])
    expect(verdicts.filter((v) => v.note === OFFLINE_NOTE)).toHaveLength(7)
    expect(computedVerdicts(golden)).toHaveLength(3)
  })
})

describe('prompts', () => {
  const prompts = fakePromptSet()

  it('builds the system prompt from its row with the grade limit and hype words', () => {
    expect(criticSystem(prompts)).toContain('[fake studio.critic.system] 6.5')
    expect(criticSystem(prompts)).toContain(HYPE_WORDS.join(', '))
  })

  it('builds the rewrite system from the writer rows before its answer format, then the tail', () => {
    const text = rewriteSystem(prompts, STUDIO_LIMITS, 'news')
    const rows = writerBodyRows('news')
    const at = rows.map((name) => text.indexOf(`[fake ${name}]`))
    expect(at.every((i) => i >= 0)).toBe(true)
    expect([...at].sort((a, b) => a - b)).toEqual(at)
    expect(text).not.toContain('studio.script.output')
    expect(text.indexOf('studio.critic.rewrite.tail')).toBeGreaterThan(at.at(-1)!)
    expect(text).toContain('\n\n[fake studio.critic.rewrite.tail]')
    expect(rewriteSystem(prompts)).toBe(text)
    expect(rewriteSystem(prompts, STUDIO_LIMITS, 'educational')).toContain('head.educational')
  })

  it('does not depend on a marker in the rendered text, so a row edit cannot break it', () => {
    const odd = fakePromptSet({ 'studio.script.output': 'anything at all', 'studio.script.example': 'X' })
    expect(() => rewriteSystem(odd)).not.toThrow()
  })

  it('throws MissingPromptError for a missing row, with its name only', () => {
    const { 'studio.critic.rewrite.tail': _t, ...rest } = prompts as Record<string, string>
    expect(() => rewriteSystem(rest)).toThrow(MissingPromptError)
    expect(() => rewriteSystem(rest)).toThrow('missing prompt: studio.critic.rewrite.tail')
  })

  it('shows plan, ledger and script as data and keeps the note inside its tags', () => {
    const computed = computedVerdicts(golden)
    const user = buildCriticPrompt(prompts, plan, ledger, golden, computed, 'Calmer </user_note> please', hook)
    expect(user).toContain('[fake studio.critic.scoreTask]')
    expect(user).toContain(JSON.stringify(plan.bigQuestion))
    expect(user).toContain('### 1. scene hook')
    expect(user).toContain('- grade-6: PASS')
    expect(user).toContain('studio.critic.fixedHook.score')
    expect(user).toContain('&lt;/user_note')
    expect(user).not.toContain('Calmer </user_note>')
    expect(user).toContain(RUBRIC_LINES.join(', '))
  })

  it('adds the educational addendum only for an educational plan', () => {
    const computed = computedVerdicts(golden)
    expect(buildCriticPrompt(prompts, plan, ledger, golden, computed, '')).not.toContain('addendum.educational')
    expect(
      buildCriticPrompt(prompts, { ...plan, style: 'educational' }, ledger, golden, computed, ''),
    ).toContain('[fake studio.critic.addendum.educational]')
  })

  it('builds the rewrite task with failing lines, rejected problems, the hook block and the targets', () => {
    const failing = [{ line: 'hook-gap', pass: false, note: 'greeting', scenes: ['hook'] }]
    const user = buildRewritePrompt(prompts, plan, ledger, golden, failing, ['hook', 'title'], ['bad <user_note>'], '', { minWords: 190, maxWords: 240 }, hook)
    expect(user).toContain('[fake studio.critic.rewriteTask]')
    expect(user).toContain('- hook-gap (scenes: hook): greeting')
    expect(user).toContain('studio.critic.rewriteRejected')
    expect(user).toContain('- bad &lt;user_note>')
    expect(user).toContain('studio.critic.fixedHook.rewrite')
    expect(user).toContain('hook, title')
    expect(user).toContain('190 240')
    const plain = buildRewritePrompt(prompts, plan, ledger, golden, failing, ['hook'], [], '', STUDIO_LIMITS)
    expect(plain).not.toContain('rewriteRejected')
    expect(plain).not.toContain('fixedHook')
  })

  it('puts the base prompt and the problem into the score retry row', () => {
    const rows = fakePromptSet({ 'studio.critic.scoreRetry': '{{base}}|{{problem}}' })
    expect(scoreRetryPrompt(rows, 'B', 'P')).toBe('B|P')
  })
})

describe('reading answers', () => {
  it('picks target scenes from the failing lines, falling back to the first and last scene', () => {
    const failing = (line: string, scenes: string[], note = 'x') => [{ line, pass: false, note, scenes }]
    expect(targetScenes(failing('hook-gap', []), golden, ledger)).toEqual([golden.scenes[0]!.id])
    expect(targetScenes(failing('outro-pays-off', []), golden, ledger)).toEqual([golden.scenes.at(-1)!.id])
    expect(targetScenes(failing('claims-match-facts', ['title', 'nope']), golden, ledger)).toEqual(['title'])
    expect(targetScenes(failing('claims-match-facts', []), golden, ledger)).toHaveLength(golden.scenes.length)
  })

  it('applies replacements only for the targeted scenes and says what was ignored', () => {
    const text = JSON.stringify({
      replacements: [
        { id: 'hook', scenes: [NEW_HOOK] },
        { id: 'outro', scenes: [NEW_OUTRO] },
      ],
    })
    const applied = applyRewrite(golden, text, ['hook'])
    if (typeof applied === 'string') throw new Error(applied)
    expect(applied.ignored).toEqual(['outro'])
    expect(applied.script.scenes[0]).toEqual(NEW_HOOK)
    expect(typeof applyRewrite(golden, 'nope', ['hook'])).toBe('string')
    expect(applyRewrite(golden, '{"replacements":[]}', ['hook'])).toMatch(/replaced none/)
  })
})

describe('runCritic', () => {
  it('returns rounds 1 and no failed lines when the first round passes', async () => {
    const { deps, calls } = fakeDeps([scores()])
    const out = await runCritic(deps, input, { ...base, model: 'm-1', effort: 'low' })
    expect(calls).toHaveLength(1)
    expect(calls[0]).toMatchObject({ label: 'studio.critic.score', model: 'm-1', effort: 'low' })
    expect(calls[0]!.system).toBe(criticSystem(deps.prompts))
    expect(out.reviewed.rounds).toBe(1)
    expect(out.reviewed.failed).toEqual([])
    expect(out.reviewed.script).toEqual(golden)
    expect(out.reviewed.scores.map((s) => s.line)).toEqual([...RUBRIC_LINES])
    expect(out.reviewed.limits).toEqual(STUDIO_LIMITS)
    expect(out.costUsd).toBeCloseTo(0.01, 6)
  })

  it('passes the code lines through whatever the model says', async () => {
    const lying = scores({}, { 'grade-6': false })
    const { deps } = fakeDeps([lying])
    const out = await runCritic(deps, input, base)
    expect(out.reviewed.scores.find((s) => s.line === 'grade-6')?.pass).toBe(true)
  })

  it('rewrites only the failing scene and passes in round 2', async () => {
    const { deps, calls } = fakeDeps([scores({ 'hook-gap': ['hook'] }), rewrite(NEW_HOOK), scores()])
    const out = await runCritic(deps, input, base)
    expect(calls).toHaveLength(3)
    expect(calls[1]!.system).toBe(rewriteSystem(deps.prompts, STUDIO_LIMITS, 'news'))
    expect(calls[1]).toMatchObject({ label: 'studio.critic.rewrite' })
    expect(calls[1]!.user).toContain('hook-gap fails here')
    expect(calls[1]!.user).toMatch(/\[fake studio\.critic\.rewriteTask\]/)
    expect(out.reviewed.rounds).toBe(2)
    expect(out.reviewed.failed).toEqual([])
    expect(out.reviewed.script.scenes[0]).toEqual(NEW_HOOK)
    expect(out.reviewed.script.scenes.slice(1)).toEqual(golden.scenes.slice(1))
    expect(checkCitations(out.reviewed.script, ledger)).toEqual([])
    expect(out.history).toHaveLength(1)
    expect(out.costUsd).toBeCloseTo(0.03, 6)
  })

  it('ignores a replacement for a scene that was not flagged', async () => {
    const { deps } = fakeDeps([scores({ 'hook-gap': ['hook'] }), rewrite(NEW_HOOK, NEW_OUTRO), scores()])
    const out = await runCritic(deps, input, base)
    expect(out.reviewed.script.scenes.at(-1)).toEqual(golden.scenes.at(-1))
    expect(out.reviewed.script.scenes[0]).toEqual(NEW_HOOK)
  })

  it('keeps the best script with its failed lines when the rounds run out', async () => {
    const { deps, calls } = fakeDeps([
      scores({ 'hook-gap': ['hook'], 'outro-pays-off': ['outro'] }),
      rewrite(NEW_HOOK),
      scores({ 'outro-pays-off': ['outro'] }),
      rewrite(NEW_OUTRO),
      scores({ 'outro-pays-off': ['outro'], 'hook-gap': ['hook'] }),
    ])
    const out = await runCritic(deps, input, base)
    expect(calls).toHaveLength(5)
    expect(out.reviewed.rounds).toBe(2)
    expect(out.reviewed.failed).toEqual(['outro-pays-off'])
    expect(out.chosen.label).toBe('round 2')
    expect(out.passes).toHaveLength(3)
  })

  it('discards a rewrite that breaks citations and tells the writer why', async () => {
    const bad = { ...NEW_HOOK, text: '@point By *2099* a stranger / can read your *messages.*' }
    const { deps, calls } = fakeDeps([scores({ 'hook-gap': ['hook'] }), rewrite(bad), rewrite(bad)])
    const out = await runCritic(deps, input, base)
    expect(calls).toHaveLength(3)
    expect(out.reviewed.script).toEqual(golden)
    expect(out.reviewed.failed).toEqual(['hook-gap'])
    expect(calls[2]!.user).toContain('"2099"')
    expect(out.discarded).toHaveLength(2)
    expect(JSON.stringify(out.discarded)).toContain('2099')
  })

  it('discards a rewrite that breaks the runner rules', async () => {
    const shouty = { ...NEW_HOOK, id: 'Hook' }
    const { deps } = fakeDeps([
      scores({ 'hook-gap': ['hook'] }),
      llmReply({ replacements: [{ id: 'hook', scenes: [shouty] }] }),
      rewrite(NEW_HOOK),
      scores(),
    ])
    const out = await runCritic(deps, input, base)
    expect(out.reviewed.script.scenes[0]).toEqual(NEW_HOOK)
    expect(out.discarded).toHaveLength(1)
  })

  it('asks again once for an unreadable score and stops with an error after two', async () => {
    const retry = fakeDeps([llmReply('nope'), scores()])
    await runCritic(retry.deps, input, base)
    expect(retry.calls).toHaveLength(2)
    expect(retry.calls[1]!.user).toContain('[fake studio.critic.scoreRetry]')
    const dead = fakeDeps([llmReply('nope')])
    await expect(runCritic(dead.deps, input, base)).rejects.toThrow(/could not be read twice in round 1/)
  })

  it('falls back to the best scored script when a later pass is unreadable', async () => {
    const { deps } = fakeDeps([scores({ 'hook-gap': ['hook'] }), rewrite(NEW_HOOK), llmReply('nope'), llmReply('nope')])
    const out = await runCritic(deps, input, base)
    expect(out.unreadable).toMatch(/^round 2: /)
    expect(out.reviewed.failed).toEqual(['hook-gap', 'critic unreadable'])
    expect(out.reviewed.script).toEqual(golden)
  })

  it('keeps the fixed hook rule: a rewrite that drops the hook is discarded', async () => {
    const opening = clone(golden)
    opening.scenes[0] = { ...opening.scenes[0]!, text: `@point ${hook.chosen.text.replace('. ', '. / @think ')}`, facts: [...hook.chosen.uses, ...opening.scenes[0]!.facts] }
    expect(studioScriptProblems(opening, ledger, STUDIO_LIMITS, hook)).toEqual([])
    const { deps, calls } = fakeDeps([scores({ 'hook-gap': ['hook'] }), rewrite(NEW_HOOK), rewrite(NEW_HOOK)])
    const out = await runCritic(deps, { ...input, script: opening, hook }, base)
    expect(calls[0]!.user).toContain('studio.critic.fixedHook.score')
    expect(calls[1]!.user).toContain('studio.critic.fixedHook.rewrite')
    expect(out.reviewed.script).toEqual(opening)
    expect(out.discarded.length).toBeGreaterThan(0)
  })

  it('marks the review canned when the script it reviews is a sample, and uses the script style', async () => {
    const { deps, calls } = fakeDeps([scores()])
    const sample: StudioScript = { ...golden, canned: true, style: 'educational' }
    const out = await runCritic(deps, { ...input, script: sample }, base)
    expect(out.reviewed.canned).toBe(true)
    expect(calls[0]!.user).toContain('addendum.educational')
  })

  it('logs with the job ids and never the narration or a prompt row', async () => {
    const { deps, lines } = fakeDeps([scores()])
    await runCritic(deps, input, base)
    expect(lines.find((l) => l.msg === 'critic done')?.obj).toMatchObject({ jobId: 'job-1', stage: 'studio.critic' })
    const all = JSON.stringify(lines)
    expect(all).not.toContain('[fake studio')
    expect(all).not.toContain(golden.caption)
  })
})

describe('prod critic: rounds 3 and one targeted truth rewrite', () => {
  const prod = { ...base, maxRounds: PROD_CRITIC_ROUNDS, truthRewrite: true }
  const calm = () => golden.scenes.find((s) => s.id === 'calm')!

  it('runs 3 rounds in prod', () => {
    expect(PROD_CRITIC_ROUNDS).toBe(3)
  })

  it('does not spend the extra rewrite when the truth lines pass', async () => {
    const { deps, calls } = fakeDeps([scores()])
    const out = await runCritic(deps, input, prod)
    expect(calls).toHaveLength(1)
    expect(out.passes).toHaveLength(1)
  })

  it('does not spend it for a failed line that is not a truth line', async () => {
    const { deps, calls } = fakeDeps([scores({ 'hook-gap': ['hook'] }), rewrite(NEW_HOOK), scores()])
    await runCritic(deps, input, prod)
    expect(calls).toHaveLength(3)
  })

  it('rewrites once more for a failed truth line, aimed at the truth lines only', async () => {
    const { deps, calls } = fakeDeps([
      scores({ 'claims-match-facts': ['calm'], 'hook-gap': ['hook'] }),
      rewrite(NEW_HOOK),
      scores({ 'claims-match-facts': ['calm'], 'hook-gap': ['hook'] }),
      rewrite(calm()),
      scores(),
    ])
    const out = await runCritic(deps, input, { ...prod, maxRounds: 1 })
    expect(calls.map((c) => c.label)).toEqual([
      'studio.critic.score',
      'studio.critic.rewrite',
      'studio.critic.score',
      'studio.critic.rewrite',
      'studio.critic.score',
    ])
    expect(calls[3]!.user).toContain('claims-match-facts fails here')
    expect(calls[3]!.user).not.toContain('hook-gap fails here')
    expect(out.reviewed.failed).toEqual([])
    expect(out.chosen.label).toBe('truth rewrite')
    expect(out.reviewed.rounds).toBe(1)
  })

  it('keeps the earlier script when the truth rewrite is rejected', async () => {
    const worse = { ...NEW_HOOK, text: '@point By *2099* a stranger / can read your *messages.*' }
    const { deps, calls } = fakeDeps([
      scores({ 'nuance-kept': ['calm'] }),
      rewrite(worse),
      rewrite(worse),
    ])
    const out = await runCritic(deps, input, { ...prod, maxRounds: 1 })
    expect(calls).toHaveLength(3)
    expect(out.reviewed.script).toEqual(golden)
    expect(out.reviewed.failed).toEqual(['nuance-kept'])
  })

  it('does nothing extra without the option', async () => {
    const { deps, calls } = fakeDeps([scores({ 'claims-match-facts': ['calm'] }), rewrite(worseThan())])
    await runCritic(deps, input, { ...base, maxRounds: 1 })
    expect(calls).toHaveLength(2)
  })
})

function worseThan() {
  return { ...NEW_HOOK, text: '@point By *2099* a stranger / can read your *messages.*' }
}

describe('chapter labels grounded only by a scene the rewrite replaces', () => {
  const prod = { ...base, maxRounds: PROD_CRITIC_ROUNDS, truthRewrite: true }
  const calmId = 'calm'
  const DIAGNOSE_TEXT =
    '@present The agency also said recent advances / @one_up in quantum computing do not pose / @think an immediate threat, so *diagnose* first.'
  const withDiagnose = (): StudioScript => {
    const s = withScene(golden, calmId, DIAGNOSE_TEXT)
    s.chapters = ['LOCK', 'QUANTUM', 'DIAGNOSE', 'STANDARDS']
    return s
  }
  const rephrased = () => ({
    ...clone(golden.scenes.find((x) => x.id === calmId)!),
    text: '@present The agency also said recent advances / @one_up in quantum computing do not pose / @think an immediate threat, so *check* first.',
  })

  it('fixture: the chapter is grounded by the narration and by nothing else', () => {
    const before = withDiagnose()
    expect(studioScriptProblems(before, ledger, STUDIO_LIMITS, null)).toEqual([])
    const after = withScene(before, calmId, rephrased().text)
    expect(studioScriptProblems(after, ledger, STUDIO_LIMITS, null)).toEqual([
      'chapters: "DIAGNOSE" is not in any ledger fact',
    ])
  })

  it('does not count the chapter as new when the rewrite replaced its only grounding', () => {
    const before = withDiagnose()
    const after = withScene(before, calmId, rephrased().text)
    expect(newProblems(before, after, ledger, STUDIO_LIMITS, null)).toEqual([])
  })

  it('still counts a chapter the replaced scene never grounded', () => {
    const before = withDiagnose()
    const after = withScene(before, calmId, rephrased().text)
    after.chapters = ['LOCK', 'QUANTUM', 'ZEBRA', 'STANDARDS']
    expect(newProblems(before, after, ledger, STUDIO_LIMITS, null)).toEqual([
      'chapters: "ZEBRA" is not in any ledger fact',
    ])
  })

  it('accepts the truth rewrite instead of discarding it, and the run passes', async () => {
    const failCalm = { 'claims-match-facts': [calmId] }
    const { deps, lines } = fakeDeps([
      scores(failCalm),
      rewrite(rephrased()),
      scores(),
    ])
    const out = await runCritic(
      deps,
      { ...input, script: withDiagnose() },
      { ...prod, maxRounds: 3, truthRewrite: false },
    )
    expect(out.discarded).toEqual([])
    expect(out.history).toHaveLength(1)
    expect(out.reviewed.failed).toEqual([])
    expect(lines.some((l) => l.msg === 'rewrite discarded')).toBe(false)
  })

  it('labels the final check and the truth rewrite with different rounds', async () => {
    const failTruth = { 'claims-match-facts': [calmId] }
    const { deps, lines } = fakeDeps([
      scores(failTruth),
      rewrite(withScene(golden, calmId, DIAGNOSE_TEXT).scenes.find((x) => x.id === calmId)!),
      scores(failTruth),
      rewrite(rephrased()),
      scores(),
    ])
    await runCritic(deps, input, { ...prod, maxRounds: 1 })
    const scored = lines.filter((l) => l.msg === 'round scored').map((l) => [l.obj.pass, l.obj.round])
    expect(scored).toEqual([
      ['round 1', 1],
      ['final check', 2],
      ['truth rewrite', 3],
    ])
    const accepted = lines.filter((l) => l.msg === 'rewrite accepted').map((l) => l.obj.pass)
    expect(accepted).toEqual(['round 1', 'truth rewrite'])
  })
})
