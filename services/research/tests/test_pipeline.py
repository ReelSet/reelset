import asyncio
import html
import json
import re
import socket

import httpx
import pytest

from research.adapters.base import Material
from research.config import Settings
from research.crawl import Page
from research.jobs import JobContext, JobRunner
from research.models import Budget, Dossier, DossierRequest, Job, MentionIn
from research.pipeline import Deps, run_pipeline
from research.search import SearchError, SearchHit

SETTINGS = Settings(
    anthropic_api_key='sk-test-key', model='claude-haiku-5-5', searxng_url='http://searx.test'
)
HN = 'https://news.ycombinator.com/item?id=1'
BLOG = 'https://blog.example.com/post'
THREAD = (
    'alice: The benchmarks in the launch post look cherry-picked to me.\n'
    f'bob: The write-up at {BLOG} explains the allocator in detail.\n'
    'carol: Our builds went from 9 minutes down to 2 minutes after switching.'
)
_BLOCK = re.compile(
    r'<untrusted_source url="([^"]*)" title="([^"]*)"(?: kind="([^"]*)")?>\n'
    r'(.*?)\n</untrusted_source>',
    re.S,
)


@pytest.fixture(autouse=True)
def public_dns(monkeypatch):
    monkeypatch.setattr(
        socket,
        'getaddrinfo',
        lambda host, *a, **k: [(socket.AF_INET, socket.SOCK_STREAM, 6, '', ('93.184.216.34', 0))],
    )


class FakeLlm:
    """Plans with a fixed reply; extracts one grounded finding per source block it is shown."""

    def __init__(self, plan: dict | None = None, cost: float = 0.001):
        self.plan = plan or {'questions': ['what is it'], 'queries': ['q1'], 'deepReadUrls': []}
        self.cost = cost
        self.calls: list[dict] = []
        self.blocks: list[tuple[str, str, str]] = []

    async def __call__(self, system, user, *, model, max_tokens, ctx, api_key=None, max_usd=None):
        self.calls.append({'system': system, 'model': model, 'api_key': api_key})
        ctx.add_cost(self.cost)
        if 'You plan research' in system:
            return json.dumps(self.plan)
        findings = []
        for url, title, kind, text in _BLOCK.findall(user):
            if kind == 'item-description':
                continue
            url, title = html.unescape(url), html.unescape(title)
            self.blocks.append((url, kind, text))
            line = text.strip().splitlines()[0][:80]
            findings.append({
                'label': 'fact',
                'text': line,
                'sourceUrl': url,
                'sourceTitle': title,
                'excerpt': line,
            })
        return json.dumps({'findings': findings})


def page_text(url: str) -> str:
    return f'This page at {url} describes the project in some useful detail.\nMore text here.'


class Fakes:
    def __init__(self, *, materials=None, hits=None, llm=None, broken_pages=(), hang=()):
        self.materials = materials if materials is not None else {}
        self.hits = hits if hits is not None else {}
        self.llm = llm or FakeLlm()
        self.broken_pages = set(broken_pages)
        self.hang = set(hang)
        self.gathered: list[str] = []
        self.searched: list[tuple[str, dict]] = []
        self.fetched: list[str] = []
        self.fetch_kwargs: list[dict] = []
        self.page_chars = 0

    async def gather(
        self, m: MentionIn, settings: Settings, page_chars: int = 8000
    ) -> list[Material]:
        assert settings is SETTINGS
        self.page_chars = page_chars
        self.gathered.append(m.id)
        got = self.materials.get(m.id, [])
        if isinstance(got, BaseException):
            raise got
        return got

    async def search(self, query: str, **kw) -> list[SearchHit]:
        self.searched.append((query, kw))
        got = self.hits.get(query, [])
        if isinstance(got, BaseException):
            # mirrors the real search(): swallow unless the caller asks for the failure
            if kw.get('raise_on_error'):
                raise SearchError(type(got).__name__)
            return []
        return got

    async def fetch_page(self, url: str, **kw) -> Page | None:
        self.fetched.append(url)
        self.fetch_kwargs.append(kw)
        if url in self.hang:
            await asyncio.Event().wait()
        if url in self.broken_pages:
            return None
        return Page(url=url, title=f'Title of {url}', text=page_text(url), via='crawl4ai')

    def deps(self, **over) -> Deps:
        base = dict(
            settings=SETTINGS,
            gather=self.gather,
            search=self.search,
            fetch_page=self.fetch_page,
            complete=self.llm,
        )
        return Deps(**{**base, **over})


def hit(url: str) -> SearchHit:
    return SearchHit(title=f'hit {url}', url=url, snippet='snippet')


def make_req(mentions=None, mode='hybrid', **budget) -> DossierRequest:
    if mentions is None:
        mentions = [MentionIn(id='m1', source='hn', url=HN, title='Show HN: Bun')]
    return DossierRequest(
        item_id='item-1',
        title='Show HN: Bun',
        kind='discussion',
        canonical_url=HN,
        mentions=mentions,
        mode=mode,
        budget=Budget(**budget),
    )


