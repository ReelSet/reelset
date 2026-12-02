import html
import json
import logging
import re
from dataclasses import dataclass
from urllib.parse import parse_qs, urlsplit

import httpx

from research.adapters.base import Material
from research.models import MentionIn

log = logging.getLogger('research.discussion')

USER_AGENT = 'reelset-ingest/0.1 (+https://reelset.dev)'
HN_ITEM_API = 'https://hn.algolia.com/api/v1/items/'
HN_PAGE = 'https://news.ycombinator.com/item?id='
ARCTIC_TREE_API = 'https://arctic-shift.photon-reddit.com/api/comments/tree'
ARCTIC_LIMIT = '200'
TIMEOUT_S = 15
MAX_RESPONSE_BYTES = 5_000_000
MAX_NODES = 50_000
COMMENT_CHARS = 800

_REDDIT_POST = re.compile(
    r'^https?://(?:www\.|old\.|new\.)?reddit\.com/r/([A-Za-z0-9_]+)/comments/([a-z0-9]+)', re.I
)
_SCRIPT_STYLE = re.compile(r'<(script|style)\b[\s\S]*?</\1\s*>', re.I)
_BLOCK_TAG = re.compile(r'<\s*/?\s*(?:p|br|div|li|h[1-6]|tr|pre|blockquote)\b[^>]*>', re.I)
_TAG = re.compile(r'<[^>]*>')
_CONTROL = re.compile(r'[\x00-\x08\x0b\x0c\x0e-\x1f\x7f​-‏  ﻿]')
_SPACE = re.compile(r'\s+')


@dataclass
class _Comment:
    text: str
    depth: int
    parent: int
    stat: int
    descendants: int = 0


def _clean(raw: object, *, strip_tags: bool) -> str:
    if not isinstance(raw, str):
        return ''
    text = raw
    if strip_tags:
        text = _TAG.sub('', _BLOCK_TAG.sub(' ', _SCRIPT_STYLE.sub(' ', text)))
    text = _CONTROL.sub('', html.unescape(text))
    return _SPACE.sub(' ', text).strip()[:COMMENT_CHARS]


def _readable(text: str) -> bool:
    return bool(text) and text not in ('[deleted]', '[removed]')


async def _get_json(client: httpx.AsyncClient, url: str, mention_id: str) -> object | None:
    chunks: list[bytes] = []
    total = 0
    async with client.stream('GET', url) as res:
        if res.status_code != 200:
            log.warning('discussion fetch status %s', res.status_code, extra={'mention': mention_id})
            return None
        async for chunk in res.aiter_bytes():
            total += len(chunk)
            if total > MAX_RESPONSE_BYTES:
                log.warning('discussion response too large', extra={'mention': mention_id})
                return None
            chunks.append(chunk)
    try:
        return json.loads(b''.join(chunks).decode('utf-8'))
    except (UnicodeDecodeError, ValueError, RecursionError):
        log.warning('discussion response is not valid utf-8 json', extra={'mention': mention_id})
        return None


def _hn_flatten(root: object) -> list[_Comment]:
    out: list[_Comment] = []
    if not isinstance(root, dict):
        return out
    stack: list[tuple[object, int, int]] = []
    for child in reversed(root.get('children') or []):
        stack.append((child, 0, -1))
    while stack and len(out) < MAX_NODES:
        node, depth, parent = stack.pop()
        if not isinstance(node, dict):
            continue
        out.append(_Comment(_clean(node.get('text'), strip_tags=True), depth, parent, 0))
        index = len(out) - 1
        for child in reversed(node.get('children') or []):
            stack.append((child, depth + 1, index))
    for c in reversed(out):
        if c.parent >= 0:
            out[c.parent].descendants += c.descendants + 1
    for c in out:
        c.stat = c.descendants
    return out


