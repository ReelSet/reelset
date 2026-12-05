import type { CreditsDto } from '@/lib/api-types'

export type ReelFactSource = { url: string; title: string }
export type ReelFact = { text: string; sources: ReelFactSource[] }

export type ReelMention = {
  source: string
  url: string
  title: string | null
  author: string | null
  score: number | null
  comments: number | null
}

/** Everything a public reel page shows; video and poster are null once retention removed them. */
export type ReelPageData = {
  id: string
  visibility: 'public' | 'private'
  title: string
  tldr: string | null
  hook: string | null
  transcript: string | null
  topics: string[]
  kind: string
  canonicalUrl: string
  publishedAt: string
  renderedAt: string | null
  videoUrl: string | null
  posterUrl: string | null
  durationMs: number | null
  facts: ReelFact[]
  mentions: ReelMention[]
  credits: CreditsDto | null
}

export type ReelSummary = {
  id: string
  title: string
  tldr: string | null
  topics: string[]
  publishedAt: string
  updatedAt: string
  videoUrl: string | null
  posterUrl: string | null
  /** Small WebP for grids; null for renders without one, then use posterUrl. */
  thumbUrl: string | null
  durationMs: number | null
  source?: string | null
  views?: number
}

export type TopicCount = { slug: string; label: string; count: number }
