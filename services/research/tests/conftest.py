import httpx
import pytest

from research.config import Settings
from research.jobs import JobContext
from research.models import Dossier, DossierRequest

TOKEN = 's3cret'
AUTH = {'Authorization': f'Bearer {TOKEN}'}


def make_settings(**over) -> Settings:
    base = {'research_token': TOKEN, 'anthropic_api_key': 'sk-test-key', 'max_running': 1}
    return Settings(**{**base, **over})


def request_body(**over) -> dict:
    body = {
        'itemId': 'item-1',
        'title': 'A repo',
        'kind': 'repo',
        'canonicalUrl': 'https://github.com/a/b',
        'mentions': [
            {
                'id': 'm1',
                'source': 'github',
                'url': 'https://github.com/a/b',
                'linkedUrl': None,
                'title': 'a/b',
                'body': None,
                'extraTexts': [],
                'score': None,
                'numComments': None,
            }
        ],
        'budget': {},
    }
    return {**body, **over}


async def empty_run(req: DossierRequest, ctx: JobContext) -> Dossier:
    return Dossier()


@pytest.fixture
def make_client():
    from research.app import create_app

    clients = []

    def build(run=empty_run, **settings_over):
        app = create_app(run, make_settings(**settings_over))
        client = httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url='http://test'
        )
        clients.append(client)
        return client

    yield build
