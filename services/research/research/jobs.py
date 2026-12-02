import asyncio
import logging
import time
import traceback
import uuid
from collections import deque
from collections.abc import Awaitable, Callable

from .config import JOB_TIMEOUT_S, MAX_FINISHED_JOBS
from .models import Dossier, DossierRequest, Job

log = logging.getLogger('research.jobs')

RunFn = Callable[[DossierRequest, 'JobContext'], Awaitable[Dossier]]


class BusyError(Exception):
    pass


class JobContext:
    def __init__(self, job: Job, redact: Callable[[str], str] | None = None):
        self._job = job
        self._spent = 0.0
        self._redact = redact or (lambda text: text)

    @property
    def spent_usd(self) -> float:
        return self._spent

    def add_cost(self, usd: float) -> None:
        if usd > 0:
            self._spent += usd
            self._job.cost_usd = self._spent

    def warn(self, msg: str) -> None:
        msg = self._redact(msg)
        if msg in self._job.warnings:
            return
        self._job.warnings.append(msg)
        log.warning('job %s: %s', self._job.job_id, msg)


class JobRunner:
    def __init__(
        self,
        run: RunFn,
        max_running: int = 1,
        secrets: list[str] | None = None,
        timeout_s: float = JOB_TIMEOUT_S,
    ):
        self._run = run
        self._max_running = max(1, max_running)
        self._timeout_s = timeout_s
        self._secrets = [s for s in (secrets or []) if s]
        self._jobs: dict[str, Job] = {}
        self._pending: deque[tuple[Job, DossierRequest]] = deque()
        self._tasks: dict[str, asyncio.Task] = {}
        self._finished: deque[str] = deque()
        self._closed = False

    def running(self) -> int:
        return len(self._tasks)

    def queued(self) -> int:
        return len(self._pending)

    def get(self, job_id: str) -> Job | None:
        return self._jobs.get(job_id)

    def submit(self, req: DossierRequest) -> str:
        if self.running() >= self._max_running and self.queued() >= self._max_running:
            raise BusyError()
        job = Job(job_id=uuid.uuid4().hex)
        self._jobs[job.job_id] = job
        self._pending.append((job, req))
        log.info('job %s queued (item %s)', job.job_id, req.item_id)
        self._pump()
        return job.job_id

    def _pump(self) -> None:
        while not self._closed and self._pending and self.running() < self._max_running:
            job, req = self._pending.popleft()
            job.status = 'running'
            job.started_at = time.time()
            self._tasks[job.job_id] = asyncio.create_task(self._execute(job, req))

    def _redact(self, text: str) -> str:
        for secret in self._secrets:
            text = text.replace(secret, '[redacted]')
        return text

    async def _execute(self, job: Job, req: DossierRequest) -> None:
        try:
            ctx = JobContext(job, self._redact)
            job.dossier = await asyncio.wait_for(self._run(req, ctx), self._timeout_s)
            job.status = 'done'
            log.info('job %s done (cost %.4f)', job.job_id, job.cost_usd)
        except asyncio.CancelledError:
            job.status = 'failed'
            job.error = 'cancelled'
            raise
        except TimeoutError:
            job.status = 'failed'
            job.error = 'timeout'
            log.error('job %s timed out after %ss', job.job_id, self._timeout_s)
        except Exception as err:
            job.status = 'failed'
            job.error = self._redact(str(err) or type(err).__name__)
            trace = self._redact(''.join(traceback.format_exception(err)))
            log.error('job %s failed: %s\n%s', job.job_id, type(err).__name__, trace)
        finally:
            job.finished_at = time.time()
            self._tasks.pop(job.job_id, None)
            self._finished.append(job.job_id)
            while len(self._finished) > MAX_FINISHED_JOBS:
                self._jobs.pop(self._finished.popleft(), None)
            self._pump()

    async def shutdown(self) -> None:
        self._closed = True
        tasks = list(self._tasks.values())
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)
