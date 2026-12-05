import os
from dataclasses import dataclass, field
from urllib.parse import urlsplit

DEFAULT_SEARXNG_URL = 'http://searxng:8080'
DEFAULT_MODEL = 'claude-haiku-5-5'

MAX_FINISHED_JOBS = 200
MAX_REQUEST_MENTIONS = 50
MAX_TEXT_CHARS = 200_000
MAX_EXTRA_TEXTS = 200
JOB_TIMEOUT_S = 600

MAX_BUDGET_USD = 1.0
MAX_SEARCHES_CEILING = 8
MAX_PAGES_CEILING = 20
MIN_TARGET_CHARS = 2_000
MAX_TARGET_CHARS = 300_000

DEFAULT_MAX_USD = 0.15
DEFAULT_MAX_SEARCHES = 4
DEFAULT_MAX_PAGES = 8
DEFAULT_TARGET_CHARS = 12_000
# dump mode: one page, thread or readme may be this long, up to target_chars in all
DUMP_PAGE_CHARS = 40_000

MAX_REQUEST_QUERIES = 8
MAX_QUERY_CHARS = 200

AUTHORITY_HOSTS: tuple[str, ...] = (
    'nist.gov',
    'nsa.gov',
    'cisa.gov',
    'wikipedia.org',
    'cloudflare.com',
    'ibm.com',
    'arxiv.org',
)
AUTHORITY_SUFFIXES: tuple[str, ...] = ('.gov', '.edu')


def is_authority(url: str) -> bool:
    try:
        host = (urlsplit(url).hostname or '').lower().rstrip('.')
    except ValueError:
        return False
    if not host:
        return False
    if host.endswith(AUTHORITY_SUFFIXES):
        return True
    return any(host == h or host.endswith('.' + h) for h in AUTHORITY_HOSTS)


def _positive_int(raw: str | None, default: int) -> int:
    return int(raw) if raw and raw.isdigit() and int(raw) > 0 else default


@dataclass(frozen=True)
class Settings:
    research_token: str = field(default='', repr=False)
    anthropic_api_key: str = field(default='', repr=False)
    github_token: str = field(default='', repr=False)
    searxng_url: str = DEFAULT_SEARXNG_URL
    model: str = DEFAULT_MODEL
    max_running: int = 1
    job_timeout_s: float = JOB_TIMEOUT_S

    @classmethod
    def from_env(cls, env: dict[str, str] | None = None) -> 'Settings':
        e = os.environ if env is None else env
        return cls(
            research_token=e.get('RESEARCH_TOKEN', ''),
            anthropic_api_key=e.get('ANTHROPIC_API_KEY', ''),
            github_token=e.get('GITHUB_TOKEN', ''),
            searxng_url=e.get('SEARXNG_URL') or DEFAULT_SEARXNG_URL,
            model=e.get('RESEARCH_MODEL') or DEFAULT_MODEL,
            max_running=_positive_int(e.get('MAX_RUNNING'), 1),
            job_timeout_s=_positive_int(e.get('JOB_TIMEOUT_S'), JOB_TIMEOUT_S),
        )

    @property
    def secrets(self) -> list[str]:
        return [s for s in (self.research_token, self.anthropic_api_key, self.github_token) if s]
