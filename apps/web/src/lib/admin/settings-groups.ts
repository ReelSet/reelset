import type { SettingField } from './settings-form'

/** One row of a section: a single field, or a toggle paired with its threshold. */
export type SettingRow = readonly SettingField[]

export type SettingsSection = {
  id: string
  title: string
  description: string
  note?: string
  collapsed: boolean
  rows: SettingRow[]
}

type RowSpec = string | readonly [toggle: string, threshold: string]

type SectionSpec = {
  id: string
  title: string
  description: string
  note?: string
  collapsed?: boolean
  rows: readonly RowSpec[]
}

// Keys shown on the Essentials tab (pipeline_paused as a status with a Resume button), not under Advanced.
export const ESSENTIAL_KEYS: readonly string[] = [
  'reel_pipeline',
  'craft_profile_name',
  'studio_daily_spend_cap_usd',
  'daily_reel_cap',
  'pipeline_paused',
]

export const OTHER_SECTION_ID = 'other'

export const SECTION_SPECS: readonly SectionSpec[] = [
  {
    id: 'daily-output',
    title: 'Daily output',
    description: 'Which items are good enough to become a reel, and how long reels are kept.',
    note: 'Reels per day lives on the Essentials tab.',
    rows: ['render_max_in_flight', 'min_item_score', 'reel_retention_days'],
  },
  {
    id: 'spending',
    title: 'Spending limits',
    description:
      'Daily caps in USD. When one is reached, that part of the system waits for the next UTC day.',
    note: 'The craft reel budget lives on the Essentials tab.',
    rows: ['pipeline_daily_spend_cap_usd', 'ask_daily_spend_cap_usd', 'scrape_daily_spend_cap_usd'],
  },
  {
    id: 'collect',
    title: 'What we collect',
    description:
      'The sources ingest reads from: subreddits, YouTube searches, news feeds and papers.',
    rows: [
      'reddit_subreddits',
      'youtube_search_queries',
      'youtube_max_age_days',
      'youtube_results_per_query',
      'news_feeds',
      'papers_hf_limit',
      'papers_arxiv_categories',
      'papers_arxiv_per_category',
      'papers_max_age_days',
    ],
  },
  {
    id: 'models',
    title: 'Writing and narration',
    description:
      'Models and the voice engine used while every item is processed, whichever reel version is live.',
    rows: ['script_model', 'script_effort', 'image_vet_model', 'tts_provider'],
  },
  {
    id: 'feed',
    title: 'Feed display',
    description: 'Which counts show on a reel, and how many it needs before they appear.',
    rows: [
      'feed_min_template',
      ['show_view_count', 'view_count_threshold'],
      ['show_like_count', 'like_count_threshold'],
      ['show_save_count', 'save_count_threshold'],
    ],
  },
  {
    id: 'ask',
    title: 'Ask',
    description: 'The AI box that answers questions with citations.',
    rows: ['ask_model', 'ask_hourly_limit_per_user'],
  },
  {
    id: 'users',
    title: 'Users and credits',
    description: 'What each person gets for free and what a generated reel costs them.',
    rows: ['monthly_free_credits', 'reel_credit_cost', 'notify_signups'],
  },
  {
    id: 'instagram',
    title: 'Instagram',
    description: 'How new reels are posted to the Instagram account.',
    rows: [
      'instagram_auto_post',
      'instagram_auto_post_gate',
      'instagram_publisher',
      'instagram_ai_label',
    ],
  },
  {
    id: 'admin',
    title: 'Admin',
    description: 'Where admin emails go and which time zone they use.',
    rows: ['admin_email', 'admin_time_zone'],
  },
  {
    id: 'classic',
    title: 'Classic version only',
    description: 'Settings for the old pipeline.',
    note: 'Not used by the live version; only matters if you roll back to Classic.',
    collapsed: true,
    rows: ['tts_chatterbox_voice', 'tts_aura_speaker', 'render_upgrade_enabled'],
  },
]

const OTHER_SECTION: SectionSpec = {
  id: OTHER_SECTION_ID,
  title: 'Other',
  description: 'Settings that do not belong to a section yet.',
  rows: [],
}

function rowKeys(row: RowSpec): readonly string[] {
  return typeof row === 'string' ? [row] : row
}

export function specKeys(specs: readonly SectionSpec[] = SECTION_SPECS): string[] {
  return specs.flatMap((spec) => spec.rows.flatMap(rowKeys))
}

function buildRow(row: RowSpec, byKey: ReadonlyMap<string, SettingField>): SettingRow {
  return rowKeys(row).flatMap((key) => byKey.get(key) ?? [])
}

/** Splits the generic setting fields into sections; a field no section claims lands in Other. */
export function groupSettingFields(
  fields: readonly SettingField[],
  specs: readonly SectionSpec[] = SECTION_SPECS,
): SettingsSection[] {
  const byKey = new Map(
    fields.filter((f) => !ESSENTIAL_KEYS.includes(f.def.key)).map((f) => [f.def.key, f]),
  )
  const claimed = new Set(specKeys(specs))
  const unclaimed = [...byKey.keys()].filter((key) => !claimed.has(key))
  const all = unclaimed.length > 0 ? [...specs, { ...OTHER_SECTION, rows: unclaimed }] : specs
  return all
    .map((spec) => ({
      id: spec.id,
      title: spec.title,
      description: spec.description,
      note: spec.note,
      collapsed: spec.collapsed ?? false,
      rows: spec.rows.map((row) => buildRow(row, byKey)).filter((row) => row.length > 0),
    }))
    .filter((section) => section.rows.length > 0)
}

/** Lists and strings are wide controls: their row stacks the label above them. */
export function isWideField(field: SettingField): boolean {
  return field.kind === 'list' || field.kind === 'string'
}
