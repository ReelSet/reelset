import logging

from fastapi import FastAPI

from research import adapters, crawl, llm, main, search
from research.config import Settings


def run_main(monkeypatch, env: dict[str, str]) -> dict:
    for key in ('RESEARCH_TOKEN', 'ANTHROPIC_API_KEY', 'PORT', 'HOST'):
        monkeypatch.delenv(key, raising=False)
    for key, value in env.items():
        monkeypatch.setenv(key, value)
    seen: dict = {}
    monkeypatch.setattr(main, 'configure_logging', lambda: seen.setdefault('logging', True))
    monkeypatch.setattr(main.uvicorn, 'run', lambda app, **kw: seen.update(app=app, **kw))
    main.main()
    return seen


def test_main_starts_uvicorn_with_real_app(monkeypatch, caplog):
    with caplog.at_level(logging.WARNING, logger='research.main'):
        seen = run_main(monkeypatch, {'RESEARCH_TOKEN': 'tok', 'PORT': '9123'})
    assert seen['logging'] is True
    assert isinstance(seen['app'], FastAPI)
    assert (seen['host'], seen['port']) == ('0.0.0.0', 9123)
    assert seen['log_config'] is None
    assert 'RESEARCH_TOKEN' not in caplog.text
    assert not hasattr(main, 'app')


def test_main_defaults_port_and_warns_on_empty_token(monkeypatch, caplog):
    with caplog.at_level(logging.WARNING, logger='research.main'):
        seen = run_main(monkeypatch, {'PORT': 'not-a-port'})
    assert seen['port'] == 8088
    assert 'RESEARCH_TOKEN is empty' in caplog.text


def test_build_deps_binds_real_dependencies():
    settings = Settings(anthropic_api_key='sk-test-key')
    deps = main.build_deps(settings)
    assert deps.settings is settings
    assert deps.gather is adapters.gather
    assert deps.search is search.search
    assert deps.fetch_page is crawl.fetch_page
    assert deps.complete is llm.complete


def test_log_format_renders_extra_fields():
    fmt = main.LogFormatter()
    record = logging.LogRecord('research.x', logging.INFO, __file__, 1, 'got %d pages', (3,), None)
    record.mention = 'm1'
    record.host = 'evil\nINJECTED line'
    line = fmt.format(record)
    assert 'INFO research.x got 3 pages' in line
    assert 'mention=m1' in line
    assert '\n' not in line