def thread_material() -> Material:
    return Material(HN, 'Show HN: Bun', THREAD, 'comments')


def make_ctx() -> tuple[JobContext, Job]:
    job = Job(job_id='job-1')
    return JobContext(job), job


async def test_pipeline_happy_path():
    llm = FakeLlm(
        plan={'questions': ['q?'], 'queries': ['q1', 'q2'], 'deepReadUrls': [BLOG]},
    )
    hits = {
        'q1': [hit(f'https://s.example/{n}') for n in 'abcd'],
        'q2': [hit('https://s.example/a/'), hit(HN), hit('https://s.example/e')],
    }
    fakes = Fakes(materials={'m1': [thread_material()]}, hits=hits, llm=llm)
    ctx, job = make_ctx()

    dossier = await run_pipeline(make_req(max_searches=2), ctx, fakes.deps())

    assert fakes.gathered == ['m1']
    assert dossier.plan.queries == ['q1', 'q2'] and dossier.plan.deep_read_urls == [BLOG]
    assert [q for q, _ in fakes.searched] == ['q1', 'q2']
    assert all(kw['base_url'] == 'http://searx.test' for _, kw in fakes.searched)
    assert [s.query for s in dossier.searches] == ['q1', 'q2']
    assert [h.url for h in dossier.searches[0].hits] == [f'https://s.example/{n}' for n in 'abcd']
    assert [h.url for h in dossier.searches[1].hits] == ['https://s.example/e']

    assert fakes.fetched[0] == BLOG
    assert sorted(fakes.fetched[1:]) == sorted(f'https://s.example/{n}' for n in 'abce')
    assert [(p.url, p.via) for p in dossier.pages][0] == (BLOG, 'deep-read')
    assert {p.via for p in dossier.pages[1:]} == {'search'}
    assert all(p.chars == len(page_text(p.url)) for p in dossier.pages)
    assert dossier.pages[0].title == f'Title of {BLOG}'

    kinds = {url: kind for url, kind, _ in llm.blocks}
    assert kinds[BLOG] == 'article'
    assert kinds['https://s.example/a'] == 'search-page'
    assert kinds[HN] == 'comments'
    assert all(c['api_key'] == 'sk-test-key' for c in llm.calls)
    assert all(c['model'] == 'claude-haiku-5-5' for c in llm.calls)

    assert len(dossier.findings) == 6
    assert dossier.chunks and len(dossier.chunks) == 6
    assert sum(len(c.text) for c in dossier.chunks) <= 12_000
    assert {c.source_url for c in dossier.chunks} == {HN, BLOG} | {
        f'https://s.example/{n}' for n in 'abce'
    }
    assert job.warnings == []
    assert job.cost_usd > 0


def use_searx(monkeypatch, failing: set[str]) -> list[str]:
    from research import search as search_mod

    seen: list[str] = []

    def handler(request: httpx.Request) -> httpx.Response:
        query = request.url.params['q']
        seen.append(query)
        if query in failing or '*' in failing:
            return httpx.Response(500, text='searx down')
        urls = [f'https://s.example/{query}-{i}' for i in range(2)]
        return httpx.Response(
            200, json={'results': [{'title': u, 'url': u, 'content': 'c'} for u in urls]}
        )

    monkeypatch.setattr(search_mod, '_transport', httpx.MockTransport(handler))
    return seen


async def test_pipeline_search_down_still_done_with_warning(monkeypatch):
    from research.search import search

    searched = use_searx(monkeypatch, {'*'})
    llm = FakeLlm(plan={'questions': [], 'queries': ['q1', 'q2'], 'deepReadUrls': []})
    fakes = Fakes(materials={'m1': [thread_material()]}, llm=llm)
    runner = JobRunner(lambda req, ctx: run_pipeline(req, ctx, fakes.deps(search=search)))
    job_id = runner.submit(make_req(max_searches=2))
    for _ in range(200):
        if runner.get(job_id).status == 'done':
            break
        await asyncio.sleep(0.01)
    job = runner.get(job_id)

    assert searched == ['q1', 'q2']
    assert job.status == 'done'
    assert [w for w in job.warnings if w.startswith('search failed')] == [
        'search failed (HTTPStatusError http 500)'
    ]
    assert 'search returned no hits' in job.warnings
    assert not any('searx' in w or 'q1' in w for w in job.warnings)
    assert [(s.query, s.hits) for s in job.dossier.searches] == [('q1', []), ('q2', [])]
    assert job.dossier.pages == [] and fakes.fetched == []
    assert [c.source_url for c in job.dossier.chunks] == [HN]

    empty = Fakes(materials={'m1': [thread_material()]}, hits={}, llm=FakeLlm())
    ctx, quiet = make_ctx()
    dossier = await run_pipeline(make_req(), ctx, empty.deps())
    assert 'search returned no hits' in quiet.warnings
    assert not any(w.startswith('search failed') for w in quiet.warnings)
    assert dossier.chunks


