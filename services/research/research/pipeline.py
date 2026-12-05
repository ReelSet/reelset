import asyncio
import hashlib
import inspect
import logging
import re
from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from typing import Any

from research import llm
from research.adapters import article_url, without_article
from research.adapters.base import MAX_MATERIAL_CHARS, Material
from research.config import DUMP_PAGE_CHARS, Settings, is_authority
from research.crawl import MAX_CONCURRENT_CRAWLS, Page
from research.extract import extract_findings, item_description
from research.jobs import JobContext
from research.models import (
    Document,
    Dossier,
    DossierRequest,
    Finding,
    MentionIn,
    PageRecord,
    Plan,
    SearchRecord,
)
from research.models import SearchHit as HitRecord
from research.plan import default_queries, make_plan
from research.rank import rank_findings
from research.safety import assert_public_url
from research.sources import is_denied, item_tokens, on_topic
from research.search import (
    MAX_HIT_SNIPPET_CHARS,
    MAX_HIT_TITLE_CHARS,
    SearchError,
    SearchHit,
    url_key,
)

log = logging.getLogger('research.pipeline')

SEARCH_LIMIT = 8
HITS_PER_QUERY = 3
PAGE_TIMEOUT_S = 20.0
# the outer guard sits a little past the crawler's own timeout so the crawler can report first
PAGE_GUARD_FACTOR = 1.25
MAX_TITLE_CHARS = 200
EMPTY_WARNING = 'no source material gathered, empty dossier'

_WS = re.compile(r'\s+')

GatherFn = Callable[..., Awaitable[list[Material]]]
SearchFn = Callable[..., Awaitable[list[SearchHit]]]
FetchFn = Callable[..., Awaitable[Page | None]]

# a document is cut to fit only when at least this much room is left, otherwise it is left out
MIN_TRIM_CHARS = 2000
# hybrid mode adds a short digest of the best primary sources next to the findings
DIGEST_DOCS = 2
DIGEST_CHARS = 5000


@dataclass(frozen=True)
class Deps:
    settings: Settings
    gather: GatherFn
    search: SearchFn
    fetch_page: FetchFn
    complete: llm.CompleteFn
    page_timeout_s: float = PAGE_TIMEOUT_S


@dataclass
class _Target:
    url: str
    via: str
    hit_title: str = ''


def _plural(n: int, word: str) -> str:
    return f'{n} {word}' if n == 1 else f'{n} {word}s'


def _hosts(n: int) -> str:
    return 'a blocked host' if n == 1 else 'blocked hosts'


def _title(text: str) -> str:
    return ' '.join((text or '').split())[:MAX_TITLE_CHARS]


async def _soft(ctx: JobContext, item_id: str, step: str, run: Callable[[], Any], default: Any):
    try:
        result = run()
        return await result if inspect.isawaitable(result) else result
    except Exception as e:
        log.warning('%s failed for item %s: %s', step, item_id, type(e).__name__)
        ctx.warn(f'{step} failed ({type(e).__name__})')
        return default


def _norm(text: str) -> str:
    return _WS.sub(' ', text or '').strip().casefold()


def _page_chars(req: DossierRequest) -> int:
    return DUMP_PAGE_CHARS if req.mode == 'dump' else MAX_MATERIAL_CHARS


def _mention_material(
    m: MentionIn, gathered: list[str], limit: int = MAX_MATERIAL_CHARS
) -> Material | None:
    """The mention's own text, minus any piece already inside material gathered for its url."""
    texts = [
        t.strip()
        for t in (m.body or '', *m.extra_texts)
        if t and t.strip() and not any(_norm(t) in g for g in gathered)
    ]
    if not texts:
        return None
    kind = 'comments' if m.source in ('hn', 'reddit') else 'article'
    return Material(m.url, _title(m.title), '\n\n'.join(texts)[:limit], kind)


def _schedule(mentions: list[MentionIn]) -> tuple[list[MentionIn | None], int]:
    """Each linked article is crawled by the first mention that points at it, not by every one,
    and never from a denied host. Returns the gather list and how many pages were denied."""
    scheduled: set[str] = set()
    out: list[MentionIn | None] = []
    denied = 0
    for m in mentions:
        url = article_url(m)
        if url and is_denied(url):
            denied += 1
            out.append(without_article(m))
            continue
        if url and url_key(url) in scheduled:
            out.append(without_article(m))
            continue
        if url:
            scheduled.add(url_key(url))
        out.append(m)
    return out, denied


async def _nothing() -> list[Material]:
    return []


