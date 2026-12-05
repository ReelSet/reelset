import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { PromptSlot } from '../../../contract/job'
import { reelContextVars } from './vars'
import type { AuthorReel, PromptVars } from './types'

export const KIT_FILES = [
  'tokens.ts',
  'data.ts',
  'clock.tsx',
  'measure.ts',
  'draw.tsx',
  'media.tsx',
]
export const KIT_SRC_DIR = fileURLToPath(new URL('../../kit/src/kit/', import.meta.url))

/** The kit files a scene may use, complete: they are the API the model writes against. */
export function loadKitSource(dir = KIT_SRC_DIR): string {
  return KIT_FILES.map((f) => `--- kit/${f} ---\n${readFileSync(join(dir, f), 'utf8')}`).join(
    '\n\n',
  )
}

/**
 * The system prefix every author call shares (so Claude can cache it): the pinned rows and the
 * kit source, then this reel's own facts.
 */
export function buildAuthorSystem(
  prompt: (slot: PromptSlot, vars?: PromptVars) => string,
  reel: AuthorReel,
  kit: string,
): string {
  return [
    prompt('system'),
    prompt('guide'),
    kit,
    prompt('examples'),
    prompt('reelContext', reelContextVars(reel)),
  ].join('\n\n')
}