async def test_pipeline_search_partial_outage(monkeypatch):
    from research.search import search

    searched = use_searx(monkeypatch, {'q2'})
    llm = FakeLlm(plan={'questions': [], 'queries': ['q1', 'q2', 'q3'], 'deepReadUrls': []})
    fakes = Fakes(materials={'m1': [thread_material()]}, llm=llm)
    ctx, job = make_ctx()

    dossier = await run_pipeline(make_req(), ctx, fakes.deps(search=search))

    assert searched == ['q1', 'q2', 'q3']
    assert [w for w in job.warnings if w.startswith('search')] == [
        'search failed (HTTPStatusError http 500)'
    ]
    assert [len(s.hits) for s in dossier.searches] == [2, 0, 2]
    expected = {f'https://s.example/{q}-{i}' for q in ('q1', 'q3') for i in range(2)}
    assert set(fakes.fetched) == expected
    assert {p.url for p in dossier.pages} == expected
    assert {c.source_url for c in dossier.chunks} == expected | {HN}


async def test_pipeline_page_timeout_partial():
    urls = [f'https://s.example/{n}' for n in 'abc']
    fakes = Fakes(
        materials={'m1': [thread_material()]},
        hits={'q1': [hit(u) for u in urls]},
        hang={urls[1]},
        broken_pages={urls[2]},
    )
    ctx, job = make_ctx()

    dossier = await run_pipeline(make_req(), ctx, fakes.deps(page_timeout_s=0.05))

    assert sorted(fakes.fetched) == urls
    assert [p.url for p in dossier.pages] == [urls[0]]
    assert 'page fetch failed (TimeoutError)' in job.warnings
    assert '2 pages could not be read' in job.warnings
    assert {c.source_url for c in dossier.chunks} == {HN, urls[0]}


async def test_pipeline_empty_item_returns_empty_dossier():
    class NoModel:
        async def __call__(self, *a, **k):
            raise AssertionError('model must not be called')

    fakes = Fakes(materials={}, hits={'Show HN: Bun': [hit('https://s.example/a')]})
    ctx, job = make_ctx()

    dossier = await run_pipeline(make_req(), ctx, fakes.deps(complete=NoModel()))

    assert dossier == Dossier()
    assert fakes.gathered == ['m1']
    assert fakes.searched == [] and fakes.fetched == []
    assert job.cost_usd == 0
    assert job.warnings == ['no source material gathered, empty dossier']
    Dossier.model_validate(dossier.model_dump(by_alias=True))


async def test_pipeline_respects_max_pages():
    deep = [f'https://deep.example/{i}' for i in range(3)]
    material = Material(HN, 'Show HN: Bun', THREAD + '\n' + ' '.join(deep), 'comments')
    llm = FakeLlm(plan={'questions': [], 'queries': ['q1', 'q2'], 'deepReadUrls': deep})
    fakes = Fakes(
        materials={'m1': [material]},
        hits={
            'q1': [hit(f'https://s.example/1{n}') for n in 'abc'],
            'q2': [hit(f'https://s.example/2{n}') for n in 'abc'],
        },
        llm=llm,
    )
    ctx, job = make_ctx()

    dossier = await run_pipeline(make_req(max_pages=4), ctx, fakes.deps())

    assert len(fakes.fetched) == 4 and len(dossier.pages) == 4
    assert fakes.fetched[:3] == deep
    assert fakes.fetched[3] == 'https://s.example/1a'
    assert 'page budget reached, 5 pages skipped' in job.warnings

    none = Fakes(materials={'m1': [thread_material()]}, hits={'q1': [hit('https://s.example/a')]})
    ctx, _ = make_ctx()
    dossier = await run_pipeline(make_req(max_pages=0), ctx, none.deps())
    assert none.fetched == [] and dossier.pages == []


async def test_pipeline_deep_reads_must_be_in_input_and_public():
    private = 'http://10.0.0.5/admin'
    invented = 'https://not-in-input.example/x'
    material = Material(HN, 'Show HN: Bun', f'{THREAD}\nalso see {private}', 'comments')
    llm = FakeLlm(plan={'questions': [], 'queries': [], 'deepReadUrls': [private, invented, BLOG]})
    fakes = Fakes(materials={'m1': [material]}, llm=llm)
    ctx, job = make_ctx()

    dossier = await run_pipeline(make_req(max_searches=0), ctx, fakes.deps())

    assert fakes.fetched == [BLOG]
    assert [p.url for p in dossier.pages] == [BLOG]
    assert 'skipped 2 deep-read urls (not in sources or not public)' in job.warnings


