import json
import re
from pathlib import Path

import httpx

from research.adapters.base import Material
from research.adapters.discussion import gather_discussion
from research.models import MentionIn

FIXTURES = Path(__file__).parent / 'fixtures'
LINE = re.compile(r'^\[depth (\d+), (replies|score) (-?\d+)\] (.*)$')

HN_URL = 'https://news.ycombinator.com/item?id=35646199'
REDDIT_URL = 'https://www.reddit.com/r/programming/comments/1hr81kp/free_graffiti_tag_generator/'


def hn_mention(url: str = HN_URL) -> MentionIn:
    return MentionIn(id='m1', source='hn', url=url, title='Spinning Diagrams with CSS')


def reddit_mention(url: str = REDDIT_URL) -> MentionIn:
    return MentionIn(id='m2', source='reddit', url=url, title='Free Graffiti Tag Generator')


def fixture(name: str) -> dict:
    return json.loads((FIXTURES / name).read_text())


def client_for(handler) -> tuple[httpx.AsyncClient, list[httpx.Request]]:
    seen: list[httpx.Request] = []

    def wrapped(request: httpx.Request) -> httpx.Response:
        seen.append(request)
        return handler(request)

    return httpx.AsyncClient(transport=httpx.MockTransport(wrapped)), seen


def json_client(payload) -> tuple[httpx.AsyncClient, list[httpx.Request]]:
    return client_for(lambda r: httpx.Response(200, json=payload))


def parsed(material: Material) -> list[tuple[int, str, int, str]]:
    out = []
    for line in material.text.split('\n'):
        m = LINE.match(line)
        assert m, f'line without prefix: {line[:80]!r}'
        out.append((int(m[1]), m[2], int(m[3]), m[4]))
    return out


def hn_node(text, children=(), id_=1):
    return {'id': id_, 'type': 'comment', 'text': text, 'children': list(children)}


def hn_root(children):
    return {'id': 35646199, 'type': 'story', 'title': 'Spinning Diagrams with CSS', 'children': children}


async def test_hn_full_tree_includes_replies_ranked():
    client, seen = json_client(fixture('hn_item.json'))
    out = await gather_discussion(hn_mention(), client=client)

    assert len(out) == 1
    material = out[0]
    assert material.kind == 'comments'
    assert material.sourceUrl == HN_URL
    assert material.sourceTitle == 'Spinning Diagrams with CSS'
    assert str(seen[0].url) == 'https://hn.algolia.com/api/v1/items/35646199'

    rows = parsed(material)
    assert len(rows) > 5
    assert all(kind == 'replies' for _, kind, _, _ in rows)
    assert any(depth >= 1 for depth, _, _, _ in rows)
    assert max(depth for depth, _, _, _ in rows) >= 2
    keys = [(replies, len(text)) for _, _, replies, text in rows]
    assert keys == sorted(keys, reverse=True)
    assert rows[0][2] == max(r for _, _, r, _ in rows)
    assert '<' not in material.text and '&quot;' not in material.text


async def test_hn_ranks_by_subtree_size_then_length():
    tree = hn_root(
        [
            hn_node('short loner', id_=2),
            hn_node('a much longer loner without replies at all', id_=3),
            hn_node('mid thread', [hn_node('reply one', [hn_node('reply two', id_=6)], id_=5)], id_=4),
        ]
    )
    client, _ = json_client(tree)
    rows = parsed((await gather_discussion(hn_mention(), client=client))[0])

    assert rows[0] == (0, 'replies', 2, 'mid thread')
    assert (1, 'replies', 1, 'reply one') in rows
    texts = [t for _, _, _, t in rows]
    assert texts.index('a much longer loner without replies at all') < texts.index('short loner')


async def test_reddit_tree_flattened_with_scores():
    client, seen = json_client(fixture('reddit_tree.json'))
    out = await gather_discussion(reddit_mention(), client=client)

    assert len(out) == 1
    material = out[0]
    assert material.kind == 'comments'
    assert material.sourceUrl == 'https://www.reddit.com/r/programming/comments/1hr81kp/'
    assert material.sourceTitle == 'Free Graffiti Tag Generator'
    request = seen[0]
    assert request.url.host == 'arctic-shift.photon-reddit.com'
    assert request.url.path == '/api/comments/tree'
    assert request.url.params['link_id'] == 't3_1hr81kp'
    assert request.url.params['limit'] == '200'

    rows = parsed(material)
    assert len(rows) == 15
    assert all(kind == 'score' for _, kind, _, _ in rows)
    scores = [s for _, _, s, _ in rows]
    assert scores == sorted(scores, reverse=True)
    assert max(d for d, _, _, _ in rows) >= 3
    assert any('To each their own' in t for _, _, _, t in rows)


