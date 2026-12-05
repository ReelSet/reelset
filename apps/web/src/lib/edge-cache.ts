/**
 * Which requests the Worker serves from the colo's Cache API. On Workers the Worker is the
 * origin, so `s-maxage` alone caches nothing; ISR HTML stays on OpenNext's own cache.
 */
const PREFIXES = ['/api/reel/', '/api/avatar/', '/api/showcase/']
const EXACT = new Set(['/llms.txt', '/llms-full.txt'])

const AUTH_COOKIE = /(?:^|;\s*)sb-[^=]*-auth-token/

export function isEdgeCacheableRequest(req: Request, adminHost: string | undefined): boolean {
  if (req.method !== 'GET') return false
  const url = new URL(req.url)
  if (adminHost && url.hostname === adminHost) return false
  if (!EXACT.has(url.pathname) && !PREFIXES.some((p) => url.pathname.startsWith(p))) return false
  if (req.headers.has('authorization') || req.headers.has('rsc')) return false
  return !AUTH_COOKIE.test(req.headers.get('cookie') ?? '')
}

export function isEdgeCacheableResponse(res: Response): boolean {
  if (res.status !== 200 || res.headers.has('set-cookie')) return false
  const cc = (res.headers.get('cache-control') ?? '').toLowerCase()
  return /\bpublic\b/.test(cc) && /\bs-maxage=\d+/.test(cc) && !/\b(?:private|no-store)\b/.test(cc)
}

const ORIGIN_CC = 'x-origin-cache-control'

// The zone's Browser Cache TTL (4h) overwrites cache-control on Cache API hits, so the
// origin value rides along in a side header and is restored when served.
export function forEdgeStore(res: Response): Response {
  const out = new Response(res.body, res)
  const cc = res.headers.get('cache-control')
  if (cc) out.headers.set(ORIGIN_CC, cc)
  return out
}

export function fromEdgeStore(res: Response): Response {
  const out = new Response(res.body, res)
  const cc = res.headers.get(ORIGIN_CC)
  if (cc) out.headers.set('cache-control', cc)
  out.headers.delete(ORIGIN_CC)
  return out
}

/** Host, path and sorted query; cookies, headers and the Range header never split entries. */
export function edgeCacheKey(req: Request): string {
  const url = new URL(req.url)
  url.searchParams.sort()
  url.hash = ''
  return `https://${url.host}${url.pathname}${url.search}`
}

/** Parses a single `bytes=` range against a known size; null when absent, multi-part or unsatisfiable. */
export function parseByteRange(
  header: string,
  size: number,
): { start: number; end: number } | null {
  const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim())
  if (!m || (m[1] === '' && m[2] === '') || size <= 0) return null
  let start: number
  let end: number
  if (m[1] === '') {
    start = Math.max(0, size - Number(m[2]))
    end = size - 1
  } else {
    start = Number(m[1])
    end = m[2] === '' ? size - 1 : Math.min(Number(m[2]), size - 1)
  }
  return start <= end && start < size ? { start, end } : null
}

/**
 * Answers a Range request from a full 200: production `caches.default.match` returns the whole
 * body, and Safari will not play video from a server that ignores Range.
 */
export async function withRange(full: Response, range: string | null): Promise<Response> {
  if (!range || full.status !== 200) return full
  const body = await full.arrayBuffer()
  const r = parseByteRange(range, body.byteLength)
  const headers = new Headers(full.headers)
  headers.set('accept-ranges', 'bytes')
  if (!r) {
    headers.set('content-range', `bytes */${body.byteLength}`)
    headers.delete('content-length')
    return new Response(null, { status: 416, headers })
  }
  headers.set('content-range', `bytes ${r.start}-${r.end}/${body.byteLength}`)
  headers.set('content-length', String(r.end - r.start + 1))
  return new Response(body.slice(r.start, r.end + 1), { status: 206, headers })
}

const CDN_CACHE_CONTROL = 'cloudflare-cdn-cache-control'
const SHARED_VARY = ['Host']
// OpenNext sends the ISR time left as s-maxage, down to 1s; a quiet page would then miss on almost
// every visit. Content changes purge the cache (expireReels), so the floor only delays rankings.
const MIN_EDGE_SECONDS = 300
const EDGE_STALE_SECONDS = 86_400

function addVary(current: string | null, names: string[]): string {
  const have = new Set((current ?? '').split(',').map((v) => v.trim().toLowerCase()))
  const missing = names.filter((n) => !have.has(n.toLowerCase()))
  return [current, ...missing].filter(Boolean).join(', ')
}

/**
 * Workers Cache answers before the Worker runs and keys on path and query only: not host, not
 * cookies. So only public-host responses Next already marks shared (`s-maxage`) may be stored,
 * and Host joins Vary so admin.reelset.app never gets public HTML. Accept stays out of Vary (every
 * browser sends its own, which splits the cache per browser), so negotiated markdown is never
 * stored and a markdown-preferring agent may get the cached HTML, which links its markdown.
 */
export function shapeForWorkersCache(
  req: Request,
  res: Response,
  adminHost: string | undefined,
): Response {
  if (res.status < 200) return res
  const out = new Response(res.body, res)
  const cc = (res.headers.get('cache-control') ?? '').toLowerCase()
  const sMaxAge = /\bs-maxage=(\d+)/.exec(cc)
  const shared =
    (req.method === 'GET' || req.method === 'HEAD') &&
    new URL(req.url).hostname !== adminHost &&
    res.status === 200 &&
    !res.headers.has('set-cookie') &&
    !(res.headers.get('content-type') ?? '').includes('markdown') &&
    sMaxAge !== null &&
    !/\b(?:private|no-store|no-cache)\b/.test(cc)
  if (!shared) {
    out.headers.set(CDN_CACHE_CONTROL, 'no-store')
    return out
  }
  const ttl = Math.max(Number(sMaxAge[1]), MIN_EDGE_SECONDS)
  out.headers.set(CDN_CACHE_CONTROL, `max-age=${ttl}, stale-while-revalidate=${EDGE_STALE_SECONDS}`)
  out.headers.set('vary', addVary(res.headers.get('vary'), SHARED_VARY))
  return out
}