async def test_pipeline_deep_read_may_come_from_mention_fields():
    linked = 'https://linked.example/article'
    mention = MentionIn(
        id='m1', source='hn', url=HN, linked_url=linked, title='Show HN: Bun',
        body='Self post body that mentions https://body.example/doc for details.',
    )
    llm = FakeLlm(
        plan={'questions': [], 'queries': [], 'deepReadUrls': [linked, 'https://body.example/doc']}
    )
    fakes = Fakes(materials={'m1': []}, llm=llm)
    ctx, _ = make_ctx()

    dossier = await run_pipeline(make_req([mention], max_searches=0), ctx, fakes.deps())

    assert fakes.fetched == [linked, 'https://body.example/doc']
    assert HN in {url for url, _, _ in llm.blocks}
    assert dossier.chunks


async def test_pipeline_gather_failure_is_a_warning():
    mentions = [
        MentionIn(id='m1', source='hn', url=HN, title='Show HN: Bun'),
        MentionIn(
            id='m2', source='reddit', url='https://www.reddit.com/r/x/comments/abc/', title='r'
        ),
    ]
    fakes = Fakes(materials={'m1': [thread_material()], 'm2': RuntimeError('boom sk-test-key')})
    ctx, job = make_ctx()

    dossier = await run_pipeline(make_req(mentions), ctx, fakes.deps())

    assert sorted(fakes.gathered) == ['m1', 'm2']
    assert 'gather failed for a reddit mention (RuntimeError)' in job.warnings
    assert not any('boom' in w for w in job.warnings)
    assert dossier.chunks


async def test_pipeline_budget_stops_model_spend():
    llm = FakeLlm(cost=1.0)
    fakes = Fakes(materials={'m1': [thread_material()]}, llm=llm)
    ctx, job = make_ctx()

    dossier = await run_pipeline(make_req(max_usd=0.15), ctx, fakes.deps())

    assert len(llm.calls) == 1
    assert job.warnings.count('research budget reached') == 1
    assert dossier.chunks == []


async def test_pipeline_step_crash_is_soft(monkeypatch):
    from research import pipeline

    def boom(*a, **k):
        raise ValueError('rank broke')

    monkeypatch.setattr(pipeline, 'rank_findings', boom)
    fakes = Fakes(materials={'m1': [thread_material()]})
    ctx, job = make_ctx()

    dossier = await run_pipeline(make_req(), ctx, fakes.deps())

    assert dossier.findings and dossier.chunks == []
    assert 'rank failed (ValueError)' in job.warnings


async def test_pipeline_lets_cancellation_through():
    fakes = Fakes(materials={'m1': [thread_material()]}, hits={'q1': [hit('https://s.example/a')]})
    fakes.hang = {'https://s.example/a'}
    ctx, _ = make_ctx()
    task = asyncio.create_task(run_pipeline(make_req(), ctx, fakes.deps(page_timeout_s=30)))
    for _ in range(100):
        if fakes.fetched:
            break
        await asyncio.sleep(0.01)
    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await task


async def test_pipeline_end_to_end_with_real_wiring(monkeypatch):
    from research import crawl, llm, main
    from research import search as search_mod
    from research.app import create_app

    from .conftest import AUTH, make_settings, request_body

    fake = FakeLlm(plan={'questions': ['q?'], 'queries': ['bun review'], 'deepReadUrls': [BLOG]})
    searched: list[str] = []
    crawled: list[str] = []

    def searx(request: httpx.Request) -> httpx.Response:
        searched.append(str(request.url))
        urls = ['https://s.example/a', 'https://s.example/b']
        return httpx.Response(
            200, json={'results': [{'title': u, 'url': u, 'content': 'c'} for u in urls]}
        )

    async def anthropic(request: httpx.Request) -> httpx.Response:
        assert request.headers['x-api-key'] == 'sk-test-key'
        body = json.loads(request.content)
        reply = await fake(
            body['system'],
            body['messages'][0]['content'],
            model=body['model'],
            max_tokens=body['max_tokens'],
            ctx=JobContext(Job(job_id='x')),
        )
        return httpx.Response(200, json={
            'content': [{'type': 'text', 'text': reply}],
            'usage': {'input_tokens': 2000, 'output_tokens': 300},
            'stop_reason': 'end_turn',
        })

    async def fake_crawl(url: str) -> crawl.Crawled:
        crawled.append(url)
        return crawl.Crawled(url, f'Title {url}', page_text(url), 'text/html', 200)

    async def fake_gather(m, settings, **kw):
        return [thread_material()]

    monkeypatch.setattr(search_mod, '_transport', httpx.MockTransport(searx))
    monkeypatch.setattr(llm, '_transport', httpx.MockTransport(anthropic))
    monkeypatch.setattr(crawl, '_crawl', fake_crawl)
    monkeypatch.setattr(main, 'gather', fake_gather)

    settings = make_settings(searxng_url='http://searx.test')
    app = create_app(main.build_run(settings), settings)
    body = request_body(kind='discussion', canonicalUrl=HN, mode='hybrid', budget={'maxSearches': 1}, mentions=[
        {'id': 'm1', 'source': 'hn', 'url': HN, 'title': 'Show HN: Bun'},
    ])
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url='http://test'
    ) as client:
        job_id = (await client.post('/v1/dossier', json=body, headers=AUTH)).json()['jobId']
        for _ in range(300):
            job = (await client.get(f'/v1/jobs/{job_id}', headers=AUTH)).json()
            if job['status'] != 'running':
                break
            await asyncio.sleep(0.01)

    assert job['status'] == 'done', job
    assert job['warnings'] == []
    assert job['costUsd'] > 0
    assert len(searched) == 1 and searched[0].startswith('http://searx.test/search')
    assert sorted(crawled) == sorted([BLOG, 'https://s.example/a', 'https://s.example/b'])
    dossier = job['dossier']
    assert dossier['plan']['queries'] == ['bun review']
    assert [p['via'] for p in dossier['pages']] == ['deep-read', 'search', 'search']
    assert {c['sourceUrl'] for c in dossier['chunks']} == {
        HN, BLOG, 'https://s.example/a', 'https://s.example/b'
    }
    assert set(dossier['chunks'][0]) == {'label', 'text', 'sourceUrl', 'sourceTitle', 'excerpt'}
    by_text = {f['text']: f['excerpt'] for f in dossier['findings']}
    assert all(c['excerpt'] == by_text[c['text']] for c in dossier['chunks'])


