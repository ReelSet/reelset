import asyncio
import logging
from dataclasses import dataclass
from urllib.parse import urlsplit, urlunsplit

import httpx

from research.config import Settings
from research.safety import UnsafeUrl, assert_public_url

log = logging.getLogger('research.search')

SEARCH_TIMEOUT_S = 15.0
MAX_HIT_TITLE_CHARS = 300
MAX_HIT_SNIPPET_CHARS = 1000

# tests swap this for an httpx.MockTransport
_transport: httpx.AsyncBaseTransport | None = None


class SearchError(RuntimeError):
    """Search failed; the message is only the error class name and http status."""


@dataclass
class SearchHit:
    title: str
    url: str
    snippet: str


def _text(value: object, limit: int | None = None) -> str:
    return value.strip()[:limit].strip() if isinstance(value, str) else ''


def url_key(url: str) -> str:
    """Identity of a url for de-duplication: case-folded scheme and host, no fragment or
    trailing slash."""
    try:
        parts = urlsplit((url or '').strip())
    except ValueError:
        return (url or '').strip()
    path = parts.path.rstrip('/')
    return urlunsplit((parts.scheme.lower(), parts.netloc.lower(), path, parts.query, ''))


async def search(
    query: str,
    *,
    limit: int = 8,
    base_url: str | None = None,
    raise_on_error: bool = False,
) -> list[SearchHit]:
    if not (query or '').strip() or limit < 1:
        return []
    base = (base_url or Settings.from_env().searxng_url).rstrip('/')
    try:
        async with httpx.AsyncClient(timeout=SEARCH_TIMEOUT_S, transport=_transport) as client:
            res = await client.get(f'{base}/search', params={'q': query, 'format': 'json'})
        res.raise_for_status()
        raw = res.json().get('results', [])
        if not isinstance(raw, list):
            raise ValueError('results is not a list')
    except httpx.HTTPStatusError as e:
        log.warning('search failed: http %d', e.response.status_code)
        if raise_on_error:
            raise SearchError(f'{type(e).__name__} http {e.response.status_code}') from None
        return []
    except Exception as e:
        log.warning('search failed: %s', type(e).__name__)
        if raise_on_error:
            raise SearchError(type(e).__name__) from None
        return []

    hits: list[SearchHit] = []
    seen: set[str] = set()
    for item in raw:
        if len(hits) >= limit:
            break
        if not isinstance(item, dict):
            continue
        url = _text(item.get('url'))
        if not url or url_key(url) in seen:
            continue
        try:
            safe = await asyncio.to_thread(assert_public_url, url)
        except UnsafeUrl:
            continue
        except Exception as e:
            log.warning('search hit skipped: %s', type(e).__name__)
            continue
        if url_key(safe) in seen:
            continue
        seen.add(url_key(safe))
        hits.append(
            SearchHit(
                title=_text(item.get('title'), MAX_HIT_TITLE_CHARS),
                url=safe,
                snippet=_text(item.get('content'), MAX_HIT_SNIPPET_CHARS),
            )
        )
    log.info('search done: %d raw, %d kept', len(raw), len(hits))
    return hits
