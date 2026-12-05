import { createHash } from 'node:crypto'
import type { PromptSlot, ResolvedPrompt } from '../../../contract/job'
import { renderPrompt } from '../../../pipeline/prompts'
import type { PromptRef, PromptVars } from './types'

export class PromptHashError extends Error {
  constructor(
    readonly slot: string,
    name: string,
    version: number,
  ) {
    super(`prompt ${slot} (${name}@${version}) does not match its sha256`)
    this.name = 'PromptHashError'
  }
}

/** The resolved rows of a job, by slot: render with `prompt`, report with `promptRefs`. */
export function slotPrompts(
  rows: Partial<Record<PromptSlot, ResolvedPrompt>>,
  opts: { verify?: boolean } = {},
) {
  const set: Record<string, string> = {}
  const promptRefs: PromptRef[] = []
  for (const [slot, row] of Object.entries(rows)) {
    if (!row) continue
    if (opts.verify !== false) {
      const sha = createHash('sha256').update(row.content).digest('hex')
      if (sha !== row.sha256) throw new PromptHashError(slot, row.name, row.version)
    }
    set[slot] = row.content
    promptRefs.push({ slot, name: row.name, version: row.version, sha256: row.sha256 })
  }
  return {
    prompt: (slot: PromptSlot, vars: PromptVars = {}) => renderPrompt(set, slot, vars),
    hasPrompt: (slot: PromptSlot) => Object.hasOwn(set, slot),
    promptRefs,
  }
}