async def test_pipeline_shared_linked_url_is_gathered_once(monkeypatch):
    from research import adapters
    from research.adapters import article as article_mod

    async def fake_discussion(m, **kw):
        text = f'Discussion at {m.url}: people argue about the allocator design.'
        return [Material(m.url, m.title, text, 'comments')]

    reddit = 'https://www.reddit.com/r/x/comments/abc/'
    llm = FakeLlm(plan={'questions': [], 'queries': [], 'deepReadUrls': [BLOG]})
    fakes = Fakes(llm=llm)
    monkeypatch.setattr(adapters, 'gather_discussion', fake_discussion)
    monkeypatch.setattr(article_mod, 'fetch_page', fakes.fetch_page)
    mentions = [
        MentionIn(id='m1', source='hn', url=HN, linked_url=BLOG, title='Show HN: Bun'),
        MentionIn(id='m2', source='reddit', url=reddit, linked_url=BLOG + '/', title='Bun'),
        MentionIn(id='m3', source='news', url=BLOG, title='Bun blog'),
    ]
    ctx, _ = make_ctx()

    dossier = await run_pipeline(
        make_req(mentions, max_searches=0), ctx, fakes.deps(gather=adapters.gather)
    )

    assert fakes.fetched == [BLOG]
    urls = [url for url, _, _ in llm.blocks]
    assert urls.count(BLOG) == 1
    assert sorted(urls) == sorted([HN, reddit, BLOG])
    assert dossier.pages == []
    assert {c.source_url for c in dossier.chunks} == {HN, reddit, BLOG}


async def test_pipeline_dedupes_identical_material():
    mentions = [
        MentionIn(id='m1', source='hn', url=HN, title='Show HN: Bun'),
        MentionIn(id='m2', source='hn', url=HN + '#top', title='Show HN: Bun again'),
    ]
    twin = Material(HN, 'Show HN: Bun', '  ' + THREAD.replace(' ', '   ') + '\n', 'comments')
    llm = FakeLlm(plan={'questions': [], 'queries': [], 'deepReadUrls': []})
    fakes = Fakes(materials={'m1': [thread_material()], 'm2': [twin]}, llm=llm)
    ctx, _ = make_ctx()

    await run_pipeline(make_req(mentions, max_searches=0), ctx, fakes.deps())

    assert [url for url, _, _ in llm.blocks] == [HN]


async def test_pipeline_drops_mention_text_already_gathered():
    fresh = 'A brand new comment that is not in the thread at all.'
    mention = MentionIn(
        id='m1',
        source='hn',
        url=HN,
        title='Show HN: Bun',
        body='The benchmarks in the launch   post look CHERRY-PICKED',
        extra_texts=[fresh, THREAD],
    )
    llm = FakeLlm(plan={'questions': [], 'queries': [], 'deepReadUrls': []})
    fakes = Fakes(materials={'m1': [thread_material()]}, llm=llm)
    ctx, _ = make_ctx()

    await run_pipeline(make_req([mention], max_searches=0), ctx, fakes.deps())

    assert [(url, text) for url, _, text in llm.blocks] == [(HN, THREAD), (HN, fresh)]

    covered = mention.model_copy(update={'extra_texts': [THREAD]})
    llm2 = FakeLlm(plan={'questions': [], 'queries': [], 'deepReadUrls': []})
    fakes2 = Fakes(materials={'m1': [thread_material()]}, llm=llm2)
    ctx, _ = make_ctx()
    await run_pipeline(make_req([covered], max_searches=0), ctx, fakes2.deps())
    assert [url for url, _, _ in llm2.blocks] == [HN]


