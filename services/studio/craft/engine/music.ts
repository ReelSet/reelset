import { readdir, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

/** The beds that ship with the package: the classic pipeline's four. */
export const DEFAULT_MUSIC_DIR = fileURLToPath(new URL('../audio/music', import.meta.url))

const BED_FILE = /^bed.*\.m4a$/

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
  return c >>> 0
})

/** The same checksum as Python's zlib.crc32, which the classic pipeline picks its bed with. */
export function crc32(text: string): number {
  let c = 0xffffffff
  for (const byte of Buffer.from(text)) c = CRC_TABLE[(c ^ byte) & 0xff]! ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

export type BedChoice = { file: string; name: string }

const isFile = (path: string) =>
  stat(path).then(
    (s) => s.isFile(),
    () => false,
  )

async function bedsIn(dir: string): Promise<string[]> {
  const names = await readdir(dir).catch(() => [])
  const beds = names.filter((n) => BED_FILE.test(n)).sort()
  const present = await Promise.all(beds.map((n) => isFile(join(dir, n))))
  return beds.filter((_, i) => present[i])
}

/**
 * The bed for one job: an explicit file when it exists, else a stable pick from the folder by the
 * job id, so a retry of a job keeps its music. Null when there is no bed to play.
 */
export async function chooseBed(input: {
  jobId: string
  override: string | null
  dir: string | null
}): Promise<BedChoice | null> {
  if (input.override && (await isFile(input.override))) {
    return { file: input.override, name: input.override.split('/').pop() ?? input.override }
  }
  if (!input.dir) return null
  const beds = await bedsIn(input.dir)
  const name = beds[crc32(input.jobId) % beds.length]
  return name ? { file: join(input.dir, name), name } : null
}
