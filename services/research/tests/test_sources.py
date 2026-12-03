import pytest

from research.models import DossierRequest
from research.sources import is_denied, item_tokens, on_topic


@pytest.mark.parametrize('url', [
    'https://linkedin.com/posts/x',
    'https://www.linkedin.com/posts/brettaylor_github-truss-activity-1',
    'https://uk.linkedin.com/in/someone',
    'https://x.com/someone/status/1',
    'https://mobile.x.com/a',
    'https://twitter.com/a/status/2',
    'https://m.facebook.com/page',
    'https://www.instagram.com/p/abc/',
    'https://www.tiktok.com/@a/video/1',
    'https://pinterest.com/pin/1',
    'https://www.pinterest.co.uk/pin/1',
    'https://de.pinterest.de/pin/1',
    'https://www.quora.com/What-is-Truss',
    'https://es.quora.com/a',
    'HTTPS://WWW.LINKEDIN.COM./a',
])
def test_denied_hosts(url):
    assert is_denied(url)


@pytest.mark.parametrize('url', [
    'https://box.com/a',
    'https://notx.com/a',
    'https://linkedin.com.evil.net/a',
    'https://pinterestingblog.com/a',
    'https://pinterest.example.com/a',
    'https://github.com/finiteloop/truss',
    'https://news.ycombinator.com/item?id=1',
    'not a url',
    '',
])
def test_allowed_hosts(url):
    assert not is_denied(url)


def req(title: str, kind: str = 'discussion', url: str = 'https://news.ycombinator.com/item?id=1'):
    return DossierRequest(item_id='i', title=title, kind=kind, canonical_url=url)


def test_item_tokens_repo_name_without_owner_and_title_words():
    tokens = item_tokens(req('finiteloop/truss', 'repo', 'https://github.com/finiteloop/truss'))
    assert 'truss' in tokens
    assert 'finiteloop' in tokens
    assert 'finiteloop/truss' not in tokens


def test_item_tokens_drop_short_generic_and_numeric_words():
    title = 'Show HN: Truss, a programming language for agent-written software in 2026'
    tokens = item_tokens(req(title))
    assert tokens == {'truss'}


def test_item_tokens_empty_when_nothing_distinctive():
    assert item_tokens(req('Show HN: Bun')) == set()


def test_on_topic_matches_title_snippet_or_url_case_insensitively():
    tokens = {'truss'}
    assert on_topic(tokens, 'Truss review', '', 'https://a.example/')
    assert on_topic(tokens, '', 'we tried TRUSS last week', 'https://a.example/')
    assert on_topic(tokens, '', '', 'https://github.com/finiteloop/truss')
    assert on_topic(tokens, "Truss's design", '', '')
    assert not on_topic(tokens, 'Design by Contract in Ada', 'pre and post conditions',
                        'https://jordansrowles.medium.com/design-by-contract-in-ada')
    assert not on_topic(tokens, 'Distrust everything', '', '')


def test_on_topic_fails_open_without_tokens():
    assert on_topic(set(), 'anything', '', '')


def test_item_tokens_include_mention_titles():
    r = DossierRequest(
        item_id='i',
        title='Moratorium',
        kind='article',
        canonical_url='https://www-cs-faculty.stanford.edu/~knuth/moratorium.html',
        mentions=[{'id': 'm', 'source': 'hn', 'url': 'https://news.ycombinator.com/item?id=1',
                   'title': 'Knuth: Moratorium on Error Reports'}],
    )
    assert item_tokens(r) == {'moratorium', 'knuth', 'error', 'reports'}
    assert on_topic(item_tokens(r), 'Donald Knuth pauses book error reports', '', '')
