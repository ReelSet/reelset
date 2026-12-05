from typing import Annotated, Literal

from pydantic import BaseModel, ConfigDict, Field, field_validator
from pydantic.alias_generators import to_camel

from .config import (
    DEFAULT_MAX_PAGES,
    DEFAULT_MAX_SEARCHES,
    DEFAULT_MAX_USD,
    DEFAULT_TARGET_CHARS,
    MAX_BUDGET_USD,
    MAX_EXTRA_TEXTS,
    MAX_QUERY_CHARS,
    MAX_REQUEST_QUERIES,
    MAX_PAGES_CEILING,
    MAX_REQUEST_MENTIONS,
    MAX_SEARCHES_CEILING,
    MAX_TARGET_CHARS,
    MAX_TEXT_CHARS,
    MIN_TARGET_CHARS,
)

Kind = Literal['article', 'repo', 'discussion', 'video', 'paper']
Source = Literal['hn', 'github', 'news', 'reddit', 'youtube', 'papers']
Mode = Literal['dump', 'hybrid']
JobStatus = Literal['queued', 'running', 'done', 'failed']


class Camel(BaseModel):
    model_config = ConfigDict(alias_generator=to_camel, populate_by_name=True)


Text = Annotated[str, Field(max_length=MAX_TEXT_CHARS)]


class Budget(Camel):
    max_usd: float = Field(DEFAULT_MAX_USD, gt=0, le=MAX_BUDGET_USD, allow_inf_nan=False)
    max_searches: int = Field(DEFAULT_MAX_SEARCHES, ge=0, le=MAX_SEARCHES_CEILING)
    max_pages: int = Field(DEFAULT_MAX_PAGES, ge=0, le=MAX_PAGES_CEILING)
    target_chars: int = Field(DEFAULT_TARGET_CHARS, ge=MIN_TARGET_CHARS, le=MAX_TARGET_CHARS)


class MentionIn(Camel):
    id: str
    source: Source
    url: str
    linked_url: str | None = None
    title: Text
    body: Text | None = None
    extra_texts: list[Text] = Field(default_factory=list, max_length=MAX_EXTRA_TEXTS)
    score: int | None = None
    num_comments: int | None = None


class DossierRequest(Camel):
    item_id: str
    title: Text
    kind: Kind
    canonical_url: str
    mentions: list[MentionIn] = Field(default_factory=list, max_length=MAX_REQUEST_MENTIONS)
    mode: Mode = 'hybrid'
    budget: Budget = Field(default_factory=Budget)
    queries: list[str] = Field(default_factory=list, max_length=MAX_REQUEST_QUERIES)

    @field_validator('queries')
    @classmethod
    def _clean_queries(cls, value: list[str]) -> list[str]:
        seen: set[str] = set()
        out: list[str] = []
        for raw in value:
            q = raw.strip()
            if not q:
                continue
            if len(q) > MAX_QUERY_CHARS:
                raise ValueError(f'query longer than {MAX_QUERY_CHARS} characters')
            if q.lower() in seen:
                continue
            seen.add(q.lower())
            out.append(q)
        return out


class Plan(Camel):
    questions: list[str] = Field(default_factory=list)
    queries: list[str] = Field(default_factory=list)
    deep_read_urls: list[str] = Field(default_factory=list)


class SearchHit(Camel):
    title: str
    url: str
    snippet: str


class SearchRecord(Camel):
    query: str
    hits: list[SearchHit] = Field(default_factory=list)


class PageRecord(Camel):
    url: str
    title: str
    chars: int
    via: str


class Finding(Camel):
    label: str
    text: str
    source_url: str
    source_title: str
    excerpt: str


class DossierChunk(Camel):
    label: str
    # the model's paraphrase; only `excerpt` is checked verbatim against the source
    text: str
    source_url: str
    source_title: str
    excerpt: str


class Document(Camel):
    url: str
    title: str
    kind: str
    via: str
    text: str


class Dossier(Camel):
    plan: Plan = Field(default_factory=Plan)
    searches: list[SearchRecord] = Field(default_factory=list)
    pages: list[PageRecord] = Field(default_factory=list)
    findings: list[Finding] = Field(default_factory=list)
    chunks: list[DossierChunk] = Field(default_factory=list)
    documents: list[Document] = Field(default_factory=list)


class Job(Camel):
    job_id: str
    status: JobStatus = 'queued'
    started_at: float | None = None
    finished_at: float | None = None
    cost_usd: float = 0.0
    warnings: list[str] = Field(default_factory=list)
    dossier: Dossier | None = None
    error: str | None = None
