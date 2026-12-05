import json
import logging
from pathlib import Path

import httpx
import pytest

import research.adapters as adapters
from research.adapters.article import gather_article
from research.adapters.base import Material
from research.adapters.github import gather_github
from research.config import Settings
from research.crawl import Page
from research.models import MentionIn

FIXTURES = Path(__file__).parent / 'fixtures'
API = 'https://api.github.com'
REPO_URL = 'https://github.com/sindresorhus/is-plain-obj'
README = '# is-plain-obj\n\nCheck if a value is a plain object.\n\n<!-- hidden -->\n'
CHANGELOG = '## 4.1.0\n\n- Improve performance\n'
DOCS = [{'name': 'intro.md', 'type': 'file'}, {'name': 'api.md', 'type': 'file'}]


def fixture(name: str) -> dict:
    return json.loads((FIXTURES / name).read_text())


def mention(source='github', url=REPO_URL, linked=None, id_='m1') -> MentionIn:
    return MentionIn(id=id_, source=source, url=url, linked_url=linked, title='A title')


class Github:
    """Routes a fake GitHub API; any path can be overridden with a status code."""

    def __init__(self, **status):
        self.status = status
        self.seen: list[httpx.Request] = []
        self.repo = fixture('gh_repo.json')
        self.issues = fixture('gh_issues.json')
        self.contents = [*self.repo['contents'], self._entry('CHANGELOG.md'), self._entry('docs')]

    @staticmethod
    def _entry(name):
        kind = 'dir' if name == 'docs' else 'file'
        return {
            'name': name,
            'path': name,
            'type': kind,
            'html_url': f'{REPO_URL}/{"tree" if kind == "dir" else "blob"}/main/{name}',
        }

    def __call__(self, request: httpx.Request) -> httpx.Response:
        self.seen.append(request)
        path = request.url.path.removeprefix('/repos/sindresorhus/is-plain-obj')
        key = path.split('/')[1] if path.count('/') else path
        if key in self.status:
            return httpx.Response(self.status[key], json={'message': 'nope'})
        raw = 'raw' in request.headers.get('accept', '')
        if path == '/readme':
            return httpx.Response(200, text=README)
        if path == '/releases/latest':
            return httpx.Response(200, json=self.repo['release'])
        if path == '/issues':
            return httpx.Response(200, json=self.issues['issues'])
        if path.startswith('/issues/') and path.endswith('/comments'):
            number = path.split('/')[2]
            return httpx.Response(200, json=self.issues['comments'].get(number, []))
        if path == '/contents':
            return httpx.Response(200, json=self.contents)
        if path == '/contents/CHANGELOG.md':
            return httpx.Response(200, text=CHANGELOG) if raw else httpx.Response(406)
        if path == '/contents/docs':
            return httpx.Response(200, json=DOCS)
        return httpx.Response(404, json={'message': 'Not Found'})

    def client(self) -> httpx.AsyncClient:
        return httpx.AsyncClient(transport=httpx.MockTransport(self))

    def paths(self) -> list[str]:
        return [r.url.path for r in self.seen]


async def run_github(gh: Github, token=None, **kw) -> list[Material]:
    return await gather_github(mention(), token=token, client=gh.client(), **kw)


def by_kind(materials: list[Material]) -> dict[str, list[Material]]:
    out: dict[str, list[Material]] = {}
    for m in materials:
        out.setdefault(m.kind, []).append(m)
    return out


async def test_github_collects_readme_issues_release():
    gh = Github()
    out = await run_github(gh, token='ghp_secret')
    kinds = by_kind(out)

    readme = next(m for m in kinds['readme'] if m.sourceUrl.endswith('#readme'))
    assert readme.sourceUrl == f'{REPO_URL}#readme'
    assert 'Check if a value is a plain object.' in readme.text
    assert 'hidden' not in readme.text

    release = kinds['release'][0]
    assert release.sourceUrl == f'{REPO_URL}/releases/tag/v4.1.0'
    assert 'Improve performance' in release.text and 'v4.1.0' in release.text

    issues = kinds['issue']
    assert [m.sourceUrl for m in issues] == [
        f'{REPO_URL}/pull/8',
        f'{REPO_URL}/pull/16',
        f'{REPO_URL}/issues/12',
    ]
    top = issues[0]
    assert top.sourceUrl == f'{REPO_URL}/pull/8'
    assert '[closed' in top.text and 'pull request' in top.text
    pr16 = next(m for m in issues if m.sourceUrl.endswith('/pull/16'))
    assert 'Comment 1' in pr16.text
    assert pr16.text.count('Comment ') <= 5

    assert len(by_kind(out)['readme']) == 3
    assert all(len(m.text) <= 8000 for m in out)
    assert all(m.text.strip() for m in out)


