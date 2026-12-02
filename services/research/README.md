# reelset research service

Python service that turns an item and its mentions into a cited research dossier. FastAPI job
API, SearXNG for search, crawl4ai (headless Chromium) for page fetching, Claude for synthesis.

## Run locally

Verified on macOS with OrbStack (4 GB VM). Run every command from `services/research`.

1. Create `.env` (git-ignored) from `.env.example`. `RESEARCH_TOKEN` and `SEARXNG_SECRET` are
   random values you generate (`openssl rand -hex 16`), `ANTHROPIC_API_KEY` is required,
   `GITHUB_TOKEN` and `RESEARCH_MODEL` are optional.
2. Build: `docker compose build`. The first build takes about 4 minutes and the `research-api`
   image is about 1.8 GB (Python requirements plus Playwright's Chromium and its system
   libraries). Later builds reuse the layer cache unless `requirements.txt` changes.
3. Start: `docker compose up -d`. `research-api` waits until `searxng` is healthy; both have
   healthchecks (`docker compose ps` shows `healthy` after a few seconds).
4. Check: `curl -s http://127.0.0.1:8088/health` returns `{"ok":true,"running":0,"queued":0}`.
5. Request a dossier (the token is read from `.env`, never typed or echoed):

   ```
   TOKEN=$(grep '^RESEARCH_TOKEN=' .env | cut -d= -f2-)
   curl -s -X POST http://127.0.0.1:8088/v1/dossier \
     -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
     -d '{"itemId": "hn-123", "title": "Some story", "kind": "article",
          "canonicalUrl": "https://example.com/post",
          "mentions": [{"id": "123", "source": "hn",
                        "url": "https://news.ycombinator.com/item?id=123",
                        "linkedUrl": "https://example.com/post", "title": "Some story"}],
          "budget": {"maxUsd": 0.15, "maxSearches": 4, "maxPages": 6, "targetChars": 12000}}'
   # -> {"jobId": "..."}; poll until status is done or failed:
   curl -s -H "Authorization: Bearer $TOKEN" http://127.0.0.1:8088/v1/jobs/<jobId>
   ```

   A job with that budget takes about 80 to 90 seconds and costs about $0.01 with the default
   model.

6. Stop: `docker compose down` (images are kept; add `--rmi local` to remove them).

`research-api` listens on `127.0.0.1:8088` only and runs as a non-root user. `searxng` publishes
no port and is reachable only from `research-api` over the compose network. No host path is
mounted into either container: `searxng/settings.yml` is copied into a small derived image at
build time, so run `docker compose build searxng` after editing it. `SEARXNG_SECRET` from `.env`
overrides the placeholder `secret_key` in that file. The SearXNG base image is pinned to a dated
tag; bump it deliberately and re-check that it boots and answers JSON searches.

The container runs `python -m research.main`, which starts uvicorn inside the container on
`0.0.0.0:$PORT` (default port 8088) with the real pipeline. `JOB_TIMEOUT_S` (default 600) caps
one job; a timed-out job ends `failed` with error `timeout`.

## Dossier chunks

Each chunk in `dossier.chunks` carries `label`, `text`, `sourceUrl`, `sourceTitle` and
`excerpt`. Only `excerpt` is verified: it is a verbatim quote that the extractor checked against
the source text. `text` is the model's paraphrase of that quote and can add details the excerpt
does not contain, so treat it as unverified and review it against the excerpt before using it as
fact.

## Tests

```
python -m venv .venv && .venv/bin/pip install -r requirements-dev.txt
.venv/bin/python -m pytest -q
```

All external HTTP is mocked; no network, browser or Docker is needed.

## Security

The URL guard in code (`research/safety.py`, `assert_public_url`) is defence in depth only. It
runs on the input URL and on the final URL after redirects. Inside Chromium
(`research/crawl.py`, `install_guard`, Playwright request routing) it also aborts, before they
leave the container, requests to a non-public or non-http(s) target made as top-level
navigations, subresources, `fetch`/XHR, iframes, popups and page-level websockets; only the
host is logged.

What the in-browser guard does NOT see (a container probe in Task 7b confirmed the first two):

- redirect hops: a public URL that answers 302 to a private address is followed by Chromium
  without consulting the guard (Playwright never routes redirects), for images, `fetch` and
  navigations alike;
- websockets opened from web workers (only page-level websockets are routed);
- WebRTC traffic;
- DNS rebinding between the guard's lookup and Chromium's own;
- service-worker requests (not verified either way).

So a hostile page can still make blind requests to private addresses. The guard is not a
boundary. Before this service fetches real URLs anywhere except the local spike, one of these
is REQUIRED:

- a filtering forward proxy (for example smokescreen or squid) that refuses private targets,
  with Chromium started with `--proxy-server=<proxy>`, `--proxy-bypass-list=<-loopback>` (so
  loopback also goes through the proxy) and
  `--force-webrtc-ip-handling-policy=disable_non_proxied_udp`;
- or a container egress rule that blocks:
  - RFC1918 private ranges (10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16)
  - link-local 169.254.0.0/16 (cloud metadata endpoints)
  - carrier-grade NAT 100.64.0.0/10
  - host loopback (127.0.0.0/8, ::1, and the host gateway address)

Secrets (`RESEARCH_TOKEN`, `ANTHROPIC_API_KEY`, `SEARXNG_SECRET`, `GITHUB_TOKEN`) live only in
`.env`; `.env.example` lists names only. Never commit or log them.
