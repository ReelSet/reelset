import logging
import os
import sys

import uvicorn

from research import llm
from research.adapters import gather
from research.app import create_app
from research.config import Settings
from research.crawl import fetch_page
from research.jobs import JobContext, RunFn
from research.models import Dossier, DossierRequest
from research.pipeline import Deps, run_pipeline
from research.search import search

log = logging.getLogger('research.main')

DEFAULT_PORT = 8088
# inside the container; compose publishes the port on 127.0.0.1 only
HOST = '0.0.0.0'

_RECORD_FIELDS = set(vars(logging.LogRecord('', 0, '', 0, '', None, None))) | {
    'message',
    'asctime',
}


class LogFormatter(logging.Formatter):
    """One line per record, with any `extra=` fields appended as key=value."""

    def __init__(self) -> None:
        super().__init__('%(asctime)s %(levelname)s %(name)s %(message)s')

    def format(self, record: logging.LogRecord) -> str:
        line = super().format(record)
        extras = [
            f'{key}={value}' for key, value in vars(record).items() if key not in _RECORD_FIELDS
        ]
        if extras:
            line = f'{line} {" ".join(extras)}'
        return line.replace('\r', '\\r').replace('\n', '\\n')


def configure_logging() -> None:
    handler = logging.StreamHandler(sys.stderr)
    handler.setFormatter(LogFormatter())
    root = logging.getLogger()
    root.handlers = [handler]
    root.setLevel(logging.INFO)


def build_deps(settings: Settings) -> Deps:
    return Deps(
        settings=settings,
        gather=gather,
        search=search,
        fetch_page=fetch_page,
        complete=llm.complete,
    )


def build_run(settings: Settings) -> RunFn:
    deps = build_deps(settings)

    async def run(req: DossierRequest, ctx: JobContext) -> Dossier:
        return await run_pipeline(req, ctx, deps)

    return run


def _port() -> int:
    raw = os.environ.get('PORT', '')
    return int(raw) if raw.isdigit() and 0 < int(raw) < 65536 else DEFAULT_PORT


def main() -> None:
    configure_logging()
    settings = Settings.from_env()
    if not settings.research_token:
        log.warning('RESEARCH_TOKEN is empty: every authenticated request will be rejected')
    app = create_app(build_run(settings), settings)
    uvicorn.run(app, host=HOST, port=_port(), log_config=None)


if __name__ == '__main__':
    main()
