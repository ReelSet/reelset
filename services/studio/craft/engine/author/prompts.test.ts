import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import type { ResolvedPrompt } from '../../../contract/job'
import { MissingPromptError, MissingPromptVarError } from '../../../pipeline/prompts'
import { PromptHashError, slotPrompts } from './prompts'

const row = (name: string, content: string, version = 1): ResolvedPrompt => ({
  name,
  version,
  sha256: createHash('sha256').update(content).digest('hex'),
  content,
})

describe('slotPrompts', () => {
  const rows = {
    sceneTask: row('craft.sceneTask', 'scene {{id}} from {{t0Exact}} to {{t1Exact}}', 3),
    system: row('craft.system', 'plain'),
  }

  it('renders a slot with its variables', () => {
    const p = slotPrompts(rows)
    expect(p.prompt('sceneTask', { id: 'hook', t0Exact: 0, t1Exact: 3.5 })).toBe(
      'scene hook from 0 to 3.5',
    )
    expect(p.prompt('system')).toBe('plain')
  })

  it('does not expand placeholders inside a variable', () => {
    expect(
      slotPrompts(rows).prompt('sceneTask', { id: '{{t0Exact}}', t0Exact: 1, t1Exact: 2 }),
    ).toBe('scene {{t0Exact}} from 1 to 2')
  })

  it('throws for a missing slot or variable, naming them only', () => {
    const p = slotPrompts(rows)
    expect(() => p.prompt('guide')).toThrow(MissingPromptError)
    expect(() => p.prompt('sceneTask', { id: 'a' })).toThrow(MissingPromptVarError)
    expect(() => p.prompt('sceneTask', { id: 'a' })).toThrow(/t0Exact/)
  })

  it('knows which slots it has and lists name, version and sha only', () => {
    const p = slotPrompts(rows)
    expect(p.hasPrompt('system')).toBe(true)
    expect(p.hasPrompt('guide')).toBe(false)
    expect(p.promptRefs).toContainEqual({
      slot: 'sceneTask',
      name: 'craft.sceneTask',
      version: 3,
      sha256: rows.sceneTask.sha256,
    })
    expect(JSON.stringify(p.promptRefs)).not.toContain('plain')
  })

  it('refuses a row whose content does not match its hash, without quoting it', () => {
    const bad = { system: { ...row('craft.system', 'plain'), content: 'edited text' } }
    expect(() => slotPrompts(bad)).toThrow(PromptHashError)
    expect(() => slotPrompts(bad)).toThrow(/craft\.system@1/)
    expect(() => slotPrompts(bad)).not.toThrow(/edited text/)
    expect(() => slotPrompts(bad, { verify: false })).not.toThrow()
  })
})