async def _gather(req: DossierRequest, ctx: JobContext, deps: Deps) -> list[Material]:
    to_gather, denied = _schedule(req.mentions)
    if denied:
        log.info('item %s: skipped %d linked pages on denied hosts', req.item_id, denied)
        ctx.warn(f'skipped {_plural(denied, "linked page")} on {_hosts(denied)}')
    results = await asyncio.gather(
        *(
            deps.gather(m, deps.settings, page_chars=_page_chars(req)) if m else _nothing()
            for m in to_gather
        ),
        return_exceptions=True,
    )
    gathered: list[Material] = []
    for m, res in zip(req.mentions, results):
        if isinstance(res, asyncio.CancelledError):
            raise res
        if isinstance(res, BaseException):
            log.warning(
                'gather failed for item %s mention %s: %s', req.item_id, m.id, type(res).__name__
            )
            ctx.warn(f'gather failed for a {m.source} mention ({type(res).__name__})')
            continue
        gathered.extend(mat for mat in res if isinstance(mat, Material) and _norm(mat.text))

    by_url: dict[str, list[str]] = {}
    for mat in gathered:
        by_url.setdefault(url_key(mat.sourceUrl), []).append(_norm(mat.text))
    own = [
        _mention_material(m, by_url.get(url_key(m.url), []), _page_chars(req))
        for m in req.mentions
    ]

    seen: set[tuple[str, str]] = set()
    out: list[Material] = []
    for mat in [*gathered, *(o for o in own if o is not None)]:
        key = (url_key(mat.sourceUrl), hashlib.sha256(_norm(mat.text).encode()).hexdigest())
        if key in seen:
            continue
        seen.add(key)
        out.append(mat)
    dropped = len(gathered) + sum(o is not None for o in own) - len(out)
    if dropped:
        log.info('item %s: dropped %d duplicate materials', req.item_id, dropped)
    return out


async def _deep_reads(
    plan: Plan, req: DossierRequest, materials: list[Material], ctx: JobContext
) -> list[str]:
    have = {url_key(mat.sourceUrl) for mat in materials}
    known = have | {url_key(req.canonical_url)}
    texts = [mat.text for mat in materials]
    for m in req.mentions:
        known |= {url_key(u) for u in (m.url, m.linked_url) if u}
        texts += [m.title, m.body or '', *m.extra_texts]

    own = {url_key(req.canonical_url)}
    for m in req.mentions:
        own |= {url_key(u) for u in (m.url, m.linked_url) if u}
    tokens = item_tokens(req)

    out: list[str] = []
    refused = denied = off_topic = 0
    for url in plan.deep_read_urls:
        key = url_key(url)
        if key in have:
            continue
        # the planner reads untrusted text, so it may only pick links it was actually shown
        if key not in known and not any(url in text for text in texts):
            refused += 1
            continue
        if is_denied(url):
            denied += 1
            continue
        # the item's own links are about the item even when their url does not say so
        if key not in own and not on_topic(tokens, url):
            off_topic += 1
            continue
        try:
            out.append(await asyncio.to_thread(assert_public_url, url))
        except Exception:
            refused += 1
    if refused:
        log.warning('item %s: refused %d deep-read urls', req.item_id, refused)
        ctx.warn(f'skipped {_plural(refused, "deep-read url")} (not in sources or not public)')
    if denied:
        log.info('item %s: skipped %d deep-read urls on denied hosts', req.item_id, denied)
        ctx.warn(f'skipped {_plural(denied, "deep-read url")} on {_hosts(denied)}')
    if off_topic:
        log.info('item %s: skipped %d off-topic deep-read urls', req.item_id, off_topic)
        noun = 'deep-read url' if off_topic == 1 else 'deep-read urls'
        ctx.warn(f'skipped {off_topic} off-topic {noun}')
    return out


async def _search(
    plan: Plan, req: DossierRequest, materials: list[Material], ctx: JobContext, deps: Deps
) -> list[SearchRecord]:
    seen = {url_key(mat.sourceUrl) for mat in materials}
    records: list[SearchRecord] = []
    for query in plan.queries[: req.budget.max_searches]:
        try:
            hits = await deps.search(
                query,
                limit=SEARCH_LIMIT,
                base_url=deps.settings.searxng_url,
                raise_on_error=True,
            )
        except Exception as e:
            reason = str(e) if isinstance(e, SearchError) else type(e).__name__
            log.warning('search failed for item %s: %s', req.item_id, reason)
            ctx.warn(f'search failed ({reason})')
            hits = []
        kept: list[HitRecord] = []
        for h in hits:
            key = url_key(h.url)
            if key in seen:
                continue
            seen.add(key)
            kept.append(
                HitRecord(
                    title=h.title[:MAX_HIT_TITLE_CHARS],
                    url=h.url,
                    snippet=h.snippet[:MAX_HIT_SNIPPET_CHARS],
                )
            )
        records.append(SearchRecord(query=query, hits=kept))
    if records and not any(r.hits for r in records):
        ctx.warn('search returned no hits')
    return records


