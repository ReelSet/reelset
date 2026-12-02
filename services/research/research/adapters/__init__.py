import asyncio
import logging
import os
from urllib.parse import urlsplit

from research.adapters.article import gather_article
from research.adapters.base import Material
from research.adapters.discussion import gather_discussion
from research.adapters.github import gather_github
from research.config import Settings
from research.models import MentionIn

log = logging.getLogger('research.adapters')

__all__ = [
    'Material',
    'article_url',
    'gather',
    'gather_article',
    'gather_discussion',
    'gather_github',
    'without_article',
]

_SKIP_HOSTS = ('github.com', 'reddit.com', 'news.ycombinator.com')


def _host(url: str) -> str:
    return (urlsplit(url).hostname or '').lower()


def _linked_article(m: MentionIn) -> bool:
    linked = m.linked_url
    if not linked or linked.rstrip('/') == m.url.rstrip('/'):
        return False
    host = _host(linked)
    return bool(host) and not any(host == h or host.endswith(f'.{h}') for h in _SKIP_HOSTS)


def article_url(m: MentionIn) -> str | None:
    """The page `gather(m)` would crawl, if any."""
    if m.source == 'github':
        return None
    if m.source in ('hn', 'reddit'):
        return m.linked_url if _linked_article(m) else None
    return m.linked_url or m.url


def without_article(m: MentionIn) -> MentionIn | None:
    """`m` with its article crawl removed, or None when the crawl is all `gather(m)` does."""
    if m.source in ('hn', 'reddit'):
        return m.model_copy(update={'linked_url': None})
    return None


def _keep(results: list, mention_id: str) -> list[Material]:
    out: list[Material] = []
    for res in results:
        if isinstance(res, asyncio.CancelledError):
            raise res
        if isinstance(res, BaseException):
            log.warning(
                'adapter failed', extra={'mention': mention_id, 'error': type(res).__name__}
            )
            continue
        out.extend(res)
    return out


async def gather(m: MentionIn, settings: Settings) -> list[Material]:
    if m.source == 'github':
        token = settings.github_token or os.environ.get('GITHUB_TOKEN') or None
        return await gather_github(m, token=token)
    if m.source in ('hn', 'reddit'):
        jobs = [gather_discussion(m)]
        if _linked_article(m):
            jobs.append(gather_article(m))
        return _keep(await asyncio.gather(*jobs, return_exceptions=True), m.id)
    if m.source != 'news' and not m.linked_url:
        m = m.model_copy(update={'linked_url': m.url})
    return _keep(await asyncio.gather(gather_article(m), return_exceptions=True), m.id)
