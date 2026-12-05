import asyncio
import socket
import sys

import pytest

from research import crawl
from research.crawl import MAX_PAGE_BYTES, Crawled, fetch_page


@pytest.fixture(autouse=True)
def public_dns(monkeypatch):
    monkeypatch.setattr(
        socket,
        'getaddrinfo',
        lambda host, *a, **k: [
            (
                socket.AF_INET,
                socket.SOCK_STREAM,
                6,
                '',
                ('127.0.0.1' if host == 'rebind.example.com' else '93.184.216.34', 0),
            )
        ],
    )


def stub(monkeypatch, **over):
    base = {
        'url': 'https://example.com/a',
        'title': 'A page',
        'markdown': '# Hello\n\nA body sentence is here.',
        'content_type': 'text/html; charset=utf-8',
        'status': 200,
    }
    calls = []

    async def fake(url):
        calls.append(url)
        return Crawled(**{**base, **over})

    monkeypatch.setattr(crawl, '_crawl', fake)
    return calls


async def test_returns_markdown_page(monkeypatch):
    calls = stub(monkeypatch)
    page = await fetch_page('https://example.com/a')
    assert page is not None
    assert (page.url, page.title, page.text, page.via) == (
        'https://example.com/a',
        'A page',
        '# Hello\n\nA body sentence is here.',
        'crawl4ai',
    )
    assert calls == ['https://example.com/a']


async def test_redirect_to_private_is_blocked(monkeypatch):
    stub(monkeypatch, url='http://169.254.169.254/latest')
    assert await fetch_page('https://example.com/a') is None


async def test_redirect_to_rebinding_host_is_blocked(monkeypatch):
    stub(monkeypatch, url='https://rebind.example.com/x')
    assert await fetch_page('https://example.com/a') is None


async def test_private_input_never_crawled(monkeypatch):
    calls = stub(monkeypatch)
    assert await fetch_page('http://127.0.0.1/admin') is None
    assert calls == []


async def test_pdf_content_type_skipped(monkeypatch):
    stub(monkeypatch, content_type='application/pdf')
    assert await fetch_page('https://example.com/a.pdf') is None


async def test_http_error_status_skipped(monkeypatch):
    stub(monkeypatch, status=404)
    assert await fetch_page('https://example.com/a') is None


async def test_empty_text_skipped(monkeypatch):
    stub(monkeypatch, markdown='   \n')
    assert await fetch_page('https://example.com/a') is None


async def test_non_utf8_and_oversize_truncated(monkeypatch):
    stub(monkeypatch, markdown=b'caf\xe9 \xff\xfe ' + b'a' * (MAX_PAGE_BYTES + 10))
    page = await fetch_page('https://example.com/a', max_chars=500)
    assert page is not None
    assert len(page.text) <= 500
    assert page.text.startswith('caf')


async def test_oversize_str_truncated(monkeypatch):
    stub(monkeypatch, markdown='b' * (MAX_PAGE_BYTES * 2))
    page = await fetch_page('https://example.com/a')
    assert page is not None
    assert len(page.text) <= 20000


async def test_failure_returns_none(monkeypatch):
    async def boom(url):
        raise RuntimeError('browser died')

    monkeypatch.setattr(crawl, '_crawl', boom)
    assert await fetch_page('https://example.com/a') is None


async def test_timeout_returns_none(monkeypatch):
    async def slow(url):
        await asyncio.sleep(5)

    monkeypatch.setattr(crawl, '_crawl', slow)
    assert await fetch_page('https://example.com/a', timeout_s=0.05) is None


async def test_missing_crawl4ai_returns_none(monkeypatch):
    monkeypatch.setitem(sys.modules, 'crawl4ai', None)
    assert await fetch_page('https://example.com/a') is None