async def test_github_requests_shape_and_auth():
    gh = Github()
    await run_github(gh, token='ghp_secret')
    assert gh.seen
    for r in gh.seen:
        assert r.url.host == 'api.github.com'
        assert r.headers['authorization'] == 'Bearer ghp_secret'
        assert r.headers['x-github-api-version'] == '2022-11-28'
        assert r.headers['user-agent'] == 'reelset-ingest/0.1 (+https://reelset.dev)'
    issues_req = next(r for r in gh.seen if r.url.path.endswith('/issues'))
    assert issues_req.url.params['sort'] == 'comments'
    assert issues_req.url.params['direction'] == 'desc'
    assert issues_req.url.params['state'] == 'all'
    assert issues_req.url.params['per_page'] == '6'

    anon = Github()
    await run_github(anon, token=None)
    assert all('authorization' not in r.headers for r in anon.seen)


async def test_github_rate_limit_returns_partial():
    gh = Github(issues=403)
    out = await run_github(gh)
    kinds = by_kind(out)
    assert 'issue' not in kinds
    assert any(m.sourceUrl.endswith('#readme') for m in kinds['readme'])
    assert kinds['release']


async def test_github_all_endpoints_failing_returns_empty():
    gh = Github(readme=404, releases=404, issues=403, contents=403)
    assert await run_github(gh) == []


async def test_github_network_error_is_soft():
    def boom(request):
        raise httpx.ConnectError('down')

    client = httpx.AsyncClient(transport=httpx.MockTransport(boom))
    assert await gather_github(mention(), token=None, client=client) == []


async def test_github_issue_comment_failure_skips_only_that_issue():
    gh = Github()
    original = gh.__call__

    def handler(request):
        if request.url.path.endswith('/issues/16/comments'):
            return httpx.Response(500)
        return original(request)

    client = httpx.AsyncClient(transport=httpx.MockTransport(handler))
    out = await gather_github(mention(), token=None, client=client)
    issues = by_kind(out)['issue']
    assert not any(m.sourceUrl.endswith('/pull/16') for m in issues)
    assert by_kind(out)['readme']


async def test_github_respects_max_issues_and_skips_uncommented():
    gh = Github()
    gh.issues['issues'].append(
        {'number': 99, 'title': 'quiet', 'state': 'open', 'html_url': f'{REPO_URL}/issues/99',
         'comments': 0, 'body': 'no replies'}
    )
    out = await run_github(gh, max_issues=1)
    issues = by_kind(out)['issue']
    assert len(issues) == 1
    assert issues[0].sourceUrl == f'{REPO_URL}/pull/8'
    gh2 = Github()
    gh2.issues['issues'].append(
        {'number': 99, 'title': 'quiet', 'state': 'open', 'html_url': f'{REPO_URL}/issues/99',
         'comments': 0, 'body': 'no replies'}
    )
    out2 = await run_github(gh2, max_issues=10)
    assert not any('99' in m.sourceUrl for m in by_kind(out2)['issue'])


async def test_github_caps_text_lengths():
    gh = Github()
    big = 'x' * 20000
    gh.issues['issues'][0]['body'] = big
    gh.issues['comments']['16'] = [{'html_url': 'u', 'body': big}] * 9
    original = gh.__call__

    def handler(request):
        if request.url.path.endswith('/readme'):
            return httpx.Response(200, text=big)
        if request.url.path.endswith('/contents/CHANGELOG.md'):
            return httpx.Response(200, text=big)
        return original(request)

    client = httpx.AsyncClient(transport=httpx.MockTransport(handler))
    out = await gather_github(mention(), token=None, client=client)
    assert out and all(len(m.text) <= 8000 for m in out)
    readme = next(m for m in out if m.sourceUrl.endswith('#readme'))
    assert len(readme.text) == 8000
    pr16 = next(m for m in out if m.sourceUrl.endswith('/pull/16'))
    assert pr16.text.count('Comment ') == 5
    head, *comments = pr16.text.split('\n\nComment ')
    assert 'x' * 1500 in head and 'x' * 1501 not in head
    assert all('x' * 800 in c and 'x' * 801 not in c for c in comments)