def _reddit_flatten(payload: object) -> list[_Comment]:
    out: list[_Comment] = []
    data = payload.get('data') if isinstance(payload, dict) else None
    if isinstance(data, dict):
        data = [data]
    if not isinstance(data, list):
        return out
    stack: list[tuple[object, int]] = [(n, 0) for n in reversed(data)]
    while stack and len(out) < MAX_NODES:
        node, depth = stack.pop()
        if not isinstance(node, dict) or node.get('kind') == 'more':
            continue
        body = node.get('data') if isinstance(node.get('data'), dict) else node
        score = body.get('score')
        out.append(
            _Comment(
                _clean(body.get('body'), strip_tags=False),
                depth,
                -1,
                score if isinstance(score, int) else 0,
            )
        )
        replies = body.get('replies')
        children = []
        if isinstance(replies, dict):
            inner = replies.get('data')
            children = inner.get('children') if isinstance(inner, dict) else None
        elif isinstance(replies, list):
            children = replies
        for child in reversed(children or []):
            stack.append((child, depth + 1))
    return out


def _render(
    comments: list[_Comment], stat_label: str, rank, max_comments: int, max_chars: int
) -> str:
    lines = [
        f'[depth {c.depth}, {stat_label} {c.stat}] {c.text}'
        for c in sorted((c for c in comments if _readable(c.text)), key=rank)[:max_comments]
    ]
    return '\n'.join(lines)[:max_chars]


def _hn_id(url: str) -> str | None:
    parts = urlsplit(url)
    host = (parts.hostname or '').lower()
    if host != 'news.ycombinator.com' and not host.endswith('.news.ycombinator.com'):
        return None
    ids = parse_qs(parts.query).get('id') or []
    return ids[0] if ids and ids[0].isdigit() else None


async def _hn(client: httpx.AsyncClient, m: MentionIn, max_comments: int, max_chars: int):
    story_id = _hn_id(m.url)
    if story_id is None:
        log.info('hn mention url has no item id', extra={'mention': m.id})
        return []
    payload = await _get_json(client, f'{HN_ITEM_API}{story_id}', m.id)
    if not isinstance(payload, dict):
        return []
    text = _render(
        _hn_flatten(payload),
        'replies',
        lambda c: (-c.stat, -len(c.text)),
        max_comments,
        max_chars,
    )
    title = payload.get('title') if isinstance(payload.get('title'), str) else m.title
    return [Material(f'{HN_PAGE}{story_id}', title or m.title, text, 'comments')] if text else []


async def _reddit(client: httpx.AsyncClient, m: MentionIn, max_comments: int, max_chars: int):
    match = _REDDIT_POST.match(m.url)
    if not match:
        log.info('reddit mention url has no post id', extra={'mention': m.id})
        return []
    sub, post_id = match.group(1), match.group(2)
    payload = await _get_json(
        client, f'{ARCTIC_TREE_API}?link_id=t3_{post_id}&limit={ARCTIC_LIMIT}', m.id
    )
    if not isinstance(payload, dict) or payload.get('error'):
        return []
    text = _render(
        _reddit_flatten(payload),
        'score',
        lambda c: (-c.stat, -c.depth),
        max_comments,
        max_chars,
    )
    permalink = f'https://www.reddit.com/r/{sub}/comments/{post_id}/'
    return [Material(permalink, m.title, text, 'comments')] if text else []


async def gather_discussion(
    m: MentionIn,
    *,
    max_comments: int = 60,
    max_chars: int = 12000,
    client: httpx.AsyncClient | None = None,
) -> list[Material]:
    if m.source not in ('hn', 'reddit'):
        return []
    own = client is None
    http = client or httpx.AsyncClient(
        timeout=TIMEOUT_S, headers={'User-Agent': USER_AGENT}, follow_redirects=False
    )
    try:
        fetch = _hn if m.source == 'hn' else _reddit
        out = await fetch(http, m, max_comments, max_chars)
        log.info(
            'discussion gathered',
            extra={'mention': m.id, 'source': m.source, 'materials': len(out)},
        )
        return out
    except Exception as err:
        log.warning(
            'discussion fetch failed',
            extra={'mention': m.id, 'source': m.source, 'error': type(err).__name__},
        )
        return []
    finally:
        if own:
            await http.aclose()