async def test_concurrency_capped_at_two(monkeypatch):
    monkeypatch.setattr(crawl, '_slots', asyncio.Semaphore(crawl.MAX_CONCURRENT_CRAWLS))
    running = 0
    peak = 0

    async def fake(url):
        nonlocal running, peak
        running += 1
        peak = max(peak, running)
        await asyncio.sleep(0.02)
        running -= 1
        return Crawled(url=url, title='t', markdown='A real page sentence.', content_type='text/html', status=200)

    monkeypatch.setattr(crawl, '_crawl', fake)
    pages = await asyncio.gather(*(fetch_page(f'https://example.com/{i}') for i in range(6)))
    assert all(pages)
    assert peak == 2


@pytest.mark.parametrize('bad', ['http://[::1', 'http://[abc]/', 5, None, b'http://x.com'])
async def test_malformed_input_returns_none(monkeypatch, bad):
    calls = stub(monkeypatch)
    assert await fetch_page(bad) is None
    assert calls == []


class FakeRequest:
    def __init__(self, url):
        self._url = url

    @property
    def url(self):
        if isinstance(self._url, Exception):
            raise self._url
        return self._url


class FakeRoute:
    def __init__(self, url, fail_continue=False, fail_abort=False):
        self.request = FakeRequest(url)
        self.calls = []
        self.fail_continue = fail_continue
        self.fail_abort = fail_abort

    async def continue_(self):
        self.calls.append('continue')
        if self.fail_continue:
            raise RuntimeError('target closed')

    async def abort(self, error_code=None):
        self.calls.append('abort')
        if self.fail_abort:
            raise RuntimeError('target closed')


@pytest.mark.parametrize(
    'url',
    [
        'http://10.0.0.5/x',
        'http://169.254.169.254/latest/meta-data/',
        'http://127.0.0.1:8088/v1/jobs',
        'http://[::1]/',
        'http://searxng.internal/search?q=x',
        'http://localhost/',
        'https://rebind.example.com/img.png',
    ],
)
async def test_guard_aborts_private_targets(url):
    route = FakeRoute(url)
    await crawl.guard_request(route)
    assert route.calls == ['abort']


@pytest.mark.parametrize(
    'url', ['https://example.com/', 'https://cdn.example.com/a.js?v=1', 'http://example.com/x']
)
async def test_guard_continues_public_targets(url):
    route = FakeRoute(url)
    await crawl.guard_request(route)
    assert route.calls == ['continue']


@pytest.mark.parametrize(
    'url',
    [
        'file:///etc/passwd',
        'ftp://example.com/x',
        'chrome://settings',
        'ws://example.com/socket',
        'blob:https://example.com/uuid',
        'about:config',
        '',
    ],
)
async def test_guard_aborts_non_http_schemes(url):
    route = FakeRoute(url)
    await crawl.guard_request(route)
    assert route.calls == ['abort']


@pytest.mark.parametrize('url', ['data:image/png;base64,iVBORw0KGgo=', 'about:blank'])
async def test_guard_allows_inline_urls(url):
    route = FakeRoute(url)
    await crawl.guard_request(route)
    assert route.calls == ['continue']


async def test_guard_aborts_when_request_url_raises():
    route = FakeRoute(RuntimeError('boom'))
    await crawl.guard_request(route)
    assert route.calls == ['abort']


async def test_guard_aborts_when_check_raises(monkeypatch):
    def broken(url):
        raise RuntimeError('resolver crashed')

    monkeypatch.setattr(crawl, 'assert_public_url', broken)
    route = FakeRoute('https://example.com/')
    await crawl.guard_request(route)
    assert route.calls == ['abort']


async def test_guard_never_raises_when_continue_fails():
    route = FakeRoute('https://example.com/', fail_continue=True)
    await crawl.guard_request(route)
    assert route.calls == ['continue', 'abort']


async def test_guard_never_raises_when_abort_fails():
    route = FakeRoute('http://10.0.0.5/', fail_abort=True)
    await crawl.guard_request(route)
    assert route.calls == ['abort']


