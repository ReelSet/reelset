# reelset research service

Python service that turns an item and its mentions into a cited research dossier. FastAPI job
API, SearXNG for search, crawl4ai (headless Chromium) for page fetching, Claude for synthesis.

## Run locally

Verified on macOS with OrbStack (4 GB VM). Run every command from `services/research`.

1. Create `.env` (git-ignored) from `.env.example`. `RESEARCH_TOKEN` and `SEARXNG_SECRET` are
   random values you generate (`openssl rand -hex 16`), `ANTHROPIC_API_KEY` is required (the
   same key the rest of the repo calls `CLAUDE_API_KEY` in `.env.local`), `GITHUB_TOKEN` and
   `RESEARCH_MODEL` are optional.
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

   A job with that budget takes about 80 to 150 seconds and costs about $0.01 to $0.03 with the
   default model (`claude-haiku-5-5`).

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

## Run from the Lab

The Lab (`npm --prefix lab run start`, http://127.0.0.1:4317) calls this service through its
`research.dossier` stage.

1. Set up `services/research/.env` as above, and put the same `RESEARCH_TOKEN` value in the
   repo root `.env.local` (git-ignored), which is where the Lab reads its keys. Copy it with a
   pipe, never by printing it:
   `grep '^RESEARCH_TOKEN=' services/research/.env >> .env.local`.
2. From the repo root: `npm --prefix lab run research:up` (also `research:down` and
   `research:logs`; they run `docker compose -f ../services/research/docker-compose.yml`).
3. Wait for `curl -s http://127.0.0.1:8088/health` to answer `{"ok":true,...}`.
4. In the Lab, open graph `research-ab` and follow the protocol below.
5. `npm --prefix lab run research:down` when you are done.

## Dossier chunks

Each chunk in `dossier.chunks` carries `label`, `text`, `sourceUrl`, `sourceTitle` and
`excerpt`. Only `excerpt` is verified: it is a verbatim quote that the extractor checked against
the source text. `text` is the model's paraphrase of that quote and can add details the excerpt
does not contain, so treat it as unverified and review it against the excerpt before using it as
fact.

## Phase 1 A/B protocol

The question: does a script written with the research dossier beat the script written from the
old evidence alone? Judge it blind, per source kind, before anything ships to prod.

Graph `research-ab` in the Lab runs one item down two branches: A is `evidence` + `images` to
`script_a`; B is `evidence` to `research` to `script_b`. `compare` shows the two narrations
blind as X and Y. Both script nodes use the same model, so only the evidence differs.

1. Start the service and the Lab (see "Run from the Lab").
2. In the Lab's Prod data panel pick about 20 items for one source kind (for example `github`
   repos, or `hn` stories that link to an article). Prefer items with several mentions and a
   real linked page. Do one kind at a time.
3. Open graph `research-ab`, put the item's id in the `fetch` node (`dbItemId`).
4. Turn Live on for `research`, `script_a` and `script_b`. All nodes ship with Live off. With
   Live off a prod item replays prod's saved script on BOTH sides, so the comparison means
   nothing.
5. Run. Read the blind diff in `compare` (X against Y) out loud and pick a winner on hook,
   pacing, clarity and what you learned. Write the verdict down before you look further.
6. Reveal: open the `compare` node's output JSON. `report.reveal` says which of X and Y is
   `old` (A) and which is `new` (B, with research); `report.scores` has the depth scorecard.
   Record both in the table below.
7. Spot check the B script: for each claim that cites a research chunk, read that chunk's
   verified quote in the `research` node's "Findings" preview. Only the excerpt is verified
   word for word against its page; the statement beside it is the model's paraphrase and is
   not verified. Note any claim its quote does not support.

Decision rule: move on for a source kind only when the research scripts win at least 70% of the
blind pairs for that kind (14 of 20). Below that, change the research step and run the kind
again.

`chunkMode` on the `research` node picks what the script sees: `excerpt` (default, the
verified quote only) or `statement` (the paraphrase plus the quote). To compare the two on an
item you already ran, set `chunkMode`, turn Live OFF on `research` and `script_a` and keep it
on for `script_b`. The research call then replays from the Lab cache at no cost (chunk mode is
not part of the cache key) and only `script_b` is paid again. Live on always makes a new paid
call, it never reads the cache.

Cost, measured on one real run (2026-12-03, GitHub repo item with 3 mentions, every model
`claude-haiku-5-5` at effort `medium`, research budget defaults 0.15 USD, 4 searches, 8 pages):

| Node       | Cost   | Time  | Notes                                        |
| ---------- | ------ | ----- | -------------------------------------------- |
| `research` | $0.024 | 147 s | 2 searches, 6 pages, 29 findings, 5.3k chars |
| `script_a` | $0.014 | 99 s  | 2 Claude calls (one style rewrite)           |
| `script_b` | $0.014 | 99 s  | 2 Claude calls (one style rewrite)           |
| Whole run  | $0.052 | 263 s |                                              |

So a 20-item pass for one kind costs about $1 with Haiku. Each script call is about $0.007
and most of it is output tokens (about 11k per call at effort `medium`); a style rewrite
doubles it, and up to 3 attempts are allowed. With `claude-sonnet-5-5` the script calls cost
about 20 times more (about $0.15 each), so about $0.30 per side per item.

Results (one row per item; verdict is the blind pick, reveal is what X was):

| Date | Kind | Item | Verdict (X/Y/tie) | X was | Winner (old/new) | Unsupported B claims | Notes |
| ---- | ---- | ---- | ----------------- | ----- | ---------------- | -------------------- | ----- |
|      |      |      |                   |       |                  |                      |       |

Tally per kind: new wins / pairs = __ / 20 (gate: 70%).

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