def _targets(
    deep_reads: list[str], searches: list[SearchRecord], req: DossierRequest, ctx: JobContext
) -> list[_Target]:
    tokens = item_tokens(req)
    denied: set[str] = set()
    off_topic: set[str] = set()
    tops: list[list[HitRecord]] = []
    for s in searches:
        passing: list[HitRecord] = []
        for h in s.hits:
            if is_denied(h.url):
                denied.add(url_key(h.url))
            elif not on_topic(tokens, h.title, h.snippet, h.url):
                off_topic.add(url_key(h.url))
            else:
                passing.append(h)
        tops.append(passing[:HITS_PER_QUERY])
    if denied:
        log.info('item %s: skipped %d search hits on denied hosts', req.item_id, len(denied))
        ctx.warn(f'skipped {_plural(len(denied), "search hit")} on {_hosts(len(denied))}')
    if off_topic:
        log.info('item %s: skipped %d off-topic search hits', req.item_id, len(off_topic))
        n = len(off_topic)
        ctx.warn(f'skipped {n} off-topic {"search hit" if n == 1 else "search hits"}')

    wanted = [_Target(url, 'deep-read') for url in deep_reads]
    for rank in range(HITS_PER_QUERY):
        wanted += [_Target(h[rank].url, 'search', h[rank].title) for h in tops if rank < len(h)]

    seen: set[str] = set()
    unique: list[_Target] = []
    for t in wanted:
        if url_key(t.url) not in seen:
            seen.add(url_key(t.url))
            unique.append(t)
    cap = req.budget.max_pages
    if len(unique) > cap:
        ctx.warn(f'page budget reached, {_plural(len(unique) - cap, "page")} skipped')
    return unique[:cap]


async def _fetch(
    targets: list[_Target], req: DossierRequest, ctx: JobContext, deps: Deps
) -> tuple[list[PageRecord], list[Material]]:
    slots = asyncio.Semaphore(MAX_CONCURRENT_CRAWLS)

    async def one(url: str) -> Page | None:
        async with slots:
            return await asyncio.wait_for(
                deps.fetch_page(url, max_chars=_page_chars(req), timeout_s=deps.page_timeout_s),
                deps.page_timeout_s * PAGE_GUARD_FACTOR,
            )

    results = await asyncio.gather(*(one(t.url) for t in targets), return_exceptions=True)
    pages: list[PageRecord] = []
    materials: list[Material] = []
    failed = 0
    for t, res in zip(targets, results):
        if isinstance(res, asyncio.CancelledError):
            raise res
        if isinstance(res, BaseException):
            ctx.warn(f'page fetch failed ({type(res).__name__})')
            failed += 1
            continue
        if not isinstance(res, Page) or not (res.text or '').strip():
            failed += 1
            continue
        title = _title(res.title or t.hit_title or res.url)
        text = res.text[: _page_chars(req)]
        kind = 'article' if t.via == 'deep-read' else 'search-page'
        pages.append(PageRecord(url=res.url, title=title, chars=len(text), via=t.via))
        materials.append(Material(res.url, title, text, kind))
    if failed:
        log.warning('item %s: %d of %d pages failed', req.item_id, failed, len(targets))
        ctx.warn(f'{_plural(failed, "page")} could not be read')
    return pages, materials


def _dump_rank(mat: Material, via: str | None) -> tuple[float, int]:
    """Where a text sits in the dump, so a tight budget drops the least central ones first: the
    linked article, the item's own discussion, the readme, releases, issues, then the changelog
    and docs index, then pages the planner or a search added. Within one rank an authoritative
    host (standards bodies, .gov, .edu, encyclopedias) comes before the rest."""
    authority = 0 if is_authority(mat.sourceUrl) else 1
    if mat.kind == 'article':
        return (0 if via is None else 5, authority)
    if mat.kind == 'readme':
        return (2 if mat.sourceUrl.endswith('#readme') else 4.5, authority)
    rank = {'comments': 1, 'release': 3, 'issue': 4, 'search-page': 6}.get(mat.kind, 7)
    return (rank, authority)