async def test_reddit_ranks_by_score_then_depth_and_decodes_entities():
    def c(id_, body, score, replies=()):
        data = {'id': id_, 'body': body, 'score': score, 'replies': ''}
        if replies:
            data['replies'] = {'kind': 'Listing', 'data': {'children': list(replies)}}
        return {'kind': 't1', 'data': data}

    payload = {
        'data': [
            c('a', 'top &amp; shiny', 5, [c('b', 'nested low', 1, [c('c', 'deep tie', 3)])]),
            c('d', 'shallow tie', 3),
            {'kind': 'more', 'data': {'children': ['x']}},
        ]
    }
    client, _ = json_client(payload)
    rows = parsed((await gather_discussion(reddit_mention(), client=client))[0])

    assert rows == [
        (0, 'score', 5, 'top & shiny'),
        (2, 'score', 3, 'deep tie'),
        (0, 'score', 3, 'shallow tie'),
        (1, 'score', 1, 'nested low'),
    ]


async def test_huge_thread_is_bounded():
    top = [hn_node(f'comment number {i} ' + 'x' * 200, [hn_node(f'reply {i}', id_=i)], id_=i) for i in range(5000)]
    client, _ = json_client(hn_root(top))
    out = await gather_discussion(hn_mention(), client=client, max_comments=60, max_chars=12000)

    assert len(out) == 1
    assert len(parsed(out[0])) <= 60
    assert len(out[0].text) <= 12000

    client, _ = json_client(hn_root(top))
    small = await gather_discussion(hn_mention(), client=client, max_chars=500)
    assert 0 < len(small[0].text) <= 500


async def test_huge_reddit_thread_is_bounded():
    nodes = [
        {'kind': 't1', 'data': {'id': f'c{i}', 'body': 'word ' * 60, 'score': i, 'replies': ''}}
        for i in range(10_000)
    ]
    client, _ = json_client({'data': nodes})
    out = await gather_discussion(reddit_mention(), client=client)

    rows = parsed(out[0])
    assert len(rows) <= 60
    assert len(out[0].text) <= 12000
    assert rows[0][2] == 9999


async def test_each_comment_cut_at_800_chars():
    client, _ = json_client(hn_root([hn_node('y' * 5000)]))
    rows = parsed((await gather_discussion(hn_mention(), client=client))[0])
    assert len(rows[0][3]) == 800


async def test_deleted_and_removed_comments_skipped():
    tree = hn_root(
        [
            hn_node(None, [hn_node('survivor reply', id_=3)], id_=2),
            hn_node('', id_=4),
            hn_node('kept', id_=5),
        ]
    )
    client, _ = json_client(tree)
    rows = parsed((await gather_discussion(hn_mention(), client=client))[0])
    assert sorted(t for _, _, _, t in rows) == ['kept', 'survivor reply']
    assert (1, 'replies', 0, 'survivor reply') in rows

    def c(id_, body, score=1):
        return {'kind': 't1', 'data': {'id': id_, 'body': body, 'score': score, 'replies': ''}}

    payload = {'data': [c('a', '[deleted]'), c('b', '[removed]'), c('c', None), c('d', '  '), c('e', 'real')]}
    client, _ = json_client(payload)
    rows = parsed((await gather_discussion(reddit_mention(), client=client))[0])
    assert [t for _, _, _, t in rows] == ['real']


async def test_all_deleted_returns_empty_list():
    client, _ = json_client(hn_root([hn_node(None)]))
    assert await gather_discussion(hn_mention(), client=client) == []


