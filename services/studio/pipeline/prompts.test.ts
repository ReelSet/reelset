import { describe, expect, it } from 'vitest'
import { fakePromptSet } from '../test/fake-prompts'
import {
  MissingPromptError,
  MissingPromptVarError,
  PROMPT_CATALOG,
  KIND_PROMPT_NAMES,
  checkPromptSet,
  renderPrompt,
  renderPromptSet,
} from './prompts'

describe('renderPrompt', () => {
  it('fills camelCase variables and leaves the rest byte for byte', () => {
    const prompts = { 'a.b': '  keep\n\n{{firstName}} and {{n2}}.\n' }
    expect(renderPrompt(prompts, 'a.b', { firstName: 'x', n2: 7 })).toBe('  keep\n\nx and 7.\n')
  })

  it('does not read $ patterns or placeholders inside values', () => {
    const prompts = { a: '[{{v}}]' }
    expect(renderPrompt(prompts, 'a', { v: '$& {{v}} $1' })).toBe('[$& {{v}} $1]')
  })

  it('throws MissingPromptError with the name only', () => {
    const err = (() => {
      try {
        renderPrompt({ other: 'secret text' }, 'studio.x.y', {})
      } catch (e) {
        return e
      }
    })()
    expect(err).toBeInstanceOf(MissingPromptError)
    expect((err as MissingPromptError).promptName).toBe('studio.x.y')
    expect((err as Error).message).toContain('studio.x.y')
    expect((err as Error).message).not.toContain('secret text')
  })

  it('throws when a placeholder has no value, naming the prompt and the variable only', () => {
    const prompts = { a: 'private words {{missingOne}}' }
    try {
      renderPrompt(prompts, 'a', {})
      throw new Error('should throw')
    } catch (e) {
      expect(e).toBeInstanceOf(MissingPromptVarError)
      expect((e as Error).message).toContain('a')
      expect((e as Error).message).toContain('missingOne')
      expect((e as Error).message).not.toContain('private words')
    }
  })

  it('ignores variables the row does not use', () => {
    expect(renderPrompt({ a: 'plain' }, 'a', { unused: 'x' })).toBe('plain')
  })
})

describe('renderPromptSet', () => {
  it('renders the rows in the given order with one variable bag, no separator added', () => {
    const prompts = { a: 'A{{x}}\n', b: 'B\n\n', c: 'C{{y}}' }
    expect(renderPromptSet(prompts, ['c', 'a', 'b'], { x: 1, y: 2 })).toBe('C2A1\nB\n\n')
  })

  it('throws MissingPromptError for the first missing row', () => {
    expect(() => renderPromptSet({ a: '1' }, ['a', 'zzz', 'yyy'])).toThrow(MissingPromptError)
    expect(() => renderPromptSet({ a: '1' }, ['a', 'zzz'])).toThrow(/zzz/)
  })
})

describe('prompt catalog and checkPromptSet', () => {
  it('lists every row with its variables, all camelCase', () => {
    const names = Object.keys(PROMPT_CATALOG)
    expect(names.length).toBeGreaterThan(40)
    for (const name of names) expect(name).toMatch(/^studio\.[a-z]+(\.[A-Za-z]+)+$/)
    for (const vars of Object.values(PROMPT_CATALOG)) {
      for (const v of vars) expect(v).toMatch(/^[a-z][A-Za-z0-9]*$/)
    }
  })

  it('accepts the fake prompt set', () => {
    expect(checkPromptSet(fakePromptSet())).toEqual({ missing: [], unknown: [], badVars: [] })
  })

  it('reports missing rows, unknown rows and placeholders the catalog does not declare', () => {
    const set: Record<string, string> = { ...fakePromptSet() }
    delete set['studio.plan.tail']
    set['studio.other.thing'] = 'x'
    set['studio.facts.retry'] = '{{user}} {{surprise}}'
    const report = checkPromptSet(set)
    expect(report.missing).toEqual(['studio.plan.tail'])
    expect(report.unknown).toEqual(['studio.other.thing'])
    expect(report.badVars).toEqual([{ name: 'studio.facts.retry', variable: 'surprise' }])
  })

  it('does not echo prompt text in its report', () => {
    const report = checkPromptSet({ 'studio.facts.retry': 'PRIVATE {{oops}}' })
    expect(JSON.stringify(report)).not.toContain('PRIVATE')
  })
})

describe('kind guidance blocks', () => {
  it('are known to checkPromptSet but never reported missing', () => {
    expect(checkPromptSet(fakePromptSet()).missing).toEqual([])
    const withKinds = fakePromptSet({
      'studio.kind.repo': 'a',
      'studio.kind.video': 'b',
      'studio.kind.article': 'c',
      'studio.kind.discussion': 'd',
    })
    expect(checkPromptSet(withKinds)).toEqual({ missing: [], unknown: [], badVars: [] })
  })

  it('name one block per item kind', () => {
    expect(KIND_PROMPT_NAMES).toEqual({
      repo: 'studio.kind.repo',
      video: 'studio.kind.video',
      article: 'studio.kind.article',
      discussion: 'studio.kind.discussion',
    })
  })
})

