import { cp } from 'node:fs/promises'
import { join, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

export const KIT_ROOT = fileURLToPath(new URL('.', import.meta.url))

/** Files of the kit that belong in a job project; scenes and data.json come from the job. */
export function isKitFile(rel: string): boolean {
  const parts = rel.split(sep).join('/').split('/')
  if (rel.endsWith('.test.ts')) return false
  if (parts[0] === 'src') return parts[1] !== 'scenes' && parts.join('/') !== 'src/data.json'
  return parts[0] === 'public'
}

/** Copies the kit's `src/` (entry, Root, kit components) and `public/fonts` into a job project. */
export async function installKit(jobDir: string): Promise<void> {
  for (const dir of ['src', 'public']) {
    await cp(join(KIT_ROOT, dir), join(jobDir, dir), {
      recursive: true,
      filter: (source) => {
        const rel = relative(KIT_ROOT, source)
        return rel === dir || isKitFile(rel)
      },
    })
  }
}
