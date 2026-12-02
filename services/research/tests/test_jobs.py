import asyncio
import logging

from research.config import JOB_TIMEOUT_S, Settings
from research.jobs import JobContext, JobRunner
from research.models import Dossier, DossierChunk, DossierRequest, Job

from .conftest import request_body


def req() -> DossierRequest:
    return DossierRequest.model_validate(request_body())


async def settle(runner: JobRunner, job_id: str, *statuses: str, tries: int = 300) -> Job:
    for _ in range(tries):
        job = runner.get(job_id)
        if job.status in statuses:
            return job
        await asyncio.sleep(0.01)
    raise AssertionError(f'job stuck in {runner.get(job_id).status}')


async def test_warning_dedupe():
    job = Job(job_id='j')
    ctx = JobContext(job)
    ctx.warn('research budget reached')
    ctx.warn('search failed (ConnectError)')
    ctx.warn('research budget reached')
    assert job.warnings == ['research budget reached', 'search failed (ConnectError)']


async def test_warn_is_redacted_by_runner(caplog):
    async def run(r, ctx):
        ctx.warn('upstream said key sk-test-key and token s3cret were bad')
        ctx.warn('upstream said key [redacted] and token [redacted] were bad')
        return Dossier()

    runner = JobRunner(run, secrets=['sk-test-key', 's3cret'])
    with caplog.at_level(logging.WARNING):
        job = await settle(runner, runner.submit(req()), 'done')
    assert job.warnings == ['upstream said key [redacted] and token [redacted] were bad']
    assert 'sk-test-key' not in caplog.text and 's3cret' not in caplog.text


async def test_job_timeout_fails_without_partial_dossier():
    reached = asyncio.Event()

    async def slow(r, ctx):
        ctx.add_cost(0.01)
        ctx.warn('partial work done')
        reached.set()
        await asyncio.sleep(30)
        chunk = DossierChunk(label='fact', text='t', source_url='u', source_title='s', excerpt='e')
        return Dossier(chunks=[chunk])

    runner = JobRunner(slow, timeout_s=0.05)
    job = await settle(runner, runner.submit(req()), 'failed')
    assert reached.is_set()
    assert job.error == 'timeout'
    assert job.dossier is None
    assert job.cost_usd == 0.01
    assert job.finished_at is not None
    assert runner.running() == 0


async def test_timeout_frees_the_slot_for_the_next_job():
    calls = []

    async def run(r, ctx):
        calls.append(r.item_id)
        if len(calls) == 1:
            await asyncio.sleep(30)
        return Dossier()

    runner = JobRunner(run, max_running=1, timeout_s=0.05)
    first = runner.submit(req())
    second = runner.submit(req())
    assert (await settle(runner, first, 'failed')).error == 'timeout'
    assert (await settle(runner, second, 'done')).dossier == Dossier()


def test_job_timeout_setting():
    assert JOB_TIMEOUT_S == 600
    assert Settings().job_timeout_s == 600
    assert Settings.from_env({}).job_timeout_s == 600
    assert Settings.from_env({'JOB_TIMEOUT_S': '45'}).job_timeout_s == 45
    assert Settings.from_env({'JOB_TIMEOUT_S': 'x'}).job_timeout_s == 600


async def test_shutdown_cancels_running_and_never_starts_queued():
    started: list[str] = []
    gate = asyncio.Event()

    async def run(r, ctx):
        started.append(r.item_id)
        await gate.wait()
        return Dossier()

    runner = JobRunner(run, max_running=1)
    first = runner.submit(req())
    second = runner.submit(DossierRequest.model_validate(request_body(itemId='item-2')))
    await asyncio.sleep(0.01)
    assert started == ['item-1']

    await runner.shutdown()
    await asyncio.sleep(0.01)

    running = runner.get(first)
    assert running.status == 'failed' and running.error == 'cancelled'
    assert running.dossier is None
    assert runner.get(second).status == 'queued'
    assert started == ['item-1']
    assert runner.running() == 0


async def test_failure_logs_redacted_traceback(caplog):
    async def leak(r, ctx):
        raise RuntimeError('auth failed with key sk-test-key and s3cret')

    runner = JobRunner(leak, secrets=['sk-test-key', 's3cret'])
    with caplog.at_level(logging.ERROR, logger='research.jobs'):
        job = await settle(runner, runner.submit(req()), 'failed')
    assert job.error == 'auth failed with key [redacted] and [redacted]'
    assert 'Traceback' in caplog.text and 'RuntimeError' in caplog.text
    assert 'in leak' in caplog.text
    assert 'sk-test-key' not in caplog.text and 's3cret' not in caplog.text
    assert all(r.exc_info is None for r in caplog.records)
