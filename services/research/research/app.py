import hmac
import logging
from contextlib import asynccontextmanager

from fastapi import Depends, FastAPI, Header, HTTPException
from fastapi.responses import JSONResponse

from .config import Settings
from .jobs import BusyError, JobRunner, RunFn
from .models import DossierRequest

log = logging.getLogger('research.app')


def is_authorized(token: str, header: str | None) -> bool:
    if not token:
        return False
    return hmac.compare_digest((header or '').encode(), f'Bearer {token}'.encode())


def create_app(run: RunFn, settings: Settings | None = None) -> FastAPI:
    settings = settings or Settings.from_env()
    runner = JobRunner(run, settings.max_running, settings.secrets, settings.job_timeout_s)

    @asynccontextmanager
    async def lifespan(_app: FastAPI):
        yield
        await runner.shutdown()

    app = FastAPI(title='reelset research', lifespan=lifespan)
    app.state.runner = runner

    def require_auth(authorization: str | None = Header(default=None)) -> None:
        if not is_authorized(settings.research_token, authorization):
            log.warning('unauthorized request')
            raise HTTPException(status_code=401, detail='unauthorized')

    @app.get('/health')
    async def health():
        return {'ok': True, 'running': runner.running(), 'queued': runner.queued()}

    @app.post('/v1/dossier', status_code=202, dependencies=[Depends(require_auth)])
    async def submit(req: DossierRequest):
        try:
            job_id = runner.submit(req)
        except BusyError:
            return JSONResponse({'error': 'busy'}, status_code=429)
        return {'jobId': job_id}

    @app.get('/v1/jobs/{job_id}', dependencies=[Depends(require_auth)])
    async def get_job(job_id: str):
        job = runner.get(job_id)
        if job is None:
            raise HTTPException(status_code=404, detail='not found')
        return JSONResponse(job.model_dump(by_alias=True, mode='json'))

    return app
