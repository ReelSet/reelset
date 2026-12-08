import {
  CLAUDE_MODELS,
  CLAUDE_PRICING,
  DEFAULT_CLAUDE_MODEL,
  GATE_SETTING_KEY_PREFIX,
  SETTINGS,
  settingEnumOptions,
  type ClaudeModel,
  type SettingDef,
} from '@reelset/core'

export type SettingKind = 'number' | 'list' | 'enum' | 'boolean' | 'string'

type SettingFieldBase = {
  name: keyof typeof SETTINGS
  def: SettingDef<unknown>
  label: string
  hint: string
}

export type SettingField = SettingFieldBase &
  (
    | { kind: 'number' | 'list' | 'boolean' | 'string' }
    | { kind: 'enum'; options: readonly string[] }
  )

function formatUsd(perMTok: number): string {
  return perMTok < 1 ? `$${perMTok.toFixed(2)}` : `$${perMTok}`
}

function modelPriceLabel(model: ClaudeModel): string {
  const { input, output } = CLAUDE_PRICING[model].standard
  const times = Math.round(input / CLAUDE_PRICING[DEFAULT_CLAUDE_MODEL].standard.input)
  const tier = model.split('-')[1] ?? model
  return `${tier} ${formatUsd(input)}/${formatUsd(output)} (${times}x)`
}

// Built from the core price table so the hint never drifts from what spend tracking charges.
const MODEL_PRICES = `per MTok in/out: ${CLAUDE_MODELS.map(modelPriceLabel).join(', ')}`

const HINTS: Record<string, string> = {
  daily_reel_cap:
    'Reels made per UTC day (max items admitted to the pipeline); also caps Instagram auto posts',
  render_max_in_flight:
    'Max items queued or rendering at once; the rest wait as embedded until a render box frees up',
  min_item_score: 'Admission threshold, 0 to 1',
  reel_retention_days: 'Days a reel stays in R2 after publishing',
  pipeline_daily_spend_cap_usd: 'Ingest and render spend cap per UTC day, USD',
  ask_daily_spend_cap_usd: 'Ask spend cap per UTC day, USD',
  ask_hourly_limit_per_user: 'Ask questions per user per hour',
  reddit_subreddits: 'One subreddit per line',
  youtube_search_queries: 'One YouTube search query per line (commas are kept)',
  youtube_max_age_days: 'Only videos published within this many days, 1 to 30',
  youtube_results_per_query: 'Search results fetched per query',
  news_feeds: 'One RSS or Atom URL per line',
  tts_provider:
    'Narration voice: edge (free), aura2 (Workers AI, paid per char), kokoro (local), chatterbox (Chatterbox Nano on Modal, falls back to kokoro), qwen (Qwen3-TTS genz clone on a Modal GPU, falls back to chatterbox then kokoro; scripts get spoken-style rules)',
  tts_chatterbox_voice:
    'Chatterbox narrator for new renders only (existing reels keep their voice): genz, voice4 (Chatterbox demo woman), af_heart (Kokoro). Qwen always uses genz',
  script_model: `Writes reel scripts from the next ingest batch; ${MODEL_PRICES}`,
  script_effort: 'Script thinking depth; medium keeps narration on length, high costs more output',
  image_vet_model: `Vets up to 6 images per item; ${MODEL_PRICES}`,
  ask_model: `Answers Ask questions from the next request; ${MODEL_PRICES}`,
  render_upgrade_enabled: 'Re-render older reels when a newer template ships',
  show_view_count: 'Show the view count on reels once it reaches the minimum',
  view_count_threshold: 'Minimum views before the count is shown (0 = always)',
  show_like_count: 'Show the like count on reels once it reaches the minimum',
  like_count_threshold: 'Minimum likes before the count is shown (0 = always, shows 0)',
  show_save_count: 'Show the save count on reels once it reaches the minimum',
  save_count_threshold: 'Minimum saves before the count is shown (0 = always)',
  notify_signups: 'Email the admin address once for every new user signup',
  admin_time_zone: 'Time zone for times in admin emails (IANA name, e.g. Asia/Kolkata)',
  admin_email: 'Where credit requests and other admin notifications are emailed',
  monthly_free_credits:
    'Free credits every user gets each UTC month; unused credits do not roll over',
  reel_credit_cost: 'Credits charged per generated reel',
  instagram_auto_post:
    'Queue every new reel for Instagram (up to daily_reel_cap per day); false = post by hand only',
  instagram_auto_post_gate:
    'Auto post only reels the gate said should be reels (your Agree/Disagree label wins). Reels the gate never judged are not auto posted, so keep gate_mode on Shadow or Live',
  instagram_publisher:
    'How reels reach Instagram: unofficial = the instagrapi login on the render box; official = the Meta API with the access token saved on the Instagram admin page',
  reel_pipeline:
    'Version used for new reels. studio-craft needs the active profile to resolve, otherwise the save is refused; a craft reel that cannot be made waits and retries, it never becomes classic; classic is only the rollback value',
  craft_profile_name:
    'Which craft profile (recipe) new craft renders use. Activate versions on the Reel version tab',
  studio_daily_spend_cap_usd:
    'Craft (studio) LLM spend cap per UTC day, USD; over it, craft reels wait for the next UTC day (never classic)',
  feed_min_template:
    'Reels rendered with an older template than this stay out of the feed (0 = show every reel)',
  papers_hf_limit: 'Hugging Face daily papers fetched per run, 1 to 100',
  papers_arxiv_categories: 'arXiv categories to pull, one per line (for example cs.AI)',
  papers_arxiv_per_category: 'Newest arXiv papers fetched per category, 0 to 50',
  papers_max_age_days: 'Only papers published within this many days, 1 to 30',
  scrape_daily_spend_cap_usd:
    'Paid Firecrawl fallback for pages that cannot be read directly; spend cap per UTC day, USD',
  tts_aura_speaker: 'Aura 2 speaker, used only when the narration voice engine is aura2',
  pipeline_paused:
    'Set by the pipeline itself when a provider quota or billing error pauses LLM stages; not meant to be edited by hand',
  instagram_ai_label:
    "Official publisher only: mark each reel with Instagram's AI-generated label (is_ai_generated)",
}