async def test_pipeline_repo_linked_by_two_mentions_is_gathered_once(monkeypatch):
    from research import adapters
    from research.adapters import article as article_mod

    repo = 'https://github.com/finiteloop/truss'
    gathered = []
    discussed = []

    async def fake_github(m, *, token, **kw):
        gathered.append((m.source, m.url))
        text = 'Truss is a programming language whose contracts are checked at build time.'
        return [Material(f'{m.url}#readme', 'finiteloop/truss README', text, 'readme')]

    async def fake_discussion(m, **kw):
        discussed.append(m.id)
        text = f'Discussion at {m.url}: people argue about the contract syntax.'
        return [Material(m.url, m.title, text, 'comments')]

    reddit = 'https://www.reddit.com/r/x/comments/abc/'
    llm = FakeLlm(plan={'questions': [], 'queries': [], 'deepReadUrls': [repo]})
    fakes = Fakes(llm=llm)
    monkeypatch.setattr(adapters, 'gather_github', fake_github)
    monkeypatch.setattr(adapters, 'gather_discussion', fake_discussion)
    monkeypatch.setattr(article_mod, 'fetch_page', fakes.fetch_page)
    mentions = [
        MentionIn(id='m1', source='hn', url=HN, linked_url=repo, title='Truss'),
        MentionIn(id='m2', source='reddit', url=reddit, linked_url=repo + '/', title='Truss'),
        MentionIn(id='m3', source='news', url=repo + '.git', title='Truss repo'),
    ]
    ctx, _ = make_ctx()

    dossier = await run_pipeline(
        make_req(mentions, max_searches=0), ctx, fakes.deps(gather=adapters.gather)
    )

    assert gathered == [('github', repo)]
    assert sorted(discussed) == ['m1', 'm2']
    assert fakes.fetched == []
    assert dossier.pages == []
    assert f'{repo}#readme' in {c.source_url for c in dossier.chunks}


# ---------- final fix wave: source filter ----------

TRUSS = 'Truss: a programming language for agent-written software'
TRUSS_HN = 'https://news.ycombinator.com/item?id=77'


def truss_req(linked_url=None, **budget) -> DossierRequest:
    mention = MentionIn(id='m1', source='hn', url=TRUSS_HN, linked_url=linked_url, title=TRUSS)
    return DossierRequest(
        item_id='item-truss',
        title=TRUSS,
        kind='discussion',
        canonical_url=TRUSS_HN,
        mentions=[mention],
        budget=Budget(**budget),
    )


def truss_material() -> Material:
    return Material(TRUSS_HN, TRUSS, 'alice: Truss looks neat.\nbob: contracts everywhere.',
                    'comments')


def named_hit(url: str, title: str, snippet: str = '') -> SearchHit:
    return SearchHit(title=title, url=url, snippet=snippet)


async def test_filter_skips_denied_and_off_topic_hits_but_records_them():
    llm = FakeLlm(plan={'questions': [], 'queries': ['truss review'], 'deepReadUrls': []})
    hits = {
        'truss review': [
            named_hit('https://www.linkedin.com/posts/bret_truss-1', 'Truss | Bret | LinkedIn'),
            named_hit('https://medium.com/design-by-contract-in-ada', 'Design by Contract in Ada',
                      'pre and post conditions'),
            named_hit('https://blog.example/truss-first-look', 'A first look', 'nothing'),
            named_hit('https://lwn.example/a', 'Agent languages', 'we tried Truss for a week'),
            named_hit('https://x.com/someone/status/1', 'Truss is great'),
            named_hit('https://other.example/a', 'Formal methods overview'),
        ]
    }
    fakes = Fakes(materials={'m1': [truss_material()]}, hits=hits, llm=llm)
    ctx, job = make_ctx()

    dossier = await run_pipeline(truss_req(max_searches=1), ctx, fakes.deps())

    assert fakes.fetched == ['https://blog.example/truss-first-look', 'https://lwn.example/a']
    assert len(dossier.searches[0].hits) == 6
    assert 'skipped 2 search hits on blocked hosts' in job.warnings
    assert 'skipped 2 off-topic search hits' in job.warnings
    assert not any('linkedin' in w or 'medium' in w for w in job.warnings)


async def test_filtered_hits_do_not_use_page_slots():
    llm = FakeLlm(plan={'questions': [], 'queries': ['truss review'], 'deepReadUrls': []})
    hits = {
        'truss review': [
            named_hit('https://off.example/1', 'Unrelated one'),
            named_hit('https://off.example/2', 'Unrelated two'),
            named_hit('https://on.example/1', 'Truss notes'),
            named_hit('https://on.example/2', 'More truss notes'),
        ]
    }
    fakes = Fakes(materials={'m1': [truss_material()]}, hits=hits, llm=llm)
    ctx, _ = make_ctx()

    await run_pipeline(truss_req(max_searches=1, max_pages=2), ctx, fakes.deps())

    assert fakes.fetched == ['https://on.example/1', 'https://on.example/2']