async def test_github_oversized_response_dropped():
    gh = Github()
    original = gh.__call__

    def handler(request):
        if request.url.path.endswith('/readme'):
            return httpx.Response(200, content=b'a' * 5_000_001)
        return original(request)

    client = httpx.AsyncClient(transport=httpx.MockTransport(handler))
    out = await gather_github(mention(), token=None, client=client)
    assert not any(m.sourceUrl.endswith('#readme') for m in out)
    assert by_kind(out)['release']


async def test_github_derives_repo_from_url_variants():
    for url in (
        'https://github.com/sindresorhus/is-plain-obj/issues/16',
        'https://www.github.com/sindresorhus/is-plain-obj.git',
        'https://github.com/sindresorhus/is-plain-obj/tree/main/docs',
    ):
        gh = Github()
        out = await gather_github(mention(url=url), token=None, client=gh.client())
        assert out, url
        assert '/repos/sindresorhus/is-plain-obj/readme' in gh.paths()

    gh = Github()
    m = mention(url='https://news.ycombinator.com/item?id=1', linked=REPO_URL)
    assert await gather_github(m, token=None, client=gh.client())


@pytest.mark.parametrize(
    'url', ['https://example.com/a/b', 'https://github.com/', 'https://github.com/only-owner',
            'https://github.com/a/b%2Fc', 'https://github.com/./b', 'https://github.com/a/..',
            'https://github.com/../..', 'https://github.com/a/.', 'https://github.com/orgs/acme',
            'https://github.com/users/alice', 'https://github.com/topics/rust',
            'https://github.com/sponsors/alice', 'https://github.com/marketplace/actions',
            'https://github.com/apps/dependabot', 'https://github.com/features/actions',
            'https://github.com/collections/devops', 'https://github.com/search/advanced',
            'https://github.com/settings/profile', 'https://github.com/login/oauth',
            'https://github.com/about/careers', 'https://github.com/pricing/plans',
            'https://github.com/explore/repos', 'https://github.com/notifications/beta',
            'https://github.com/issues/assigned', 'https://github.com/pulls/review',
            'https://github.com/new/import', 'https://github.com/Orgs/acme']
)
async def test_github_non_repo_url_returns_empty(url):
    gh = Github()
    assert await gather_github(mention(url=url), token=None, client=gh.client()) == []
    assert gh.seen == []


async def test_github_never_logs_token(caplog):
    caplog.set_level(logging.DEBUG)
    gh = Github(issues=403, readme=500)
    await run_github(gh, token='ghp_topsecret')
    assert 'ghp_topsecret' not in caplog.text
    assert all('ghp_topsecret' not in m.text for m in await run_github(Github(), token='ghp_topsecret'))


async def test_github_text_is_stripped_of_control_chars():
    gh = Github()
    original = gh.__call__

    def handler(request):
        if request.url.path.endswith('/readme'):
            return httpx.Response(200, text='hello\x00 wor​ld\nline two')
        return original(request)

    client = httpx.AsyncClient(transport=httpx.MockTransport(handler))
    out = await gather_github(mention(), token=None, client=client)
    readme = next(m for m in out if m.sourceUrl.endswith('#readme'))
    assert readme.text == 'hello world\nline two'


@pytest.fixture
def pages(monkeypatch):
    calls: list[str] = []
    result: dict[str, Page | None] = {}

    async def fake(url, **kw):
        calls.append(url)
        return result.get(url)

    monkeypatch.setattr('research.adapters.article.fetch_page', fake)
    return calls, result


async def test_article_uses_fetch_page(pages):
    calls, result = pages
    result['https://blog.example.com/post'] = Page(
        url='https://blog.example.com/post/final', title='Post', text='y' * 9000, via='crawl4ai'
    )
    m = mention('hn', 'https://news.ycombinator.com/item?id=1', 'https://blog.example.com/post')
    out = await gather_article(m)

    assert calls == ['https://blog.example.com/post']
    assert len(out) == 1
    assert out[0].kind == 'article'
    assert out[0].sourceUrl == 'https://blog.example.com/post/final'
    assert out[0].sourceTitle == 'Post'
    assert len(out[0].text) == 8000


async def test_article_title_falls_back_to_mention_title(pages):
    calls, result = pages
    result['https://e.com/a'] = Page(url='https://e.com/a', title='', text='body', via='crawl4ai')
    out = await gather_article(mention('news', 'https://e.com/a'))
    assert out[0].sourceTitle == 'A title'


async def test_article_none_and_missing_url(pages):
    calls, result = pages
    assert await gather_article(mention('news', 'https://e.com/missing')) == []
    assert calls == ['https://e.com/missing']

    calls.clear()
    assert await gather_article(mention('hn', 'https://news.ycombinator.com/item?id=1')) == []
    assert calls == []


