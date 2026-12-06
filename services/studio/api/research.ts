import type { Logger } from 'pino'
import type { ResearchFn, ResearchReply, ResearchRequest } from '../pipeline/deps'
import type { EvidenceChunk, NewsEvidence } from '../pipeline/shared'
import type { JobMention } from '../contract/job'

const DOC_PART_CHARS = 6000
const KINDS = new Set([
  'article',
  'comments',
  'readme',
  'release',
  'issue',
  'search-page',
  'page',
  'repo',
  'discussion',
  'video',
])
const MAX_POLL_ERRORS = 3
const EVIDENCE_BUDGET = { maxUsd: 0.15, maxSearches: 4, maxPages: 12, targetChars: 100_000 }
const EVIDENCE_BODY_CHARS = 20_000

export type ResearchFailureReason =
  | 'busy'
  | 'timeout'
  | 'failed'
  | 'unreachable'
  | 'redirect'
  | 'bad_answer'
  | 'status'
  | 'outside_job'

/** Messages carry the reason and a status only: nothing the service sent back. */
export class ResearchFailure extends Error {
  constructor(
    readonly reason: ResearchFailureReason,
    readonly status?: number,
  ) {
    super(`research ${reason}${status ? ` (${status})` : ''}`)
    this.name = 'ResearchFailure'
  }
}

export type ResearchClientOptions = {
  /** The research service on this box, for example http://127.0.0.1:8088. */
  baseUrl: string
  /** Sent as a bearer token when set. */
  token: string
  logger: Logger
  fetch?: typeof fetch
  sleep?: (ms: number) => Promise<void>
  pollMs?: number
  timeoutMs?: number
  requestTimeoutMs?: number
  /** Research may only run inside a job: when this says no, every call is refused unsent. */
  inJob?: () => boolean
}

type Dossier = {
  documents: { url: string; title: string; kind: string; text: string }[]
  warnings: string[]
  costUsd: number
  jobId: string
}

type ItemForEvidence = {
  itemId: string
  title: string
  canonicalUrl: string
  source: 'hn' | 'github' | 'news' | 'reddit' | 'youtube' | 'papers'
  evidence?: string
  /** Other pages the item was mentioned on; each is read next to the canonical url. */
  mentions?: readonly JobMention[]
}

const KIND_OF_SOURCE = {
  hn: 'article',
  news: 'article',
  github: 'repo',
  youtube: 'video',
  papers: 'paper',
  reddit: 'discussion',
} as const

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v)
const text = (v: unknown) => (typeof v === 'string' ? v : '')

export function hostOf(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, '')
  } catch {
    return 'unknown'
  }
}

/** Cuts a page at paragraph breaks into parts of about `size` characters; a longer paragraph is cut. */
export function splitDocument(body: string, size: number = DOC_PART_CHARS): string[] {
  const parts: string[] = []
  let current = ''
  const flush = () => {
    if (current.trim()) parts.push(current.trim())
    current = ''
  }
  for (const paragraph of body.split(/\n{2,}/)) {
    let rest = paragraph
    while (rest.length > size) {
      flush()
      parts.push(rest.slice(0, size))
      rest = rest.slice(size)
    }
    if (current.length + rest.length + 2 > size) flush()
    current = current ? `${current}\n\n${rest}` : rest
  }
  flush()
  return parts
}

/** The canonical page with the item's own text, then each other page it was mentioned on. */
const DISCUSSION_HOSTS = ['news.ycombinator.com', 'reddit.com', 'redd.it']

function isDiscussionUrl(url: string): boolean {
  const host = hostOf(url).toLowerCase()
  return DISCUSSION_HOSTS.some((h) => host === h || host.endsWith(`.${h}`))
}

/**
 * An HN or Reddit item's canonical url is usually the article it links to; read as a thread it
 * yields nothing, so it goes to the service as the news article it is.
 */
export function canonicalSource(item: Pick<ItemForEvidence, 'source' | 'canonicalUrl'>) {
  const discussion = item.source === 'hn' || item.source === 'reddit'
  return discussion && !isDiscussionUrl(item.canonicalUrl) ? 'news' : item.source
}

export function mentionsFor(item: ItemForEvidence) {
  const seen = new Set([item.canonicalUrl])
  const extra = (item.mentions ?? []).flatMap((m, i) => {
    if (seen.has(m.url)) return []
    seen.add(m.url)
    return [
      {
        id: `${item.itemId}:m${i + 1}`,
        source: m.source,
        url: m.url,
        linkedUrl: m.url,
        title: m.title ?? hostOf(m.url),
      },
    ]
  })
  return [
    {
      id: item.itemId,
      source: canonicalSource(item),
      url: item.canonicalUrl,
      linkedUrl: item.canonicalUrl,
      title: item.title,
      ...(item.evidence ? { body: item.evidence.slice(0, EVIDENCE_BODY_CHARS) } : {}),
    },
    ...extra,
  ]
}

/**
 * Client of the research service on the same box. It is only called from inside a running job, so
 * the box's single job lock also covers research.
 */
