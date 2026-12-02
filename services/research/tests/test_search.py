import json
import socket

import httpx
import pytest

from research import search as search_mod
from research.search import (
    MAX_HIT_SNIPPET_CHARS,
    MAX_HIT_TITLE_CHARS,
    SearchError,
    SearchHit,
    search,
    url_key,
)


@pytest.fixture(autouse=True)
def public_dns(monkeypatch):
    monkeypatch.setattr(
        socket,
        'getaddrinfo',
        lambda host, *a, **k: [(socket.AF_INET, socket.SOCK_STREAM, 6, '', ('93.184.216.34', 0))],
    )


def use_transport(monkeypatch, handler):
    seen: list[httpx.Request] = []

    def wrapped(request: httpx.Request) -> httpx.Response:
        seen.append(request)
        return handler(request)

    monkeypatch.setattr(search_mod, '_transport', httpx.MockTransport(wrapped))
    return seen


def results(*urls: str) -> dict:
    return {
        'results': [
            {'title': f'T{i}', 'url': u, 'content': f'snippet {i}'} for i, u in enumerate(urls)
        ]
    }


async def test_parses_results_and_limits(monkeypatch):
    urls = [f'https://example.com/{i}' for i in range(5)]
    seen = use_transport(monkeypatch, lambda r: httpx.Response(200, json=results(*urls)))

    hits = await search('rust async', limit=3, base_url='http://searx.test:8080')

    assert hits == [SearchHit(title=f'T{i}', url=urls[i], snippet=f'snippet {i}') for i in range(3)]
    req = seen[0]
    assert req.url.host == 'searx.test'
    assert req.url.path == '/search'
    assert req.url.params['q'] == 'rust async'
    assert req.url.params['format'] == 'json'


async def test_uses_settings_url_by_default(monkeypatch):
    monkeypatch.setenv('SEARXNG_URL', 'http://from-env.test:9')
    seen = use_transport(monkeypatch, lambda r: httpx.Response(200, json=results()))
    await search('q')
    assert seen[0].url.host == 'from-env.test'


async def test_drops_private_urls(monkeypatch):
    use_transport(
        monkeypatch,
        lambda r: httpx.Response(
            200,
            json=results(
                'http://169.254.169.254/latest/meta-data',
                'http://localhost:8080/admin',
                'https://example.com/ok',
                'ftp://example.com/file',
            ),
        ),
    )
    hits = await search('q', base_url='http://s.test')
    assert [h.url for h in hits] == ['https://example.com/ok']


async def test_missing_fields_are_tolerated(monkeypatch):
    body = {
        'results': [
            {'url': 'https://example.com/a'},
            {'title': 'no url'},
            'garbage',
            {'title': None, 'url': 'https://example.com/b', 'content': None},
        ]
    }
    use_transport(monkeypatch, lambda r: httpx.Response(200, json=body))
    hits = await search('q', base_url='http://s.test')
    assert [(h.title, h.url, h.snippet) for h in hits] == [
        ('', 'https://example.com/a', ''),
        ('', 'https://example.com/b', ''),
    ]


async def test_http_error_returns_empty(monkeypatch):
    use_transport(monkeypatch, lambda r: httpx.Response(500, text='boom'))
    assert await search('q', base_url='http://s.test') == []


async def test_transport_error_returns_empty(monkeypatch):
    def boom(request):
        raise httpx.ConnectError('refused', request=request)

    use_transport(monkeypatch, boom)
    assert await search('q', base_url='http://s.test') == []


async def test_bad_json_returns_empty(monkeypatch):
    use_transport(monkeypatch, lambda r: httpx.Response(200, text='<html>not json</html>'))
    assert await search('q', base_url='http://s.test') == []


@pytest.mark.parametrize('payload', [[], 'x', {'results': 'nope'}, {'other': 1}])
async def test_unexpected_shape_returns_empty(monkeypatch, payload):
    use_transport(
        monkeypatch, lambda r: httpx.Response(200, content=json.dumps(payload).encode())
    )
    assert await search('q', base_url='http://s.test') == []


async def test_blank_query_or_bad_limit_returns_empty(monkeypatch):
    seen = use_transport(monkeypatch, lambda r: httpx.Response(200, json=results('https://a.com')))
    assert await search('   ', base_url='http://s.test') == []
    assert await search('q', limit=0, base_url='http://s.test') == []
    assert seen == []


async def test_dedupes_on_normalised_url_and_truncates(monkeypatch):
    body = {
        'results': [
            {'title': 'x' * 400, 'url': 'https://Example.com/a/', 'content': 'y' * 1500},
            {'title': 'dup', 'url': 'https://example.com/a#section', 'content': 'dup'},
            {'title': 'dup2', 'url': 'HTTPS://EXAMPLE.COM/a', 'content': 'dup'},
            {'title': 'b', 'url': 'https://example.com/b', 'content': 'b'},
            {'title': 'c', 'url': 'https://example.com/c', 'content': 'c'},
        ]
    }
    use_transport(monkeypatch, lambda r: httpx.Response(200, json=body))
    hits = await search('q', limit=2, base_url='http://s.test')
    assert [h.url for h in hits] == ['https://Example.com/a/', 'https://example.com/b']
    assert len(hits[0].title) == MAX_HIT_TITLE_CHARS == 300
    assert len(hits[0].snippet) == MAX_HIT_SNIPPET_CHARS == 1000
    assert url_key('https://Example.com/a/') == url_key('HTTPS://example.com/a#x')
    assert url_key('https://example.com/a?x=1') != url_key('https://example.com/a?x=2')
    assert url_key('https://example.com/') == url_key('https://example.com')


@pytest.mark.parametrize('status', [403, 500])
async def test_http_status_is_logged(monkeypatch, caplog, status):
    use_transport(monkeypatch, lambda r: httpx.Response(status, text='nope'))
    with caplog.at_level('WARNING', logger='research.search'):
        assert await search('q', base_url='http://s.test') == []
    assert f'http {status}' in caplog.text


async def test_done_log_has_counts_in_message(monkeypatch, caplog):
    use_transport(monkeypatch, lambda r: httpx.Response(200, json=results('https://a.com', 'x')))
    with caplog.at_level('INFO', logger='research.search'):
        await search('q', base_url='http://s.test')
    assert 'search done: 2 raw, 1 kept' in caplog.text


async def test_raise_on_error_reports_class_and_status_only(monkeypatch):
    use_transport(monkeypatch, lambda r: httpx.Response(500, text='boom secret-ish body'))
    with pytest.raises(SearchError) as err:
        await search('private query', base_url='http://s.test', raise_on_error=True)
    assert str(err.value) == 'HTTPStatusError http 500'

    def refused(request):
        raise httpx.ConnectError('refused http://s.test/search?q=private', request=request)

    use_transport(monkeypatch, refused)
    with pytest.raises(SearchError) as err:
        await search('private query', base_url='http://s.test', raise_on_error=True)
    assert str(err.value) == 'ConnectError'

    use_transport(monkeypatch, lambda r: httpx.Response(200, text='<html>'))
    with pytest.raises(SearchError) as err:
        await search('private query', base_url='http://s.test', raise_on_error=True)
    assert str(err.value) == 'JSONDecodeError'
    assert err.value.__cause__ is None and err.value.__suppress_context__


async def test_raise_on_error_still_returns_hits(monkeypatch):
    use_transport(monkeypatch, lambda r: httpx.Response(200, json=results('https://a.com/x')))
    hits = await search('q', base_url='http://s.test', raise_on_error=True)
    assert [h.url for h in hits] == ['https://a.com/x']