async def test_article_fetch_failure_is_soft(monkeypatch):
    async def boom(url, **kw):
        raise RuntimeError('crawler exploded')

    monkeypatch.setattr('research.adapters.article.fetch_page', boom)
    assert await gather_article(mention('news', 'https://e.com/a')) == []


async def test_article_news_uses_mention_url(pages):
    calls, result = pages
    result['https://news.example.com/story'] = Page(
        url='https://news.example.com/story', title='Story', text='text', via='crawl4ai'
    )
    out = await gather_article(mention('news', 'https://news.example.com/story'))
    assert calls == ['https://news.example.com/story']
    assert out[0].kind == 'article'


@pytest.fixture
def stubs(monkeypatch):
    calls: dict[str, list] = {'github': [], 'github_mentions': [], 'discussion': [], 'article': []}

    async def github(m, *, token, **kw):
        calls['github'].append((m.id, token))
        calls['github_mentions'].append(m)
        return [Material('g', 'g', 'g', 'readme')]

    async def discussion(m, **kw):
        calls['discussion'].append(m.id)
        return [Material('d', 'd', 'd', 'comments')]

    async def article(m, **kw):
        calls['article'].append(m.linked_url)
        return [Material('a', 'a', 'a', 'article')]

    monkeypatch.setattr(adapters, 'gather_github', github)
    monkeypatch.setattr(adapters, 'gather_discussion', discussion)
    monkeypatch.setattr(adapters, 'gather_article', article)
    return calls


SETTINGS = Settings(github_token='ghp_x')


async def test_dispatch_by_source(stubs):
    out = await adapters.gather(mention('github'), SETTINGS)
    assert [m.kind for m in out] == ['readme']
    assert stubs['github'] == [('m1', 'ghp_x')]

    out = await adapters.gather(mention('news', 'https://e.com/a'), SETTINGS)
    assert [m.kind for m in out] == ['article']
    assert stubs['article'] == [None]

    out = await adapters.gather(mention('youtube', 'https://youtu.be/abc'), SETTINGS)
    assert [m.kind for m in out] == ['article']
    assert stubs['article'][-1] == 'https://youtu.be/abc'

    out = await adapters.gather(mention('papers', 'https://arxiv.org/abs/1', 'https://x.org/p'), SETTINGS)
    assert stubs['article'][-1] == 'https://x.org/p'
    assert stubs['discussion'] == []


async def test_dispatch_github_without_token_passes_none(stubs):
    await adapters.gather(mention('github'), Settings())
    assert stubs['github'] == [('m1', None)]


async def test_hn_adds_linked_article_once(stubs):
    m = mention('hn', 'https://news.ycombinator.com/item?id=1', 'https://blog.example.com/post')
    out = await adapters.gather(m, SETTINGS)
    assert [x.kind for x in out] == ['comments', 'article']
    assert stubs['article'] == ['https://blog.example.com/post']
    assert stubs['discussion'] == ['m1']

    stubs['article'].clear()
    m = mention('reddit', 'https://www.reddit.com/r/x/comments/abc/t/', 'https://blog.example.com/post')
    out = await adapters.gather(m, SETTINGS)
    assert [x.kind for x in out] == ['comments', 'article']
    assert stubs['article'] == ['https://blog.example.com/post']


@pytest.mark.parametrize(
    'linked',
    [
        None,
        'https://news.ycombinator.com/item?id=1',
        'https://news.ycombinator.com/item?id=2',
        'https://github.com/orgs/a',
        'https://www.reddit.com/r/x/comments/abc/t/',
    ],
)
async def test_no_links_returns_only_comments(stubs, linked):
    m = mention('hn', 'https://news.ycombinator.com/item?id=1', linked)
    out = await adapters.gather(m, SETTINGS)
    assert [x.kind for x in out] == ['comments']
    assert stubs['article'] == []


async def test_reddit_self_link_not_refetched(stubs):
    url = 'https://www.reddit.com/r/x/comments/abc/t/'
    out = await adapters.gather(mention('reddit', url, url), SETTINGS)
    assert [x.kind for x in out] == ['comments']
    assert stubs['article'] == []


async def test_failures_are_dropped(monkeypatch, stubs):
    async def boom(m, **kw):
        raise RuntimeError('x')

    monkeypatch.setattr(adapters, 'gather_article', boom)
    m = mention('hn', 'https://news.ycombinator.com/item?id=1', 'https://blog.example.com/post')
    out = await adapters.gather(m, SETTINGS)
    assert [x.kind for x in out] == ['comments']

    async def boom_d(m, **kw):
        raise RuntimeError('x')

    monkeypatch.setattr(adapters, 'gather_discussion', boom_d)
    assert await adapters.gather(m, SETTINGS) == []


