from dataclasses import dataclass
from typing import Literal

MaterialKind = Literal['comments', 'article', 'readme', 'issue', 'release', 'search-page']

MAX_MATERIAL_CHARS = 8000


@dataclass
class Material:
    sourceUrl: str
    sourceTitle: str
    text: str
    kind: MaterialKind
