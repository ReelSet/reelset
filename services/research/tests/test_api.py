import asyncio

import pytest

from research.models import Dossier, DossierChunk, DossierRequest
from research.jobs import JobContext

from .conftest import AUTH, request_body


async def wait_for(client, job_id, status, tries=200):
    for _ in range(tries):
        body = (await client.get(f'/v1/jobs/{job_id}', headers=AUTH)).json()
        if body['status'] == status:
            return body
        await asyncio.sleep(0.01)
    raise AssertionError(f'job never reached {status}: {body}')


async def test_health_needs_no_auth(make_client):
    r = await make_client().get('/health')
    assert r.status_code == 200
    assert r.json() == {'ok': True, 'running': 0, 'queued': 0}


async def test_dossier_requires_bearer(make_client):
    client = make_client()
    assert (await client.post('/v1/dossier', json=request_body())).status_code == 401
    bad = {'Authorization': 'Bearer nope'}
    assert (await client.post('/v1/dossier', json=request_body(), headers=bad)).status_code == 401
    assert (await client.get('/v1/jobs/abc')).status_code == 401


async def test_empty_server_token_rejects_everything(make_client):
    client = make_client(research_token='')
    r = await client.post('/v1/dossier', json=request_body(), headers={'Authorization': 'Bearer '})
    assert r.status_code == 401


async def test_submit_then_poll_done(make_client):
    client = make_client()
    r = await client.post('/v1/dossier', json=request_body(), headers=AUTH)
    assert r.status_code == 202
    job = await wait_for(client, r.json()['jobId'], 'done')
    assert job['dossier']['chunks'] == []
    assert job['error'] is None
    assert job['startedAt'] is not None and job['finishedAt'] is not None
    assert set(job) == {
        'jobId', 'status', 'startedAt', 'finishedAt', 'costUsd', 'warnings', 'dossier', 'error',
    }


async def test_request_defaults_and_cost_and_warnings(make_client):
    seen = {}

    async def run(req: DossierRequest, ctx: JobContext) -> Dossier:
        ctx.add_cost(0.01)
        ctx.add_cost(0.02)
        ctx.warn('searxng slow')
        seen['spent'] = ctx.spent_usd
        seen['budget'] = req.budget
        seen['item'] = req.item_id
        return Dossier(
            chunks=[DossierChunk(label='L', text='t', source_url='u', source_title='s')]
        )

    client = make_client(run)
    r = await client.post('/v1/dossier', json=request_body(), headers=AUTH)
    job = await wait_for(client, r.json()['jobId'], 'done')
    assert job['costUsd'] == pytest.approx(0.03)
    assert job['warnings'] == ['searxng slow']
    assert job['dossier']['chunks'][0]['sourceUrl'] == 'u'
    assert seen['spent'] == pytest.approx(0.03)
    assert seen['item'] == 'item-1'
    assert (seen['budget'].max_usd, seen['budget'].max_searches) == (0.15, 4)
    assert (seen['budget'].max_pages, seen['budget'].target_chars) == (8, 12000)


async def test_invalid_source_or_kind_rejected(make_client):
    client = make_client()
    body = request_body()
    body['mentions'][0]['source'] = 'twitter'
    assert (await client.post('/v1/dossier', json=body, headers=AUTH)).status_code == 422
    assert (
        await client.post('/v1/dossier', json=request_body(kind='podcast'), headers=AUTH)
    ).status_code == 422


async def test_run_exception_marks_failed_with_error_text_but_no_secret(make_client):
    async def boom(req, ctx):
        raise RuntimeError('x')

    client = make_client(boom)
    r = await client.post('/v1/dossier', json=request_body(), headers=AUTH)
    job = await wait_for(client, r.json()['jobId'], 'failed')
    assert job['error'] == 'x'
    assert job['dossier'] is None

    async def leak(req, ctx):
        raise RuntimeError('auth failed with key sk-test-key and s3cret')

    client = make_client(leak)
    r = await client.post('/v1/dossier', json=request_body(), headers=AUTH)
    job = await wait_for(client, r.json()['jobId'], 'failed')
    assert 'sk-test-key' not in job['error'] and 's3cret' not in job['error']


async def test_busy_returns_429(make_client):
    gate = asyncio.Event()

    async def blocked(req, ctx):
        await gate.wait()
        return Dossier()

    client = make_client(blocked, max_running=1)
    first = await client.post('/v1/dossier', json=request_body(), headers=AUTH)
    second = await client.post('/v1/dossier', json=request_body(), headers=AUTH)
    third = await client.post('/v1/dossier', json=request_body(), headers=AUTH)
    assert first.status_code == 202 and second.status_code == 202
    assert third.status_code == 429
    assert third.json() == {'error': 'busy'}
    assert (await client.get('/health')).json() == {'ok': True, 'running': 1, 'queued': 1}
    gate.set()
    await wait_for(client, second.json()['jobId'], 'done')
    assert (await client.post('/v1/dossier', json=request_body(), headers=AUTH)).status_code == 202


async def test_unknown_job_404(make_client):
    r = await make_client().get('/v1/jobs/nope', headers=AUTH)
    assert r.status_code == 404
