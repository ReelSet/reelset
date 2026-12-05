import { createHash } from 'node:crypto'
import type { z } from 'zod'
import {
  AUTHOR_PROMPT_SLOTS,
  assertJobComplete,
  studioCraftJobSchema,
  type ResolvedPrompt,
  type StudioCraftJob,
} from '../contract/job'
import { KIT_VERSION } from '../craft/kit/src/kit/version'
import { PROMPT_CATALOG, type PromptSet } from '../pipeline/prompts'

/** Ids become folder names, so they are plain words: no dots, slashes or spaces. */
export const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/

export type StudioCraftRequest = StudioCraftJob

export type ParsedJob = { ok: true; job: StudioCraftRequest } | { ok: false; issues: string[] }

const shaOf = (text: string) => createHash('sha256').update(text).digest('hex')

function zodIssues(error: z.ZodError): string[] {
  return error.issues.map((i) => {
    const path = i.path.join('.') || 'job'
    const keys = i.code === 'unrecognized_keys' ? ` ${i.keys.join(', ')}` : ''
    return `${path}: ${i.code}${keys}`
  })
}

function semanticIssues(job: StudioCraftRequest): string[] {
  const out: string[] = []
  if (!SAFE_ID.test(job.jobId)) out.push('jobId: not a safe id')
  if (!SAFE_ID.test(job.itemId)) out.push('itemId: not a safe id')
  try {
    assertJobComplete(job)
  } catch (err) {
    out.push(`models: ${(err as Error).message}`)
  }
  if (job.profile.kit.version !== KIT_VERSION) {
    out.push(`kit: version ${job.profile.kit.version} is not supported`)
  }
  for (const slot of AUTHOR_PROMPT_SLOTS) {
    if (!job.prompts[slot]) out.push(`prompts: ${slot} is missing`)
  }
  for (const [slot, prompt] of Object.entries(job.prompts)) {
    if (prompt && shaOf(prompt.content) !== prompt.sha256) {
      out.push(`prompts: ${slot} does not match its sha256`)
    }
  }
  for (const name of Object.keys(PROMPT_CATALOG)) {
    if (!job.scriptPrompts[name]) out.push(`scriptPrompts: ${name} is missing`)
  }
  for (const [name, prompt] of Object.entries(job.scriptPrompts)) {
    if (prompt.name !== name) out.push(`scriptPrompts: ${name} has the name of another row`)
    else if (shaOf(prompt.content) !== prompt.sha256) {
      out.push(`scriptPrompts: ${name} does not match its sha256`)
    }
  }
  return out
}

/** Validates a `POST /render` body. Issues name fields and rules, never values. */
export function parseJobPayload(raw: unknown): ParsedJob {
  const parsed = studioCraftJobSchema.safeParse(raw)
  if (!parsed.success) return { ok: false, issues: zodIssues(parsed.error) }
  const issues = semanticIssues(parsed.data)
  return issues.length > 0 ? { ok: false, issues } : { ok: true, job: parsed.data }
}

/** The script pipeline's prompt rows as it reads them: row name to text. */
export function scriptPromptSet(rows: Record<string, ResolvedPrompt>): PromptSet {
  return Object.fromEntries(Object.entries(rows).map(([name, row]) => [name, row.content]))
}
