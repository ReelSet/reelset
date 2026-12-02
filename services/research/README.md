# reelset research service

Python service that turns an item and its mentions into a cited research dossier. FastAPI job
API, SearXNG for search, crawl4ai (headless Chromium) for page fetching, Claude for synthesis.

## Run

```
cp .env.example .env   # fill in the values; .env is git-ignored
docker compose up --build
```

`research-api` listens on `127.0.0.1:8088` only. `searxng` publishes no port and is reachable
only from `research-api` over the compose network. The only host mount is the read-only
`searxng/settings.yml`.

The first `docker compose build` is slow (several minutes) and the image is large: it installs
the Python requirements, a Chromium browser and its system libraries
(`playwright install --with-deps chromium`, then `crawl4ai-setup`). Later builds reuse the layer
cache unless `requirements.txt` changes. The container runs `python -m research.main`, which
starts uvicorn on `0.0.0.0:$PORT` (default 8088) inside the container with the real pipeline.
`JOB_TIMEOUT_S` (default 600) caps one job; a timed-out job ends `failed` with error `timeout`.

## Tests

```
python -m venv .venv && .venv/bin/pip install -r requirements-dev.txt
.venv/bin/python -m pytest -q
```

All external HTTP is mocked; no network, browser or Docker is needed.

## Security

The URL guard in code (`research/safety.py`, `assert_public_url`) is defence in depth only. It
cannot stop Chromium following redirects, loading subresources itself, or DNS rebinding between
the check and the fetch.

Before this service fetches real URLs anywhere except the local spike, the container network
MUST have an egress rule that blocks:

- RFC1918 private ranges (10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16)
- link-local 169.254.0.0/16 (cloud metadata endpoints)
- carrier-grade NAT 100.64.0.0/10
- host loopback (127.0.0.0/8, ::1, and the host gateway address)

Secrets (`RESEARCH_TOKEN`, `ANTHROPIC_API_KEY`, `SEARXNG_SECRET`, `GITHUB_TOKEN`) live only in
`.env`; `.env.example` lists names only. Never commit or log them.
