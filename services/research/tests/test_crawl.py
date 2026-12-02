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
        'markdown': '# Hello\n\nbody',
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
        '# Hello\n\nbody',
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
        return Crawled(url=url, title='t', markdown='x', content_type='text/html', status=200)

    monkeypatch.setattr(crawl, '_crawl', fake)
    pages = await asyncio.gather(*(fetch_page(f'https://example.com/{i}') for i in range(6)))
    assert all(pages)
    assert peak == 2


@pytest.mark.parametrize('bad', ['http://[::1', 'http://[abc]/', 5, None, b'http://x.com'])
async def test_malformed_input_returns_none(monkeypatch, bad):
    calls = stub(monkeypatch)
    assert await fetch_page(bad) is None
    assert calls == []