const LABELS: Record<string, string> = {
  daily_reel_cap: 'Reels per day',
  render_max_in_flight: 'Renders at once',
  min_item_score: 'Minimum item score',
  feed_min_template: 'Oldest template in the feed',
  reel_retention_days: 'Keep reels for (days)',
  pipeline_daily_spend_cap_usd: 'Pipeline daily budget (USD)',
  ask_daily_spend_cap_usd: 'Ask daily budget (USD)',
  scrape_daily_spend_cap_usd: 'Page scraping daily budget (USD)',
  ask_hourly_limit_per_user: 'Questions per user per hour',
  reddit_subreddits: 'Subreddits',
  youtube_search_queries: 'YouTube searches',
  youtube_max_age_days: 'YouTube video max age (days)',
  youtube_results_per_query: 'Results per YouTube search',
  news_feeds: 'News feeds',
  papers_hf_limit: 'Hugging Face papers per run',
  papers_arxiv_categories: 'arXiv categories',
  papers_arxiv_per_category: 'arXiv papers per category',
  papers_max_age_days: 'Paper max age (days)',
  tts_provider: 'Narration voice engine',
  tts_aura_speaker: 'Aura speaker',
  tts_chatterbox_voice: 'Chatterbox voice',
  script_model: 'Script model',
  script_effort: 'Script thinking depth',
  image_vet_model: 'Image check model',
  ask_model: 'Ask model',
  render_upgrade_enabled: 'Re-render older reels',
  show_view_count: 'Show view count',
  view_count_threshold: 'Minimum views',
  show_like_count: 'Show like count',
  like_count_threshold: 'Minimum likes',
  show_save_count: 'Show save count',
  save_count_threshold: 'Minimum saves',
  notify_signups: 'Email me on new signups',
  admin_time_zone: 'Admin email time zone',
  admin_email: 'Admin email',
  monthly_free_credits: 'Free credits per month',
  reel_credit_cost: 'Credits per reel',
  instagram_auto_post: 'Auto post to Instagram',
  instagram_auto_post_gate: 'Only auto post gate-approved reels',
  instagram_publisher: 'Publishing method',
  instagram_ai_label: 'AI-generated label',
  reel_pipeline: 'Reel version',
  craft_profile_name: 'Craft profile',
  studio_daily_spend_cap_usd: 'Daily craft budget (USD)',
  pipeline_paused: 'Pipeline pause',
}

function settingField(name: keyof typeof SETTINGS): SettingField {
  const def = SETTINGS[name] as SettingDef<unknown>
  const base = { name, def, label: LABELS[def.key] ?? def.key, hint: HINTS[def.key] ?? '' }
  const options = settingEnumOptions(def)
  if (options) return { ...base, kind: 'enum', options }
  if (typeof def.default === 'boolean') return { ...base, kind: 'boolean' }
  if (typeof def.default === 'string') return { ...base, kind: 'string' }
  return { ...base, kind: Array.isArray(def.default) ? 'list' : 'number' }
}

const DIRECTOR_KEY_PREFIX = 'director_'
// The learning loop's run stamp and "Run now" flag are driven from the Learning page.
const LEARNING_KEY_PREFIX = 'learning_'
const OWN_PAGE_KEY_PREFIXES = [DIRECTOR_KEY_PREFIX, GATE_SETTING_KEY_PREFIX, LEARNING_KEY_PREFIX]

// Director and gate settings have their own pages (long text, objects); the generic form cannot edit those.
export function settingFields(): SettingField[] {
  return (Object.keys(SETTINGS) as (keyof typeof SETTINGS)[])
    .filter(
      (name) => !OWN_PAGE_KEY_PREFIXES.some((prefix) => SETTINGS[name].key.startsWith(prefix)),
    )
    .map(settingField)
}

export function formatSettingInput(kind: SettingKind, value: unknown): string {
  if (kind === 'list') return Array.isArray(value) ? value.join('\n') : ''
  return String(value ?? '')
}

export type ParsedSetting = { ok: true; value: unknown } | { ok: false; error: string }

function candidateValue(kind: SettingKind, key: string, raw: string): unknown {
  if (kind === 'enum' || kind === 'string') return raw.trim()
  if (kind === 'boolean') {
    const text = raw.trim()
    return text === 'true' ? true : text === 'false' ? false : text
  }
  if (kind === 'list') {
    const separator = key === 'youtube_search_queries' ? /\n/ : /[\n,]/
    return raw
      .split(separator)
      .map((line) => line.trim())
      .filter(Boolean)
  }
  const text = raw.trim()
  return text === '' ? Number.NaN : Number(text)
}

export function parseSettingInput(
  field: Pick<SettingField, 'kind'> & { def: Pick<SettingDef<unknown>, 'key' | 'schema'> },
  raw: unknown,
): ParsedSetting {
  if (typeof raw !== 'string') return { ok: false, error: 'value is required' }
  const parsed = field.def.schema.safeParse(candidateValue(field.kind, field.def.key, raw))
  if (parsed.success) return { ok: true, value: parsed.data }
  const issue = parsed.error.issues[0]
  return { ok: false, error: issue ? issue.message : 'invalid value' }
}
