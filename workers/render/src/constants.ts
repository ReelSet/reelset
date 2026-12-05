export const TEMPLATE_VERSION = '9'
export const DEFAULT_VOICE = 'en-US-AriaNeural'

export const MAX_RETRIES = 3
export const RETRY_BASE_DELAY_SECONDS = 30
export const UNREACHABLE_MAX_RETRIES = 8
export const UNREACHABLE_MAX_DELAY_SECONDS = 300

export const CONTAINER_TITLE_MAX_CHARS = 200
export const MAX_VIDEO_BYTES = 64 * 1024 * 1024
export const MAX_POSTER_BYTES = 8 * 1024 * 1024
export const MEDIA_CACHE_CONTROL = 'public, max-age=604800'
export const CONTAINER_BASE_URL = 'http://container'
export const BOX_BUSY_STATUS = 429
export const CLOUDFLARE_ORIGIN_TIMEOUT_STATUS = 524
export const BUSY_RETRY_DELAY_SECONDS = 45
export const PRIORITY_BUSY_RETRY_DELAY_SECONDS = 10
export const PRIORITY_YIELD_DELAY_SECONDS = 20
// A priority item that never reaches a render must not starve the normal queue forever.
export const PRIORITY_YIELD_MAX_AGE_MS = 90 * 60_000
// A free 1/8-OCPU box can take an hour or more per reel; keep re-checking for about 4 hours.
export const BUSY_MAX_DEFERRALS = 320
export const RENDER_TIMEOUT_MS = 14 * 60_000
// Covers reading the whole body: a 64 MB reel over a tunnel can take minutes.
export const DOWNLOAD_TIMEOUT_MS = 5 * 60_000
export const TRANSCRIPT_TIMEOUT_MS = 45_000
export const YOUTUBE_SEARCH_TIMEOUT_MS = 120_000
export const PAPER_PARSE_TIMEOUT_MS = 110_000
// A Micro under render load answers /health in 2-3 s locally and slower through the tunnel.
export const BOX_HEALTH_TIMEOUT_MS = 20_000
export const BOX_SAMPLE_RETENTION_DAYS = 30
export const DEFAULT_MEDIA_BASE_URL = 'https://media.reelset.app'

export const STUCK_RENDER_MINUTES = 60
// A craft render takes about 8 minutes on the studio box; past this the attempt is lost and the next one starts.
export const STUDIO_TIME_LIMIT_MINUTES = 40
export const STUDIO_TIME_LIMIT_MS = STUDIO_TIME_LIMIT_MINUTES * 60_000
export const STUDIO_CHECK_IN_DELAY_SECONDS = 45
export const STUDIO_CALL_TIMEOUT_MS = 30_000
export const ORPHAN_MIN_AGE_MS = 24 * 60 * 60_000
export const ORPHAN_SCAN_PAGE_SIZE = 1000
export const RETENTION_BATCH_SIZE = 100
export const ORPHAN_CURSOR_SETTING_KEY = 'render_orphan_scan_cursor'

export const FAILURE_RATE_THRESHOLD = 0.2
export const FAILURE_RATE_MIN_RENDERS = 5
export const FAILURE_RATE_WINDOW_MS = 60 * 60_000
export const DEAD_LETTER_ALERT_MIN = 3
export const DEAD_LETTER_WINDOW_MS = 60 * 60_000

// The render boxes are Oracle Always Free VMs: render seconds are still recorded, but cost nothing and
// must not count toward the pipeline spend cap.
export const CONTAINER_USD_PER_SECOND = 0
export const EDGE_TTS_USD_PER_CHAR = 0

export const UPGRADE_IN_FLIGHT_TARGET = 6
export const UPGRADE_BATCH_SIZE = UPGRADE_IN_FLIGHT_TARGET
export const UPGRADE_PENDING_TTL_MS = 15 * 60_000
export const UPGRADE_SENT_SETTING_KEY = 'render_upgrade_sent'
export const UPGRADE_CANDIDATE_LIMIT = 500
export const UPGRADE_MAX_ATTEMPTS = 8
export const UPGRADE_FRESHNESS_HALF_LIFE_DAYS = 2

export const STUDIO_BOX_NAME = 'reelset-studio'
export const STUDIO_FAILURE_WINDOW_MS = 60 * 60_000
export const STUDIO_FAILURE_RATE_THRESHOLD = 0.2
// Craft is capped at a few reels a day, so the failure rate needs a lower floor than classic's 5.
export const STUDIO_FAILURE_MIN_ATTEMPTS = 2
export const STUDIO_ATTEMPT_WINDOW_MS = 24 * 60 * 60_000
export const STUDIO_ATTEMPT_FAILURE_RATE_THRESHOLD = 0.3
export const STUDIO_ATTEMPT_MIN_ATTEMPTS = 3
// Craft never ends as classic: an item gets this many craft attempts in total, then it is failed.
export const STUDIO_MAX_ATTEMPTS = 3
export const STUDIO_ATTEMPT_RETRY_DELAY_SECONDS = 120
// A busy or unreachable studio box is waited for without a cap on the count; the pause grows to this.
export const STUDIO_WAIT_MAX_DELAY_SECONDS = 10 * 60
export const STUDIO_WAIT_BACKOFF_EVERY = 20
// A job that cannot start for want of a profile, a prompt or a studio URL re-checks at this pace.
export const STUDIO_CONFIG_RETRY_DELAY_SECONDS = 10 * 60
export const STUDIO_UNREACHABLE_ALERT_MS = 2 * 60 * 60_000
// Cloudflare Queues cannot delay a message longer than 12 hours.
export const QUEUE_MAX_DELAY_SECONDS = 12 * 60 * 60
// The daily cap counts from 00:00 UTC; a job waiting for it wakes a few minutes later.
export const STUDIO_CAP_RESET_GRACE_MS = 5 * 60_000
// Normal jobs wake after the requested reels, which are the ones a person is waiting for.
export const STUDIO_CAP_NORMAL_EXTRA_MS = 10 * 60_000
export const CRAFT_ATTEMPT_ROW_LIMIT = 2000
