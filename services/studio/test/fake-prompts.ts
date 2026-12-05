import { PROMPT_CATALOG, type PromptSet } from '../pipeline/prompts'

/** A prompt set of fake rows: each says its own name and has its variables, nothing else. */
export function fakePromptSet(overrides: Record<string, string> = {}): PromptSet {
  const rows: Record<string, string> = {}
  for (const [name, vars] of Object.entries(PROMPT_CATALOG)) {
    rows[name] = `[fake ${name}]${vars.map((v) => ` {{${v}}}`).join('')}\n`
  }
  return { ...rows, ...overrides }
}
