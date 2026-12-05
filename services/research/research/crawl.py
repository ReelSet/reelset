import asyncio
import contextlib
import logging
from dataclasses import dataclass
from urllib.parse import urlsplit, urlunsplit

from research.clean import clean_markdown
from research.safety import UnsafeUrl, assert_public_url

log = logging.getLogger('research.crawl')

MAX_PAGE_BYTES = 2_000_000
MAX_CONCURRENT_CRAWLS = 2
TEXT_TYPES = ('text/', 'application/xhtml', 'application/xml')
WS_SCHEMES = {'ws': 'http', 'wss': 'https'}

_slots = asyncio.Semaphore(MAX_CONCURRENT_CRAWLS)


@dataclass
class Page:
    url: str
    title: str
    text: str
    via: str


@dataclass
class Crawled:
    url: str
    title: str
    markdown: str | bytes
    content_type: str
    status: int | None


def _host(url: str) -> str:
    try:
        return urlsplit(url).hostname or ''
    except ValueError:
        return ''


async def guard_request(route) -> None:
    host = ''
    try:
        url = route.request.url
        host = _host(url)
        if not (url.startswith('data:') or url == 'about:blank'):
            await asyncio.to_thread(assert_public_url, url)
        await route.continue_()
        return
    except UnsafeUrl as e:
        log.warning('browser request blocked: %s', e, extra={'host': host})
    except Exception as e:
        log.warning('browser request guard error: %s', type(e).__name__, extra={'host': host})
    with contextlib.suppress(Exception):
        await route.abort('blockedbyclient')


def _ws_as_http(url: str) -> str:
    parts = urlsplit(url)
    if parts.scheme.lower() not in WS_SCHEMES:
        raise UnsafeUrl('scheme not allowed')
    return urlunsplit(parts._replace(scheme=WS_SCHEMES[parts.scheme.lower()]))


async def guard_websocket(ws) -> None:
    host = ''
    try:
        url = ws.url
        host = _host(url)
        await asyncio.to_thread(assert_public_url, _ws_as_http(url))
        ws.connect_to_server()
        return
    except UnsafeUrl as e:
        log.warning('browser websocket blocked: %s', e, extra={'host': host})
    except Exception as e:
        log.warning('browser websocket guard error: %s', type(e).__name__, extra={'host': host})
    with contextlib.suppress(Exception):
        await ws.close()


def _any_url(url: str) -> bool:
    return True


async def install_guard(page, context=None, **_):
    # Guards navigations, subresources, fetch/XHR, iframes, popups and page-level websockets.
    # Not seen: redirect hops, worker websockets, WebRTC, DNS rebinding; only a filtering proxy
    # or an egress rule closes those (see README, Security).
    target = context if context is not None else page
    await target.route('**/*', guard_request)
    await target.route_web_socket(_any_url, guard_websocket)
    return page


async def _crawl(url: str) -> Crawled:
    from crawl4ai import AsyncWebCrawler, BrowserConfig, CacheMode, CrawlerRunConfig

    # verbose off: crawl4ai's console logger prints full URLs, query strings included
    crawler = AsyncWebCrawler(config=BrowserConfig(headless=True, verbose=False))
    crawler.crawler_strategy.set_hook('on_page_context_created', install_guard)
    run = CrawlerRunConfig(cache_mode=CacheMode.BYPASS, page_timeout=30_000, verbose=False)
    async with crawler:
        res = await crawler.arun(url=url, config=run)
    if not res.success:
        raise RuntimeError(res.error_message or 'crawl failed')
    headers = {k.lower(): v for k, v in (res.response_headers or {}).items()}
    return Crawled(
        url=res.redirected_url or res.url,
        title=(res.metadata or {}).get('title') or '',
        markdown=str(res.markdown or ''),
        content_type=headers.get('content-type', ''),
        status=res.redirected_status_code or res.status_code,
    )


def _is_text(content_type: str) -> bool:
    ct = content_type.split(';', 1)[0].strip().lower()
    return not ct or ct.startswith(TEXT_TYPES)


def _to_text(markdown: str | bytes, max_chars: int) -> str:
    if isinstance(markdown, bytes):
        markdown = markdown[:MAX_PAGE_BYTES].decode('utf-8', errors='replace')
    return clean_markdown(markdown)[: min(max_chars, MAX_PAGE_BYTES)].strip()


async def fetch_page(url: str, *, max_chars: int = 20000, timeout_s: float = 20) -> Page | None:
    host = ''
    try:
        host = urlsplit(url or '').hostname or ''
        safe = await asyncio.to_thread(assert_public_url, url)
        async with _slots:
            got = await asyncio.wait_for(_crawl(safe), timeout_s)
        final = await asyncio.to_thread(assert_public_url, got.url)
        if got.status is not None and got.status >= 400:
            log.info('crawl skipped: http status', extra={'host': host, 'status': got.status})
            return None
        if not _is_text(got.content_type):
            log.info('crawl skipped: content type', extra={'host': host})
            return None
        text = _to_text(got.markdown, max_chars)
        if not text:
            log.info('crawl skipped: empty page', extra={'host': host})
            return None
        return Page(url=final, title=(got.title or '').strip(), text=text, via='crawl4ai')
    except UnsafeUrl as e:
        log.warning('crawl blocked: %s', e, extra={'host': host})
    except Exception as e:
        log.warning('crawl failed: %s', type(e).__name__, extra={'host': host})
    return None
