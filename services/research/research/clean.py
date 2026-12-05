import re

_IMAGE = re.compile(r'!\[[^\]]*\]\([^)]*\)')
_LINK = re.compile(r'\[([^\]]*)\]\([^)]*\)')
_EMPTY_BRACKETS = re.compile(r'\[\s*\]')
_BARE_URL = re.compile(r'^\s*[*\-+]?\s*<?https?://\S+>?\s*$')
_BULLET = re.compile(r'^\s*(?:[*\-+]|\d+[.)])\s+')
_FENCE = re.compile(r'^\s*(```|~~~)')
_INNER_SPACES = re.compile(r'(?<=\S)[ \t]{2,}(?=\S)')
_SENTENCE_END = ('.', '!', '?', ':', ';', '”', '"', ')', '。', '！', '？', '：', '；')

# a link-only line this short, with no sentence punctuation, is a menu item or a share button
SHORT_LINE_CHARS = 40
SHORT_LINE_WORDS = 5


def _is_menu_link(raw: str, text: str) -> bool:
    """A short line that was made of links: its text means nothing without the link target."""
    if '](' not in raw:
        return False
    label = _BULLET.sub('', text).strip()
    return (
        len(label) < SHORT_LINE_CHARS
        and len(label.split()) <= SHORT_LINE_WORDS
        and not label.endswith(_SENTENCE_END)
    )


def clean_markdown(markdown: str) -> str:
    """Page markdown without its chrome: no images, no link targets, no link-only menu lines, no
    bare URL lines, no line repeated right after itself. Code blocks are kept exactly, and every
    other line keeps its words, numbers, list markers, indentation and table rows."""
    out: list[str] = []
    in_code = False
    for raw in markdown.splitlines():
        if _FENCE.match(raw):
            in_code = not in_code
            out.append(raw.rstrip())
            continue
        if in_code:
            out.append(raw.rstrip())
            continue
        text = _EMPTY_BRACKETS.sub('', _LINK.sub(r'\1', _IMAGE.sub('', raw)))
        if _BARE_URL.match(text) or _is_menu_link(raw, text):
            continue
        line = _INNER_SPACES.sub(' ', text).rstrip()
        if out and out[-1] == line:
            continue
        out.append(line)
    return '\n'.join(out).strip()
