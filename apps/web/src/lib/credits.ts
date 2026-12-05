import { z } from 'zod'
import type { CreditsDto } from './api-types'

const MAX_STOCK_CREDITS = 10
const MAX_CITED_SOURCES = 6
const MAX_SOURCE_TITLE = 300
const REPO_RE = /^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/

const entrySchema = z.object({
  kind: z.string(),
  provider: z.string().nullish(),
  creator: z.string().nullish(),
  creatorUrl: z.string().nullish(),
  repo: z.string().nullish(),
  url: z.string().nullish(),
  title: z.string().nullish(),
  host: z.string().nullish(),
})

function safeUrl(raw: string | null | undefined): string | null {
  if (!raw) return null
  try {
    const url = new URL(raw)
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.toString() : null
  } catch {
    return null
  }
}

function hostOfUrl(url: string): string {
  return new URL(url).hostname.replace(/^www\./, '')
}

function citedSource(entry: z.infer<typeof entrySchema>): CreditsDto['sources'][number] | null {
  const url = safeUrl(entry.url)
  if (!url) return null
  const host = entry.host?.trim().slice(0, 200) || hostOfUrl(url)
  const title = entry.title?.trim().slice(0, MAX_SOURCE_TITLE) || host
  return { title, url, host }
}

function decode(raw: unknown): unknown {
  if (typeof raw !== 'string') return raw
  try {
    return JSON.parse(raw)
  } catch {
    return null
  }
}

export function toCreditsDto(raw: unknown): CreditsDto | null {
  const value = decode(raw)
  if (!Array.isArray(value)) return null

  const stock: CreditsDto['stock'] = []
  const sources: CreditsDto['sources'] = []
  const seen = new Set<string>()
  const seenSources = new Set<string>()
  let demo: CreditsDto['demo'] = null

  for (const candidate of value) {
    const parsed = entrySchema.safeParse(candidate)
    if (!parsed.success) continue
    const entry = parsed.data

    if (entry.kind === 'stock' && (entry.provider ?? 'pexels') === 'pexels') {
      const url = safeUrl(entry.url) ?? safeUrl(entry.creatorUrl)
      if (!url || seen.has(url) || stock.length >= MAX_STOCK_CREDITS) continue
      seen.add(url)
      const creator = entry.creator?.trim().slice(0, 80) || null
      stock.push({ creator, url })
    } else if (entry.kind === 'source') {
      const source = citedSource(entry)
      if (!source || seenSources.has(source.url) || sources.length >= MAX_CITED_SOURCES) continue
      seenSources.add(source.url)
      sources.push(source)
    } else if (entry.kind === 'demo' && !demo) {
      const repo = entry.repo?.trim()
      if (repo && REPO_RE.test(repo)) demo = { repo, url: `https://github.com/${repo}` }
    }
  }

  return stock.length || sources.length || demo ? { stock, demo, sources } : null
}

/** Cited sources the mentions list does not already show, so none is listed or counted twice. */
export function citedSourcesBeyond(
  credits: CreditsDto | null,
  mentionUrls: readonly string[],
): CreditsDto['sources'] {
  if (!credits || credits.sources.length === 0) return []
  const shown = new Set(mentionUrls.map((url) => safeUrl(url) ?? url))
  return credits.sources.filter((source) => !shown.has(source.url))
}
