import asyncio
import json
import logging
import re
from urllib.parse import urlsplit

import httpx

from research.adapters.base import MAX_MATERIAL_CHARS, Material
from research.adapters.discussion import MAX_RESPONSE_BYTES, TIMEOUT_S, USER_AGENT
from research.models import MentionIn

log = logging.getLogger('research.github')

API = 'https://api.github.com'
WEB = 'https://github.com'
API_VERSION = '2022-11-28'
ISSUE_BODY_CHARS = 1500
COMMENT_CHARS = 800
MAX_COMMENTS = 5
MAX_ISSUES_PER_PAGE = 100
DOCS_INDEX_ENTRIES = 80

_NAME = re.compile(r'^[A-Za-z0-9._-]+$')
_HTML_COMMENT = re.compile(r'<!--[\s\S]*?-->')
_CONTROL = re.compile('[\\x00-\\x08\\x0b\\x0c\\x0e-\\x1f\\x7f\\u200b-\\u200f\\u2028\\u2029\\ufeff]')
_CHANGELOG = re.compile(r'^(changelog|changes|history|releases?)(\.(md|markdown|txt|rst))?$', re.I)
# first path segments of github.com pages that are not owner/repo
RESERVED_FIRST_SEGMENTS = frozenset(
    {
        'orgs', 'users', 'topics', 'sponsors', 'marketplace', 'apps', 'features', 'collections',
        'search', 'settings', 'login', 'about', 'pricing', 'explore', 'notifications', 'issues',
        'pulls', 'new',
    }
)


def _segment_ok(segment: str) -> bool:
    return segment not in ('.', '..') and bool(_NAME.match(segment))


def repo_of_url(url: str | None) -> tuple[str, str] | None:
    try:
        parts = urlsplit(url or '')
        host = (parts.hostname or '').lower()
    except ValueError:
        return None
    if host not in ('github.com', 'www.github.com'):
        return None
    segments = [s for s in parts.path.split('/') if s]
    if len(segments) < 2 or segments[0].lower() in RESERVED_FIRST_SEGMENTS:
        return None
    owner, name = segments[0], re.sub(r'\.git$', '', segments[1], flags=re.I)
    if _segment_ok(owner) and _segment_ok(name):
        return owner, name
    return None


def repo_url(url: str | None) -> str | None:
    """Canonical `https://github.com/owner/name` for a link into a repo, else None."""
    repo = repo_of_url(url)
    return f'{WEB}/{repo[0]}/{repo[1]}' if repo else None


def _repo_of(m: MentionIn) -> tuple[str, str] | None:
    for url in (m.url, m.linked_url):
        repo = repo_of_url(url)
        if repo:
            return repo
    return None


def _text(raw: object, limit: int, *, keep_comments: bool = False) -> str:
    if not isinstance(raw, str):
        return ''
    text = raw if keep_comments else _HTML_COMMENT.sub('', raw)
    text = _CONTROL.sub('', text.replace('\r\n', '\n').replace('\r', '\n'))
    return text.strip()[:limit]


def _web_url(value: object, fallback: str) -> str:
    if isinstance(value, str) and value.startswith(f'{WEB}/'):
        return value
    return fallback


class _Api:
    def __init__(
        self,
        client: httpx.AsyncClient,
        token: str | None,
        mention_id: str,
        limit: int = MAX_MATERIAL_CHARS,
    ):
        self.client = client
        self.mention_id = mention_id
        self.limit = limit
        self.headers = {
            'Accept': 'application/vnd.github+json',
            'X-GitHub-Api-Version': API_VERSION,
            'User-Agent': USER_AGENT,
        }
        if token:
            self.headers['Authorization'] = f'Bearer {token}'

    async def get(
        self, path: str, *, raw: bool = False, params: dict | None = None
    ) -> bytes | None:
        headers = {**self.headers, **({'Accept': 'application/vnd.github.raw+json'} if raw else {})}
        chunks: list[bytes] = []
        total = 0
        async with self.client.stream(
            'GET', f'{API}{path}', headers=headers, params=params
        ) as res:
            if res.status_code != 200:
                log.info(
                    'github status %s', res.status_code, extra={'mention': self.mention_id}
                )
                return None
            async for chunk in res.aiter_bytes():
                total += len(chunk)
                if total > MAX_RESPONSE_BYTES:
                    log.warning('github response too large', extra={'mention': self.mention_id})
                    return None
                chunks.append(chunk)
        return b''.join(chunks)

    async def json(self, path: str, *, params: dict | None = None) -> object | None:
        body = await self.get(path, params=params)
        if body is None:
            return None
        try:
            return json.loads(body.decode('utf-8'))
        except (UnicodeDecodeError, ValueError, RecursionError):
            log.warning('github response is not valid json', extra={'mention': self.mention_id})
            return None

    async def text(self, path: str) -> str | None:
        body = await self.get(path, raw=True)
        return None if body is None else body.decode('utf-8', errors='replace')


async def _readme(api: _Api, owner: str, repo: str) -> list[Material]:
    text = await api.text(f'/repos/{owner}/{repo}/readme')
    body = _text(text, api.limit)
    if not body:
        return []
    return [Material(f'{WEB}/{owner}/{repo}#readme', f'{owner}/{repo} README', body, 'readme')]


async def _release(api: _Api, owner: str, repo: str) -> list[Material]:
    data = await api.json(f'/repos/{owner}/{repo}/releases/latest')
    if not isinstance(data, dict):
        return []
    tag = _text(data.get('tag_name'), 100)
    name = _text(data.get('name'), 200)
    notes = _text(data.get('body'), api.limit)
    if not (tag and notes):
        return []
    heading = f'{tag} {name}'.strip() if name and name != tag else tag
    url = _web_url(data.get('html_url'), f'{WEB}/{owner}/{repo}/releases')
    text = f'{heading}\n\n{notes}'[:api.limit]
    return [Material(url, f'{owner}/{repo} release {tag}', text, 'release')]


