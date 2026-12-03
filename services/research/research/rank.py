import re
from collections import Counter

from research.models import DossierChunk, Finding
from research.search import url_key

PRIORITY = (
    'counterpoint',
    'opinion',
    'number',
    'fact',
    'how-it-works',
    'quote',
    'context',
    'visual',
)
PER_SOURCE = 4
# a thin dossier may take more than PER_SOURCE chunks from one page, but only up to this many
MIN_CHUNKS = 8
MAX_CHUNKS = 20

_WS = re.compile(r'\s+')
_ORDER = {label: i for i, label in enumerate(PRIORITY)}


def _norm(text: str) -> str:
    return _WS.sub(' ', text).strip().casefold()


def rank_findings(findings: list[Finding], target_chars: int) -> list[DossierChunk]:
    seen: set[str] = set()
    unique: list[Finding] = []
    for f in findings:
        key = _norm(f.text)
        if key and key not in seen:
            seen.add(key)
            unique.append(f)
    ordered = sorted(unique, key=lambda f: _ORDER.get(f.label, len(PRIORITY)))

    first: list[Finding] = []
    overflow: list[Finding] = []
    per_source: Counter[str] = Counter()
    for f in ordered:
        source = url_key(f.source_url)
        if per_source[source] < PER_SOURCE:
            per_source[source] += 1
            first.append(f)
        else:
            overflow.append(f)

    chunks: list[DossierChunk] = []
    used = 0
    for f, limit in [(f, MAX_CHUNKS) for f in first] + [(f, MIN_CHUNKS) for f in overflow]:
        if len(chunks) >= limit or used + len(f.text) > target_chars:
            continue
        used += len(f.text)
        chunks.append(
            DossierChunk(
                label=f.label,
                text=f.text,
                source_url=f.source_url,
                source_title=f.source_title,
                excerpt=f.excerpt,
            )
        )
    return chunks