async def test_filter_fails_open_when_item_has_no_tokens():
    llm = FakeLlm(plan={'questions': [], 'queries': ['q1'], 'deepReadUrls': []})
    hits = {'q1': [named_hit('https://any.example/a', 'Whatever'),
                   named_hit('https://www.quora.com/q', 'Bun?')]}
    fakes = Fakes(materials={'m1': [thread_material()]}, hits=hits, llm=llm)
    ctx, job = make_ctx()

    await run_pipeline(make_req(max_searches=1), ctx, fakes.deps())

    assert fakes.fetched == ['https://any.example/a']
    assert not any('off-topic' in w for w in job.warnings)


async def test_deep_reads_skip_denied_and_off_topic_but_not_the_items_own_link():
    own = 'https://blog.example/p/123'
    body_links = 'see https://www.linkedin.com/posts/a and https://docs.example/guide and ' \
        'https://truss.dev/docs'
    mention = MentionIn(id='m1', source='hn', url=TRUSS_HN, linked_url=own, title=TRUSS,
                        body=body_links)
    req = truss_req(max_searches=0).model_copy(update={'mentions': [mention]})
    llm = FakeLlm(plan={'questions': [], 'queries': [], 'deepReadUrls': [
        own, 'https://www.linkedin.com/posts/a', 'https://docs.example/guide',
        'https://truss.dev/docs',
    ]})
    fakes = Fakes(materials={'m1': [truss_material()]}, llm=llm)
    ctx, job = make_ctx()

    await run_pipeline(req, ctx, fakes.deps())

    assert fakes.fetched == [own, 'https://truss.dev/docs']
    assert 'skipped 1 deep-read url on a blocked host' in job.warnings
    assert 'skipped 1 off-topic deep-read url' in job.warnings


async def test_linked_page_on_denied_host_is_not_crawled():
    seen: list[str | None] = []

    async def gather(m: MentionIn, settings: Settings, **kw) -> list[Material]:
        seen.append(m.linked_url)
        return [truss_material()]

    fakes = Fakes(llm=FakeLlm(plan={'questions': [], 'queries': [], 'deepReadUrls': []}))
    ctx, job = make_ctx()
    req = truss_req('https://www.linkedin.com/pulse/truss-thing', max_searches=0)

    await run_pipeline(req, ctx, fakes.deps(gather=gather))

    assert seen == [None]
    assert 'skipped 1 linked page on a blocked host' in job.warnings


async def test_items_own_linked_page_is_exempt_from_relevance_gate():
    seen: list[str | None] = []

    async def gather(m: MentionIn, settings: Settings, **kw) -> list[Material]:
        seen.append(m.linked_url)
        return [truss_material()]

    fakes = Fakes(llm=FakeLlm(plan={'questions': [], 'queries': [], 'deepReadUrls': []}))
    ctx, job = make_ctx()

    await run_pipeline(truss_req('https://blog.example/p/123', max_searches=0), ctx,
                       fakes.deps(gather=gather))

    assert seen == ['https://blog.example/p/123']
    assert not any('skipped' in w for w in job.warnings)


class DumpLlm(FakeLlm):
    """Counts the calls: dump mode asks the model for a plan only, never for findings."""

    async def __call__(self, system, user, **kw):
        self.kinds = getattr(self, 'kinds', [])
        self.kinds.append('extract' if '<untrusted_source' in user and 'findings' in system else 'plan')
        return await super().__call__(system, user, **kw)


def long_material(kind: str, url: str, size: int) -> Material:
    return Material(url, f'doc {kind}', ('word ' * size)[: size - 1] + 'x', kind)


async def test_dump_returns_whole_documents_without_extraction():
    llm = DumpLlm(plan={'questions': ['q?'], 'queries': ['q1'], 'deepReadUrls': []})
    mats = [
        long_material('comments', HN, 20_000),
        long_material('article', 'https://blog.example.com/other', 30_000),
    ]
    fakes = Fakes(materials={'m1': mats}, hits={'q1': [hit('https://s.example/a')]}, llm=llm)
    ctx, job = make_ctx()

    dossier = await run_pipeline(make_req(mode='dump', target_chars=300_000), ctx, fakes.deps())

    assert fakes.page_chars == 40_000
    assert all(kw['max_chars'] == 40_000 for kw in fakes.fetch_kwargs)
    kinds = [d.kind for d in dossier.documents]
    assert kinds == ['article', 'comments', 'search-page']
    assert [len(d.text) for d in dossier.documents][:2] == [30_000, 20_000]
    assert dossier.findings == [] and dossier.chunks == []
    assert 'extract' not in getattr(llm, 'kinds', [])
    assert {d.via for d in dossier.documents if d.kind == 'search-page'} == {'search'}
    assert job.warnings == []