async def test_guard_logs_host_only(caplog):
    caplog.set_level('INFO', logger='research.crawl')
    await crawl.guard_request(FakeRoute('http://10.0.0.5:8080/admin?token=sekrit#frag'))
    assert caplog.records
    for record in caplog.records:
        line = f'{record.getMessage()} {vars(record)}'
        assert 'sekrit' not in line
        assert '/admin' not in line
    assert any(getattr(r, 'host', None) == '10.0.0.5' for r in caplog.records)


class FakeWebSocket:
    def __init__(self, url, fail_close=False):
        self._url = url
        self.calls = []
        self.fail_close = fail_close

    @property
    def url(self):
        if isinstance(self._url, Exception):
            raise self._url
        return self._url

    def connect_to_server(self):
        self.calls.append('connect')

    async def close(self, code=None, reason=None):
        self.calls.append('close')
        if self.fail_close:
            raise RuntimeError('target closed')


@pytest.mark.parametrize('url', ['wss://example.com/socket', 'ws://example.com:8080/'])
async def test_ws_guard_connects_public_targets(url):
    ws = FakeWebSocket(url)
    await crawl.guard_websocket(ws)
    assert ws.calls == ['connect']


@pytest.mark.parametrize(
    'url',
    [
        'ws://searxng.internal:8080/',
        'ws://10.0.0.5/',
        'wss://169.254.169.254/x',
        'ws://localhost:8088/',
        'wss://rebind.example.com/',
        'http://example.com/',
        '',
    ],
)
async def test_ws_guard_closes_private_or_odd_targets(url):
    ws = FakeWebSocket(url)
    await crawl.guard_websocket(ws)
    assert ws.calls == ['close']


async def test_ws_guard_never_raises():
    ws = FakeWebSocket(RuntimeError('boom'), fail_close=True)
    await crawl.guard_websocket(ws)
    assert ws.calls == ['close']


class FakeContext:
    def __init__(self):
        self.routes = []
        self.ws_routes = []

    async def route(self, pattern, handler):
        self.routes.append((pattern, handler))

    async def route_web_socket(self, pattern, handler):
        self.ws_routes.append((pattern, handler))


async def test_install_guard_routes_every_request_in_context():
    context = FakeContext()
    page = object()
    assert await crawl.install_guard(page, context=context, config=None) is page
    assert context.routes == [('**/*', crawl.guard_request)]
    [(match, handler)] = context.ws_routes
    assert handler is crawl.guard_websocket
    assert match('ws://anything.example/x') and match('wss://a.b')


async def test_crawl_installs_guard_before_fetching(monkeypatch):
    import types

    hooks = {}
    order = []
    configs = {}

    class Strategy:
        def set_hook(self, name, fn):
            order.append('hook')
            hooks[name] = fn

    class Crawler:
        def __init__(self, config=None):
            configs['browser'] = config
            self.crawler_strategy = Strategy()

        async def __aenter__(self):
            return self

        async def __aexit__(self, *exc):
            return False

        async def arun(self, url, config=None):
            configs['run'] = config
            order.append('arun')
            return types.SimpleNamespace(
                success=True,
                error_message=None,
                response_headers={'Content-Type': 'text/html'},
                redirected_url=None,
                url=url,
                metadata={'title': 'T'},
                markdown='# T',
                redirected_status_code=None,
                status_code=200,
            )

    fake = types.SimpleNamespace(
        AsyncWebCrawler=Crawler,
        BrowserConfig=lambda **k: k,
        CacheMode=types.SimpleNamespace(BYPASS='bypass'),
        CrawlerRunConfig=lambda **k: k,
    )
    monkeypatch.setitem(sys.modules, 'crawl4ai', fake)
    got = await crawl._crawl('https://example.com/')
    assert got.title == 'T'
    assert hooks == {'on_page_context_created': crawl.install_guard}
    assert order == ['hook', 'arun']
    # crawl4ai's own console logger prints full URLs with query strings
    assert configs['browser']['verbose'] is False
    assert configs['run']['verbose'] is False
