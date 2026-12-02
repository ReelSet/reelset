import asyncio
import logging
from dataclasses import dataclass

import httpx

from research.config import Settings
from research.safety import UnsafeUrl, assert_public_url

log = logging.getLogger('research.search')

SEARCH_TIMEOUT_S = 15.0

# tests swap this for an httpx.MockTransport
_transport: httpx.AsyncBaseTransport | None = None


@dataclass
class SearchHit:
    title: str
    url: str
    snippet: str


def _text(value: object) -> str:
    return value.strip() if isinstance(value, str) else ''


async def search(query: str, *, limit: int = 8, base_url: str | None = None) -> list[SearchHit]:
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
    except Exception as e:
        log.warning('search failed: %s', type(e).__name__)
        return []

    hits: list[SearchHit] = []
    for item in raw:
        if len(hits) >= limit:
            break
        if not isinstance(item, dict):
            continue
        url = _text(item.get('url'))
        if not url:
            continue
        try:
            safe = await asyncio.to_thread(assert_public_url, url)
        except UnsafeUrl:
            continue
        except Exception as e:
            log.warning('search hit skipped: %s', type(e).__name__)
            continue
        hits.append(
            SearchHit(title=_text(item.get('title')), url=safe, snippet=_text(item.get('content')))
        )
    log.info('search done', extra={'raw': len(raw), 'kept': len(hits)})
    return hits
