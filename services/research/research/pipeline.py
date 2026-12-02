import asyncio
import inspect
import logging
from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from typing import Any

from research import llm
from research.adapters.base import MAX_MATERIAL_CHARS, Material
from research.config import Settings
from research.crawl import MAX_CONCURRENT_CRAWLS, Page
from research.extract import extract_findings
from research.jobs import JobContext
from research.models import (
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
from research.search import MAX_HIT_SNIPPET_CHARS, MAX_HIT_TITLE_CHARS, SearchHit, url_key

log = logging.getLogger('research.pipeline')

SEARCH_LIMIT = 8
HITS_PER_QUERY = 3
PAGE_TIMEOUT_S = 20.0
# the outer guard sits a little past the crawler's own timeout so the crawler can report first
PAGE_GUARD_FACTOR = 1.25
MAX_TITLE_CHARS = 200
EMPTY_WARNING = 'no source material gathered, empty dossier'

GatherFn = Callable[[MentionIn, Settings], Awaitable[list[Material]]]
SearchFn = Callable[..., Awaitable[list[SearchHit]]]
FetchFn = Callable[..., Awaitable[Page | None]]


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


def _mention_material(m: MentionIn) -> Material | None:
    texts = [t.strip() for t in (m.body or '', *m.extra_texts) if t and t.strip()]
    if not texts:
        return None
    kind = 'comments' if m.source in ('hn', 'reddit') else 'article'
    return Material(m.url, _title(m.title), '\n\n'.join(texts)[:MAX_MATERIAL_CHARS], kind)


async def _gather(req: DossierRequest, ctx: JobContext, deps: Deps) -> list[Material]:
    out = [mat for m in req.mentions if (mat := _mention_material(m)) is not None]
    results = await asyncio.gather(
        *(deps.gather(m, deps.settings) for m in req.mentions), return_exceptions=True
    )
    for m, res in zip(req.mentions, results):
        if isinstance(res, asyncio.CancelledError):
            raise res
        if isinstance(res, BaseException):
            log.warning(
                'gather failed for item %s mention %s: %s', req.item_id, m.id, type(res).__name__
            )
            ctx.warn(f'gather failed for a {m.source} mention ({type(res).__name__})')
            continue
        out.extend(mat for mat in res if isinstance(mat, Material) and (mat.text or '').strip())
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

    out: list[str] = []
    refused = 0
    for url in plan.deep_read_urls:
        key = url_key(url)
        if key in have:
            continue
        # the planner reads untrusted text, so it may only pick links it was actually shown
        if key not in known and not any(url in text for text in texts):
            refused += 1
            continue
        try:
            out.append(await asyncio.to_thread(assert_public_url, url))
        except Exception:
            refused += 1
    if refused:
        log.warning('item %s: refused %d deep-read urls', req.item_id, refused)
        ctx.warn(f'skipped {_plural(refused, "deep-read url")} (not in sources or not public)')
    return out


async def _search(
    plan: Plan, req: DossierRequest, materials: list[Material], ctx: JobContext, deps: Deps
) -> list[SearchRecord]:
    seen = {url_key(mat.sourceUrl) for mat in materials}
    records: list[SearchRecord] = []
    for query in plan.queries[: req.budget.max_searches]:
        try:
            hits = await deps.search(
                query, limit=SEARCH_LIMIT, base_url=deps.settings.searxng_url
            )
        except Exception as e:
            log.warning('search failed for item %s: %s', req.item_id, type(e).__name__)
            ctx.warn(f'search failed ({type(e).__name__})')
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
    wanted = [_Target(url, 'deep-read') for url in deep_reads]
    tops = [s.hits[:HITS_PER_QUERY] for s in searches]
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
                deps.fetch_page(url, max_chars=MAX_MATERIAL_CHARS, timeout_s=deps.page_timeout_s),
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
        text = res.text[:MAX_MATERIAL_CHARS]
        kind = 'article' if t.via == 'deep-read' else 'search-page'
        pages.append(PageRecord(url=res.url, title=title, chars=len(text), via=t.via))
        materials.append(Material(res.url, title, text, kind))
    if failed:
        log.warning('item %s: %d of %d pages failed', req.item_id, failed, len(targets))
        ctx.warn(f'{_plural(failed, "page")} could not be read')
    return pages, materials


async def run_pipeline(req: DossierRequest, ctx: JobContext, deps: Deps) -> Dossier:
    item = req.item_id
    settings = deps.settings

    materials: list[Material] = await _soft(
        ctx, item, 'gather', lambda: _gather(req, ctx, deps), []
    )
    if not materials:
        log.info('item %s: no source material, returning an empty dossier', item)
        ctx.warn(EMPTY_WARNING)
        return Dossier()

    plan: Plan = await _soft(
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
    findings: list[Finding] = await _soft(
        ctx,
        item,
        'extract',
        lambda: extract_findings(
            req, materials + page_materials, ctx, settings=settings, complete=deps.complete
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
    return Dossier(plan=plan, searches=searches, pages=pages, findings=findings, chunks=chunks)