async def test_cancellation_propagates(monkeypatch, stubs):
    import asyncio

    async def cancelled(m, **kw):
        raise asyncio.CancelledError

    monkeypatch.setattr(adapters, 'gather_article', cancelled)
    m = mention('hn', 'https://news.ycombinator.com/item?id=1', 'https://blog.example.com/post')
    with pytest.raises(asyncio.CancelledError):
        await adapters.gather(m, SETTINGS)


def test_settings_github_token_not_in_repr_and_in_secrets():
    s = Settings.from_env({'GITHUB_TOKEN': 'ghp_abc'})
    assert s.github_token == 'ghp_abc'
    assert 'ghp_abc' not in repr(s)
    assert 'ghp_abc' in s.secrets
    assert Settings.from_env({}).github_token == ''


HN_ITEM = 'https://news.ycombinator.com/item?id=1'


@pytest.mark.parametrize(
    'source, url, linked',
    [
        ('hn', HN_ITEM, REPO_URL),
        ('hn', HN_ITEM, REPO_URL + '/tree/main/src'),
        ('reddit', 'https://www.reddit.com/r/x/comments/abc/t/', REPO_URL + '.git'),
        ('news', REPO_URL + '/', None),
        ('youtube', 'https://youtu.be/abc', 'https://www.github.com/sindresorhus/is-plain-obj#readme'),
        ('papers', 'https://arxiv.org/abs/1', REPO_URL),
    ],
)
async def test_linked_repo_goes_to_github_adapter_not_crawler(stubs, source, url, linked):
    m = mention(source, url, linked)
    out = await adapters.gather(m, SETTINGS)
    assert stubs['article'] == []
    assert stubs['github'] == [('m1', 'ghp_x')]
    [as_repo] = stubs['github_mentions']
    assert (as_repo.source, as_repo.url, as_repo.linked_url) == ('github', REPO_URL, None)
    assert as_repo.id == 'm1'
    kinds = [x.kind for x in out]
    assert 'readme' in kinds
    assert ('comments' in kinds) == (source in ('hn', 'reddit'))
    assert adapters.article_url(m) == REPO_URL


@pytest.mark.parametrize('linked', ['https://github.com/orgs/acme', 'https://github.com/a/..'])
async def test_non_repo_github_link_keeps_the_article_path(stubs, linked):
    out = await adapters.gather(mention('news', linked), SETTINGS)
    assert [x.kind for x in out] == ['article']
    assert stubs['article'] == [None]
    assert stubs['github'] == []

    out = await adapters.gather(mention('hn', HN_ITEM, linked), SETTINGS)
    assert [x.kind for x in out] == ['comments']
    assert stubs['github'] == []
    assert adapters.article_url(mention('hn', HN_ITEM, linked)) is None


async def test_hn_repo_link_uses_github_api_and_never_crawls(monkeypatch):
    gh = Github()

    async def via_mock(m, *, token, **kw):
        return await gather_github(m, token=token, client=gh.client())

    async def discussion(m, **kw):
        return [Material(m.url, 't', 'thread text', 'comments')]

    crawled = []

    async def fetch_page(url, **kw):
        crawled.append(url)
        return None

    monkeypatch.setattr(adapters, 'gather_github', via_mock)
    monkeypatch.setattr(adapters, 'gather_discussion', discussion)
    monkeypatch.setattr('research.adapters.article.fetch_page', fetch_page)
    monkeypatch.setattr('research.crawl.fetch_page', fetch_page)

    out = await adapters.gather(mention('hn', HN_ITEM, REPO_URL), SETTINGS)

    assert crawled == []
    assert '/repos/sindresorhus/is-plain-obj/readme' in gh.paths()
    assert any(p.startswith('/repos/sindresorhus/is-plain-obj/issues') for p in gh.paths())
    kinds = [x.kind for x in out]
    assert kinds[0] == 'comments' and 'readme' in kinds and 'issue' in kinds


def test_without_article_for_repo_link_keeps_the_discussion():
    m = mention('hn', HN_ITEM, REPO_URL)
    rest = adapters.without_article(m)
    assert rest is not None and rest.linked_url is None and rest.url == HN_ITEM
    assert adapters.without_article(mention('news', REPO_URL)) is None
