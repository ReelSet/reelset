import re
from urllib.parse import unquote, urlsplit

from research.adapters.github import repo_of_url
from research.models import DossierRequest

# social and Q&A sites: login walls, reposts and engagement bait rather than coverage
DENIED_DOMAINS = (
    'linkedin.com',
    'x.com',
    'twitter.com',
    'facebook.com',
    'instagram.com',
    'tiktok.com',
    'quora.com',
)
_PINTEREST = re.compile(r'(?:^|\.)pinterest(?:\.[a-z]{2,3}){1,2}$')

MIN_TOKEN_CHARS = 4
MIN_REPO_NAME_CHARS = 3
MAX_TITLE_CHARS = 200

# words that say nothing about which item a page is about
STOPWORDS = frozenset(
    '''
    show tell launch launched launching introducing announcing release released version
    with from that this your what about into using used uses than then them they their there
    these those which where when will would could should have does done been being also only
    some other more most much many very just like make made makes over under after before
    while again here every each into without within through between because really thing things
    people year years today week first best better fast faster easy simple small large great
    good free open source code coding software language languages programming program programs
    developer developers library libraries framework frameworks tool tools project projects
    built build building write written writing agent agents model models data based server
    guide tutorial review reviews post posts video paper article blog news github reddit
    optimized optimised designed design system systems repo repos repository repositories
    '''.split()
)

_WORD = re.compile(r'[a-z0-9]+')
_WS = re.compile(r'\s+')


def _host(url: str) -> str:
    try:
        host = urlsplit(url.strip()).hostname or ''
    except ValueError:
        return ''
    return host.lower().rstrip('.')


def is_denied(url: str) -> bool:
    host = _host(url or '')
    if not host:
        return False
    if any(host == d or host.endswith(f'.{d}') for d in DENIED_DOMAINS):
        return True
    return bool(_PINTEREST.search(host))


def repo_name(req: DossierRequest) -> str:
    """The repo name without its owner, for repo items."""
    found = repo_of_url(req.canonical_url)
    if found:
        return found[1]
    title = _WS.sub(' ', req.title or '').strip()[:MAX_TITLE_CHARS]
    if req.kind == 'repo' and '/' in title:
        return title.rsplit('/', 1)[1].strip()
    return ''


def item_tokens(req: DossierRequest) -> set[str]:
    # an item's own title can be a terse page title ("Moratorium"), so the mention titles
    # ("Knuth: Moratorium on Error Reports") count too
    titles = [req.title or '', *(m.title or '' for m in req.mentions)]
    tokens = {
        w
        for t in titles
        for w in _WORD.findall(t.lower()[:MAX_TITLE_CHARS])
        if len(w) >= MIN_TOKEN_CHARS and not w.isdigit() and w not in STOPWORDS
    }
    name = repo_name(req).lower()
    if len(name) >= MIN_REPO_NAME_CHARS:
        tokens.add(name)
    return tokens


def on_topic(tokens: set[str], *texts: str) -> bool:
    """True when any item token starts a word in the texts; True when there are no tokens."""
    if not tokens:
        return True
    hay = ' '.join(unquote(t or '') for t in texts).lower()
    return any(re.search(r'(?<![a-z0-9])' + re.escape(t), hay) for t in tokens)