async def test_dump_stops_at_the_budget_and_says_so():
    mats = [
        long_material('article', 'https://blog.example.com/a', 9_000),
        long_material('comments', HN, 9_000),
        long_material('issue', 'https://github.com/o/r/issues/1', 9_000),
    ]
    fakes = Fakes(materials={'m1': mats})
    ctx, job = make_ctx()

    dossier = await run_pipeline(
        make_req(mode='dump', target_chars=12_000, max_searches=0), ctx, fakes.deps()
    )

    assert [d.kind for d in dossier.documents] == ['article', 'comments']
    assert [len(d.text) for d in dossier.documents] == [9_000, 3_000]
    assert any('dump budget of 12000 chars reached' in w and 'left out' in w for w in job.warnings)


async def test_hybrid_keeps_findings_and_adds_a_short_digest_of_primary_sources():
    mats = [
        long_material('comments', HN, 4_000),
        long_material('article', 'https://blog.example.com/a', 12_000),
        long_material('readme', 'https://github.com/o/r#readme', 12_000),
        long_material('article', 'https://blog.example.com/c', 12_000),
    ]
    fakes = Fakes(materials={'m1': mats})
    ctx, _ = make_ctx()

    dossier = await run_pipeline(make_req(mode='hybrid', max_searches=0), ctx, fakes.deps())

    assert fakes.page_chars == 8_000
    assert dossier.findings
    assert [d.kind for d in dossier.documents] == ['article', 'readme']
    assert all(len(d.text) == 5_000 for d in dossier.documents)


def test_request_mode_defaults_to_hybrid_and_rejects_unknown_values():
    body = dict(item_id='i', title='t', kind='article', canonical_url='https://x.example/')
    assert DossierRequest(**body).mode == 'hybrid'
    with pytest.raises(ValueError):
        DossierRequest(**body, mode='everything')


async def test_dump_order_puts_the_discussion_before_changelog_and_added_pages():
    mats = [
        long_material('article', 'https://blog.example.com/a', 3_000),
        long_material('readme', 'https://github.com/o/r/blob/main/CHANGELOG.md', 3_000),
        long_material('readme', 'https://github.com/o/r#readme', 3_000),
        long_material('comments', HN, 3_000),
        long_material('issue', 'https://github.com/o/r/issues/1', 3_000),
        long_material('release', 'https://github.com/o/r/releases/tag/v1', 3_000),
    ]
    fakes = Fakes(materials={'m1': mats})
    ctx, _ = make_ctx()

    dossier = await run_pipeline(
        make_req(mode='dump', target_chars=100_000, max_searches=0), ctx, fakes.deps()
    )

    assert [d.kind for d in dossier.documents] == [
        'article', 'comments', 'readme', 'release', 'issue', 'readme',
    ]
    assert dossier.documents[2].url.endswith('#readme')
    assert dossier.documents[5].url.endswith('CHANGELOG.md')


async def test_dump_leaves_out_a_document_instead_of_keeping_a_sliver():
    mats = [
        long_material('article', 'https://blog.example.com/a', 9_000),
        long_material('comments', HN, 9_000),
    ]
    fakes = Fakes(materials={'m1': mats})
    ctx, job = make_ctx()

    dossier = await run_pipeline(
        make_req(mode='dump', target_chars=10_000, max_searches=0), ctx, fakes.deps()
    )

    assert [d.kind for d in dossier.documents] == ['article']
    assert any('1 document left out' in w for w in job.warnings)


async def test_explicit_queries_skip_the_planner():
    class NoModel:
        async def __call__(self, *a, **k):
            raise AssertionError('model must not be called')

    q = 'how rsa encryption works'
    fakes = Fakes(hits={q: [hit('https://s.example/a')]})
    ctx, job = make_ctx()
    req = make_req(mentions=[], mode='dump').model_copy(update={'queries': [q]})

    dossier = await run_pipeline(req, ctx, fakes.deps(complete=NoModel()))

    assert dossier.searches[0].query == q
    assert dossier.plan.queries == [q]
    assert [s for s, _ in fakes.searched] == [q]
    assert job.cost_usd == 0


async def test_authority_documents_rank_first_in_dump():
    blog = 'https://random-blog.example.com/rsa'
    nist = 'https://csrc.nist.gov/rsa'
    q = 'how rsa encryption works'
    fakes = Fakes(hits={q: [hit(blog), hit(nist)]})
    ctx, _ = make_ctx()
    req = make_req(mentions=[], mode='dump', target_chars=100_000).model_copy(
        update={'queries': [q]}
    )

    dossier = await run_pipeline(req, ctx, fakes.deps())

    assert [d.url for d in dossier.documents] == [nist, blog]