export function createResearchClient(opts: ResearchClientOptions) {
  const call = opts.fetch ?? fetch
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)))
  const pollMs = opts.pollMs ?? 2000
  const timeoutMs = opts.timeoutMs ?? 10 * 60_000
  const requestTimeoutMs = opts.requestTimeoutMs ?? 20_000
  const base = opts.baseUrl.replace(/\/+$/, '')
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    ...(opts.token ? { authorization: `Bearer ${opts.token}` } : {}),
  }

  async function request(url: string, init: RequestInit) {
    if (opts.inJob && !opts.inJob()) throw new ResearchFailure('outside_job')
    let res: Response
    try {
      res = await call(url, {
        ...init,
        headers,
        redirect: 'manual',
        signal: AbortSignal.timeout(requestTimeoutMs),
      })
    } catch {
      throw new ResearchFailure('unreachable')
    }
    if ((res.type as string) === 'opaqueredirect' || (res.status >= 300 && res.status < 400)) {
      throw new ResearchFailure('redirect', res.status)
    }
    return res
  }

  async function dossier(body: Record<string, unknown>, itemId: string): Promise<Dossier> {
    const log = opts.logger.child({ stage: 'research', itemId })
    const submit = await request(`${base}/v1/dossier`, {
      method: 'POST',
      body: JSON.stringify(body),
    })
    if (submit.status === 429) throw new ResearchFailure('busy', 429)
    if (submit.status !== 202) throw new ResearchFailure('status', submit.status)
    const accepted = (await submit.json().catch(() => null)) as { jobId?: unknown } | null
    const jobId = typeof accepted?.jobId === 'string' ? accepted.jobId : ''
    if (!jobId) throw new ResearchFailure('bad_answer')
    log.info({ researchJobId: jobId }, 'research job submitted')

    const started = Date.now()
    let errors = 0
    for (;;) {
      if (Date.now() - started > timeoutMs) throw new ResearchFailure('timeout')
      await sleep(pollMs)
      let job: unknown
      try {
        const res = await request(`${base}/v1/jobs/${encodeURIComponent(jobId)}`, { method: 'GET' })
        if (res.status !== 200) throw new ResearchFailure('status', res.status)
        job = await res.json().catch(() => null)
        if (!isRecord(job)) throw new ResearchFailure('bad_answer')
      } catch (err) {
        if (
          err instanceof ResearchFailure &&
          err.reason !== 'redirect' &&
          ++errors < MAX_POLL_ERRORS
        ) {
          log.warn({ researchJobId: jobId, errors }, 'research poll failed, retrying')
          continue
        }
        throw err
      }
      errors = 0
      const status = (job as Record<string, unknown>).status
      if (status === 'failed') throw new ResearchFailure('failed')
      if (status !== 'done') continue
      const record = job as Record<string, unknown>
      const docs =
        isRecord(record.dossier) && Array.isArray(record.dossier.documents)
          ? record.dossier.documents
          : []
      const documents = docs.filter(isRecord).map((d) => ({
        url: text(d.url),
        title: text(d.title),
        kind: text(d.kind),
        text: text(d.text),
      }))
      const warnings = Array.isArray(record.warnings)
        ? record.warnings.map(text).filter(Boolean)
        : []
      const costUsd = typeof record.costUsd === 'number' && record.costUsd >= 0 ? record.costUsd : 0
      log.info(
        { researchJobId: jobId, documents: documents.length, warnings: warnings.length, costUsd },
        'research job done',
      )
      return { documents, warnings, costUsd, jobId }
    }
  }

  /** The concept background: the plan's queries only, no source material of the item. */
  const research: ResearchFn = async (req: ResearchRequest): Promise<ResearchReply | null> => {
    const out = await dossier(
      {
        itemId: req.itemId,
        title: req.title,
        kind: 'article',
        canonicalUrl: req.canonicalUrl,
        mode: 'dump',
        mentions: [],
        budget: req.budget,
        queries: req.queries,
      },
      req.itemId,
    )
    return {
      documents: out.documents.map((d) => ({ url: d.url, title: d.title, text: d.text })),
      warnings: out.warnings,
      costUsd: out.costUsd,
      jobId: out.jobId,
    }
  }

  function chunksFrom(item: ItemForEvidence, documents: Dossier['documents']): NewsEvidence {
    const chunks: EvidenceChunk[] = []
    if (item.evidence?.trim()) {
      chunks.push({
        id: `${item.itemId}:story`,
        mentionId: item.itemId,
        source: item.source,
        text: item.evidence.trim(),
      })
    }
    documents.forEach((doc, docIndex) => {
      if (!doc.url || !doc.text.trim()) return
      const kind = KINDS.has(doc.kind) ? doc.kind : 'page'
      const parts = splitDocument(doc.text)
      parts.forEach((part, i) => {
        const where = parts.length > 1 ? `, part ${i + 1} of ${parts.length}` : ''
        chunks.push({
          id: `${item.itemId}:doc${docIndex}:${i}`,
          mentionId: item.itemId,
          source: item.source,
          label: kind,
          sourceUrl: doc.url,
          text: `[${kind}, ${hostOf(doc.url)}${where}] ${doc.title || doc.url} (source: ${doc.url})\n${part}`,
        })
      })
    })
    return { chunks, promptChunkIds: chunks.map((c) => c.id) }
  }

  /**
   * What the plan reads: the item's own text plus a dump of its page and what the service finds
   * around it. When the service cannot be reached the item's own text stands alone; null means
   * there is nothing to plan from.
   */
  async function evidence(item: ItemForEvidence): Promise<NewsEvidence | null> {
    const log = opts.logger.child({ stage: 'research', itemId: item.itemId })
    let documents: Dossier['documents'] = []
    try {
      const out = await dossier(
        {
          itemId: item.itemId,
          title: item.title,
          kind: KIND_OF_SOURCE[item.source],
          canonicalUrl: item.canonicalUrl,
          mode: 'dump',
          mentions: mentionsFor(item),
          budget: EVIDENCE_BUDGET,
          queries: [],
        },
        item.itemId,
      )
      documents = out.documents
    } catch (err) {
      log.warn(
        { reason: err instanceof ResearchFailure ? err.reason : 'error' },
        'research failed, using the item text alone',
      )
    }
    const out = chunksFrom(item, documents)
    return out.chunks.length > 0 ? out : null
  }

  return { research, evidence }
}

export type ResearchClient = ReturnType<typeof createResearchClient>