async def test_html_stripped_and_entities_decoded():
    text = 'See <a href="https://x.dev" rel="nofollow">x.dev</a>&#x2F;docs<p>It&#x27;s &quot;fine&quot; &amp; <i>good</i><pre><code>a &lt; b</code></pre>'
    client, _ = json_client(hn_root([hn_node(text)]))
    body = parsed((await gather_discussion(hn_mention(), client=client))[0])[0][3]
    assert '<' not in body.replace('a < b', '')
    assert 'x.dev/docs' in body
    assert 'It\'s "fine" & good' in body
    assert 'a < b' in body
    assert '\n' not in body


async def test_network_error_returns_empty_list():
    def boom(request: httpx.Request) -> httpx.Response:
        raise httpx.ConnectError('down')

    for mention in (hn_mention(), reddit_mention()):
        client, seen = client_for(boom)
        assert await gather_discussion(mention, client=client) == []
        assert seen


async def test_timeout_and_bad_status_return_empty_list():
    def slow(request: httpx.Request) -> httpx.Response:
        raise httpx.ReadTimeout('slow')

    client, _ = client_for(slow)
    assert await gather_discussion(hn_mention(), client=client) == []
    for status in (404, 429, 500):
        client, _ = client_for(lambda r, s=status: httpx.Response(s, json={'data': []}))
        assert await gather_discussion(reddit_mention(), client=client) == []


async def test_garbage_bodies_return_empty_list():
    bodies = [
        b'<html>not json</html>',
        b'\xff\xfe\x00\x01 binary \x80\x81',
        b'',
        b'[1, 2, 3]',
        b'{"data": "nope"}',
        json.dumps({'error': 'rate limited'}).encode(),
    ]
    for body in bodies:
        for mention in (hn_mention(), reddit_mention()):
            client, _ = client_for(lambda r, b=body: httpx.Response(200, content=b))
            assert await gather_discussion(mention, client=client) == []


async def test_oversized_response_is_rejected():
    big = b'{"children": [], "pad": "' + b'a' * 6_000_000 + b'"}'
    client, _ = client_for(lambda r: httpx.Response(200, content=big))
    assert await gather_discussion(hn_mention(), client=client) == []


async def test_pathologically_deep_tree_does_not_raise():
    node: dict = hn_node('leaf')
    for i in range(3000):
        node = hn_node(f'level {i}', [node])
    payload = json.dumps(hn_root([node])).encode()
    client, _ = client_for(lambda r: httpx.Response(200, content=payload))
    out = await gather_discussion(hn_mention(), client=client, max_comments=10)
    assert isinstance(out, list)


async def test_other_sources_and_unparseable_urls_return_empty_without_requests():
    client, seen = json_client(fixture('hn_item.json'))
    for source in ('github', 'news', 'youtube', 'papers'):
        m = MentionIn(id='x', source=source, url='https://example.com/a', title='t')
        assert await gather_discussion(m, client=client) == []
    assert await gather_discussion(hn_mention('https://news.ycombinator.com/'), client=client) == []
    assert await gather_discussion(hn_mention('https://evil.example/item?id=1'), client=client) == []
    assert await gather_discussion(reddit_mention('https://www.reddit.com/r/x/'), client=client) == []
    assert await gather_discussion(reddit_mention('https://evil.example/r/x/comments/abc/t/'), client=client) == []
    assert seen == []


async def test_uses_user_agent_and_does_not_close_injected_client():
    client, seen = json_client(hn_root([hn_node('hello')]))
    await gather_discussion(hn_mention(), client=client)
    await gather_discussion(hn_mention(), client=client)
    assert not client.is_closed
    assert len(seen) == 2


async def test_default_client_has_timeout_and_user_agent(monkeypatch):
    from research.adapters import discussion

    created: list[httpx.AsyncClient] = []
    real = httpx.AsyncClient

    def factory(**kwargs):
        kwargs['transport'] = httpx.MockTransport(
            lambda r: httpx.Response(200, json=hn_root([hn_node('hi')]))
        )
        c = real(**kwargs)
        created.append(c)
        return c

    monkeypatch.setattr(discussion.httpx, 'AsyncClient', factory)
    out = await gather_discussion(hn_mention())
    assert len(out) == 1
    c = created[0]
    assert c.timeout.read == 15 and c.timeout.connect == 15
    assert c.headers['user-agent'] == 'reelset-ingest/0.1 (+https://reelset.dev)'
    assert c.is_closed