def _documents(
    materials: list[Material], pages: list[PageRecord], req: DossierRequest, ctx: JobContext
) -> list[Document]:
    """Every gathered text, whole, in DUMP_ORDER, until `target_chars` runs out."""
    via = {url_key(p.url): p.via for p in pages}
    ordered = sorted(materials, key=lambda mat: _dump_rank(mat, via.get(url_key(mat.sourceUrl))))
    left = req.budget.target_chars
    docs: list[Document] = []
    trimmed = dropped = 0
    for mat in ordered:
        text = mat.text.strip()
        if not text:
            continue
        if len(text) > left:
            if left < MIN_TRIM_CHARS:
                dropped += 1
                continue
            text = text[:left]
            trimmed += 1
        left -= len(text)
        docs.append(
            Document(
                url=mat.sourceUrl,
                title=_title(mat.sourceTitle),
                kind=mat.kind,
                via=via.get(url_key(mat.sourceUrl), 'source'),
                text=text,
            )
        )
    if trimmed or dropped:
        parts = []
        if trimmed:
            parts.append(f'{_plural(trimmed, "document")} cut short')
        if dropped:
            parts.append(f'{_plural(dropped, "document")} left out')
        ctx.warn(f'dump budget of {req.budget.target_chars} chars reached: {", ".join(parts)}')
    return docs


def _digest(materials: list[Material], pages: list[PageRecord]) -> list[Document]:
    via = {url_key(p.url): p.via for p in pages}
    primary = [m for m in materials if m.kind in ('article', 'readme') and m.text.strip()]
    return [
        Document(
            url=m.sourceUrl,
            title=_title(m.sourceTitle),
            kind=m.kind,
            via=via.get(url_key(m.sourceUrl), 'source'),
            text=m.text.strip()[:DIGEST_CHARS],
        )
        for m in primary[:DIGEST_DOCS]
    ]


async def run_pipeline(req: DossierRequest, ctx: JobContext, deps: Deps) -> Dossier:
    item = req.item_id
    settings = deps.settings

    materials: list[Material] = await _soft(
        ctx, item, 'gather', lambda: _gather(req, ctx, deps), []
    )
    if not materials and not req.queries:
        log.info('item %s: no source material, returning an empty dossier', item)
        ctx.warn(EMPTY_WARNING)
        return Dossier()

    if req.queries:
        log.info('item %s: %d explicit queries, planner skipped', item, len(req.queries))
        plan = Plan(questions=[], queries=req.queries, deep_read_urls=[])
    else:
        plan = await _soft(
            ctx,
            item,
            'plan',
            lambda: make_plan(req, materials, ctx, settings=settings, complete=deps.complete),
            Plan(queries=default_queries(req)),
        )
    deep_reads: list[str] = await _soft(
        ctx, item, 'deep-read check', lambda: _deep_reads(plan, req, materials, ctx), []
    )
    searches: list[SearchRecord] = await _soft(
        ctx, item, 'search', lambda: _search(plan, req, materials, ctx, deps), []
    )
    targets: list[_Target] = await _soft(
        ctx, item, 'page selection', lambda: _targets(deep_reads, searches, req, ctx), []
    )
    pages, page_materials = await _soft(
        ctx, item, 'page fetch', lambda: _fetch(targets, req, ctx, deps), ([], [])
    )
    everything = materials + page_materials
    if req.mode == 'dump':
        documents = await _soft(
            ctx, item, 'dump', lambda: _documents(everything, pages, req, ctx), []
        )
        log.info(
            'pipeline for item %s: %d materials, %d searches, %d pages, %d documents (dump)',
            item,
            len(materials),
            len(searches),
            len(pages),
            len(documents),
        )
        return Dossier(plan=plan, searches=searches, pages=pages, documents=documents)

    findings: list[Finding] = await _soft(
        ctx,
        item,
        'extract',
        lambda: extract_findings(
            req,
            everything,
            ctx,
            settings=settings,
            complete=deps.complete,
            description=item_description(req, materials),
        ),
        [],
    )
    chunks = await _soft(
        ctx, item, 'rank', lambda: rank_findings(findings, req.budget.target_chars), []
    )

    log.info(
        'pipeline for item %s: %d materials, %d searches, %d pages, %d findings, %d chunks',
        item,
        len(materials),
        len(searches),
        len(pages),
        len(findings),
        len(chunks),
    )
    documents = await _soft(ctx, item, 'digest', lambda: _digest(everything, pages), [])
    return Dossier(
        plan=plan,
        searches=searches,
        pages=pages,
        findings=findings,
        chunks=chunks,
        documents=documents,
    )