async def _repo_files(api: _Api, owner: str, repo: str) -> list[Material]:
    root = await api.json(f'/repos/{owner}/{repo}/contents')
    if not isinstance(root, list):
        return []
    entries = [e for e in root if isinstance(e, dict) and isinstance(e.get('name'), str)]
    changelog = next(
        (e for e in entries if e.get('type') == 'file' and _CHANGELOG.match(e['name'])), None
    )
    docs = next((e for e in entries if e.get('type') == 'dir' and e['name'] == 'docs'), None)
    out: list[Material] = []
    if changelog:
        text = await api.text(f'/repos/{owner}/{repo}/contents/{changelog["name"]}')
        body = _text(text, api.limit)
        if body:
            url = _web_url(changelog.get('html_url'), f'{WEB}/{owner}/{repo}')
            out.append(Material(url, f'{owner}/{repo} {changelog["name"]}', body, 'readme'))
    if docs:
        listing = await api.json(f'/repos/{owner}/{repo}/contents/docs')
        names = [
            _text(e.get('name'), 200) + ('/' if e.get('type') == 'dir' else '')
            for e in (listing if isinstance(listing, list) else [])
            if isinstance(e, dict) and isinstance(e.get('name'), str)
        ]
        if names:
            url = _web_url(docs.get('html_url'), f'{WEB}/{owner}/{repo}')
            text = 'docs/ contains:\n' + '\n'.join(names[:DOCS_INDEX_ENTRIES])
            out.append(
                Material(url, f'{owner}/{repo} docs index', text[:api.limit], 'readme')
            )
    return out


async def _issue(api: _Api, owner: str, repo: str, issue: dict) -> list[Material]:
    number = issue.get('number')
    if not isinstance(number, int) or isinstance(number, bool):
        return []
    comments = await api.json(
        f'/repos/{owner}/{repo}/issues/{number}/comments', params={'per_page': MAX_COMMENTS}
    )
    bodies = [
        _text(c.get('body'), COMMENT_CHARS)
        for c in (comments if isinstance(comments, list) else [])
        if isinstance(c, dict)
    ]
    bodies = [b for b in bodies if b][:MAX_COMMENTS]
    if not bodies:
        return []
    is_pr = isinstance(issue.get('pull_request'), dict)
    kind = 'pull request' if is_pr else 'issue'
    state = _text(issue.get('state'), 20) or 'unknown'
    title = _text(issue.get('title'), 300)
    lines = [f'#{number} [{state} {kind}] {title}', _text(issue.get('body'), ISSUE_BODY_CHARS)]
    lines += [f'Comment {i}: {b}' for i, b in enumerate(bodies, 1)]
    fallback = f'{WEB}/{owner}/{repo}/{"pull" if is_pr else "issues"}/{number}'
    return [
        Material(
            _web_url(issue.get('html_url'), fallback),
            f'{owner}/{repo}#{number}: {title}',
            '\n\n'.join(line for line in lines if line)[:api.limit],
            'issue',
        )
    ]


async def _issues(api: _Api, owner: str, repo: str, max_issues: int) -> list[Material]:
    if max_issues <= 0:
        return []
    listing = await api.json(
        f'/repos/{owner}/{repo}/issues',
        params={
            'state': 'all',
            'sort': 'comments',
            'direction': 'desc',
            'per_page': min(max_issues, MAX_ISSUES_PER_PAGE),
        },
    )
    if not isinstance(listing, list):
        return []
    commented = [
        i
        for i in listing
        if isinstance(i, dict) and isinstance(i.get('comments'), int) and i['comments'] > 0
    ]
    top = sorted(commented, key=lambda i: -i['comments'])[:max_issues]
    results = await asyncio.gather(
        *(_issue(api, owner, repo, i) for i in top), return_exceptions=True
    )
    return _flatten(results, api.mention_id)


def _flatten(results: list, mention_id: str) -> list[Material]:
    out: list[Material] = []
    for res in results:
        if isinstance(res, asyncio.CancelledError):
            raise res
        if isinstance(res, BaseException):
            log.warning(
                'github step failed',
                extra={'mention': mention_id, 'error': type(res).__name__},
            )
            continue
        out.extend(res)
    return out


async def gather_github(
    m: MentionIn,
    *,
    token: str | None,
    max_issues: int = 6,
    max_chars: int = MAX_MATERIAL_CHARS,
    client: httpx.AsyncClient | None = None,
) -> list[Material]:
    target = _repo_of(m)
    if target is None:
        log.info('github mention url is not a repo', extra={'mention': m.id})
        return []
    owner, repo = target
    own = client is None
    http = client or httpx.AsyncClient(timeout=TIMEOUT_S, follow_redirects=False)
    try:
        api = _Api(http, token, m.id, max_chars)
        results = await asyncio.gather(
            _readme(api, owner, repo),
            _release(api, owner, repo),
            _issues(api, owner, repo, max_issues),
            _repo_files(api, owner, repo),
            return_exceptions=True,
        )
        out = _flatten(list(results), m.id)
        log.info(
            'github gathered',
            extra={'mention': m.id, 'repo': f'{owner}/{repo}', 'materials': len(out)},
        )
        return out
    except Exception as err:
        log.warning(
            'github fetch failed', extra={'mention': m.id, 'error': type(err).__name__}
        )
        return []
    finally:
        if own:
            await http.aclose()
