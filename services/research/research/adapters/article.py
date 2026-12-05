import logging
from urllib.parse import urlsplit

from research.adapters.base import MAX_MATERIAL_CHARS, Material
from research.crawl import fetch_page
from research.models import MentionIn

log = logging.getLogger('research.article')


async def gather_article(m: MentionIn, *, max_chars: int = MAX_MATERIAL_CHARS) -> list[Material]:
    url = m.linked_url or (m.url if m.source == 'news' else None)
    if not url:
        return []
    host = urlsplit(url).hostname or ''
    try:
        page = await fetch_page(url, max_chars=max_chars)
    except Exception as err:
        log.warning(
            'article fetch failed',
            extra={'mention': m.id, 'host': host, 'error': type(err).__name__},
        )
        return []
    if page is None:
        log.info('article not fetched', extra={'mention': m.id, 'host': host})
        return []
    log.info('article gathered', extra={'mention': m.id, 'host': host, 'chars': len(page.text)})
    return [Material(page.url, page.title or m.title, page.text[:max_chars], 'article')]
