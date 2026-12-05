import { errorFields, type Logger } from '@reelset/core'
import { revalidateTag } from 'next/cache'
import { FEED_TAG, reelTag } from '@/lib/cache-tags'
import { cfContext } from '@/server/cf'

type PurgeCtx = {
  cache?: { purge(opts: { purgeEverything: true }): Promise<unknown> }
  waitUntil(promise: Promise<unknown>): void
}

// expire: 0 drops the entries now; the default profile would serve the taken-down page once more.
const NOW = { expire: 0 }

/** Drops the cached /r/ pages, OG images and anonymous feeds that may show these items. */
export function expireReels(itemIds: readonly string[], log: Logger): void {
  if (itemIds.length === 0) return
  try {
    for (const id of new Set(itemIds)) revalidateTag(reelTag(id), NOW)
    revalidateTag(FEED_TAG, NOW)
    log.info({ items: itemIds.length }, 'reel caches expired')
  } catch (err) {
    log.warn({ ...errorFields(err), items: itemIds.length }, 'reel cache expiry failed')
  }
  purgeWorkersCache(itemIds.length, log)
}

// Workers Cache answers before Next runs, so revalidateTag alone leaves it serving the old page.
// Nearly every page embeds the anonymous feed, so the whole cache goes, as FEED_TAG does in ISR.
function purgeWorkersCache(items: number, log: Logger): void {
  const ctx = cfContext()?.ctx as PurgeCtx | undefined
  if (!ctx) return
  if (!ctx.cache) {
    log.warn({ items }, 'workers cache purge unavailable on this context')
    return
  }
  ctx.waitUntil(
    ctx.cache
      .purge({ purgeEverything: true })
      .then((result) => log.info({ items, result }, 'workers cache purged'))
      .catch((err) => log.warn({ ...errorFields(err), items }, 'workers cache purge failed')),
  )
}
