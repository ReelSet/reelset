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

   Measured on four Lab runs (2026-12-03, default model `claude-haiku-5-5`, default budget): a
   job took 34 to 88 seconds and cost $0.005 to $0.016.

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
   pipe, never by printing it. The leading `echo` guards against a last line in `.env.local`
   that has no newline, which would otherwise glue the two lines together:
   `{ echo; grep '^RESEARCH_TOKEN=' services/research/.env; } >> .env.local`.
2. From the repo root: `npm --prefix lab run research:up` (also `research:down` and
   `research:logs`; they run `docker compose -f ../services/research/docker-compose.yml`).
3. Wait for `curl -s http://127.0.0.1:8088/health` to answer `{"ok":true,...}`.
4. In the Lab, open graph `research-ab` and follow the protocol below.
5. `npm --prefix lab run research:down` when you are done.

## Modes: dump (default) and hybrid

`POST /v1/dossier` takes `"mode": "dump" | "hybrid"` (default `hybrid`, so older callers keep their
answer; the Lab sends `dump` unless its Research node is switched). Both gather the same way
(the full HN or Reddit thread, the linked page, the GitHub README, issues and releases, and the
pages found through SearXNG that pass the filters below).

- **dump**: no extraction call. `dossier.documents` holds every gathered text whole, as cleaned
  markdown (no images, no link targets, menu-like and repeated lines removed), listed main
  source first (linked article, the item's own discussion, readme, releases, issues, changelog and docs index, then pages the planner or search added). A document is cut to fit only when at least 2,000 characters of room are left, otherwise it is left out. A page, thread or
  readme may be 40,000 characters (8,000 in hybrid) and the list stops at `budget.targetChars`
  (up to 300,000), cutting the last document and dropping the rest with a warning. A dump job
  costs only the planner call (about $0.0004) and takes about 30 seconds.
- **hybrid**: the extraction described below (`dossier.findings`, `dossier.chunks`) plus
  `dossier.documents` holding the first 5,000 characters of the two main sources.

`POST /v1/dossier` also takes `"queries"` (up to 8 strings of 1 to 200 characters, trimmed and deduplicated): when set, they replace the planner (no model call, no planner cost) and run in order, still capped by `budget.maxSearches`; a request with queries and no mentions searches without source material, and in dump mode documents from authority hosts (`.gov`, `.edu`, nist.gov, wikipedia.org and a few more, see `AUTHORITY_HOSTS`) are listed before others of the same kind.

Page text is cleaned in `research/clean.py` before it is cut, in both modes, so excerpts are
checked against the cleaned text.

SearXNG enables brave, bing, yahoo, startpage, mojeek and qwant besides its defaults. With only
the defaults, a CAPTCHA from DuckDuckGo and a rate limit from Google CSE left every search empty
after a few test runs (`search returned no hits`). The service still warns and carries on when
every engine fails, so a dossier with no search pages usually means a throttled IP.

## Dossier chunks (hybrid mode)

Each chunk in `dossier.chunks` carries `label`, `text`, `sourceUrl`, `sourceTitle` and
`excerpt`. Only `excerpt` is verified: the extractor checked that it appears in the source text,
ignoring case, whitespace and typographic differences (curly against straight quotes, dashes,
non-breaking and other Unicode spaces, zero-width characters); the stored excerpt is the model's
copy, unchanged. `text` is the model's paraphrase of that quote and can add details the excerpt
does not contain, so treat it as unverified and review it against the excerpt before using it as
fact.

## What the pipeline reads and keeps

- Plan and extract calls run `claude-haiku-5-5` with thinking disabled (Sonnet 5.5 and Opus 5.5
  cannot disable it and get effort `low`). With Haiku's default adaptive thinking, thinking took
  about half of each call's output tokens, and it counts against `max_tokens`. Caps: plan 8,000
  tokens, extract 16,000 tokens per batch. Each call logs its `stop_reason` and output token
  count. 429, 529, 5xx and timeouts are retried twice (1 s then 2 s, or the `retry-after` header).
- A truncated plan keeps the queries it got through (`plan truncated, kept N salvaged queries`);
  an unreadable plan falls back to default queries (`plan fell back to default queries`). Fewer
  than 3 queries are topped up from the defaults; repo defaults use the repo name without the
  owner (`<name> review`, `<name> benchmark`, `<name> discussion`).
- Source filter: linked pages, deep reads and search hits on LinkedIn, X/Twitter, Facebook,
  Instagram, TikTok, Pinterest and Quora are skipped. A search hit or deep read is read only when
  its title, snippet or URL contains an item word (the repo name without the owner, and words of
  4 or more letters from the item's and its mentions' titles that are not generic, such as
  "language" or "software"). Skipped
  hits stay in `dossier.searches`; each kind of skip adds one warning with a count. The item's
  own links are exempt from the word check, and an item with no distinctive words lets
  everything through.
- The extractor is told the item's URL and a short description (the first 600 characters of the
  first mention's body, or of the first gathered text) and to report only findings about that
  item; a source about something else gives at most one `context` finding that names the
  comparison.
- Ranking keeps at most 4 chunks per source URL (more only while the dossier has fewer than 8)
  and at most 20 chunks in total, within `targetChars`.
- The Lab caches dossiers under a key that includes `PIPELINE_VERSION` in
  `lab/server/stages/ingest/research.ts`. Bump it whenever this service's output changes, or a
  Live-off run in the Lab replays dossiers the old service produced.

## Phase 1 A/B protocol

The question: does a script written with the research dossier beat the script written from the
old evidence alone? Judge it blind, per source kind, before anything ships to prod. The A/B runs
on `claude-haiku-5-5` (the prod default) for the research step and both scripts.

In the Lab, the Research node's **What the research gives the script** setting picks `dump` (the
default) or `hybrid`. Dump size (default 100,000 chars) and **Script prompt limit** (default
120,000 chars, about 30k tokens; prod's is 28,000 and a value of 28,000 reproduces prod exactly,
40 chunks included) decide how much of it reaches the script. The script stage honours the larger
limit through `evidence.promptLimits`.

A prompt of about 105k chars made claude-haiku-5-5 at effort `medium` spend all 24,000 output
tokens thinking and return no script (`hit max_tokens`); at effort `low` the same prompt worked.
The bundled graph sets both script nodes to effort `low`; keep them equal so the comparison stays
fair.

Graph `research-ab` in the Lab runs one item down two branches: A is `evidence` + `images` to
`script_a` ("Script 1"); B is `evidence` to `research` to `script_b` ("Script 2"). Branch B's
prompt keeps every chunk A's prompt had, in the same order, and the dossier only fills the room
left in prod's prompt budget (40 chunks, 28,000 characters); the `research` node shows "Original
chunks in prompt: N of M" (must be M of M) and "Dossier chunks in prompt: K of L". The scripts
use the same model and the same original chunks, but the model is sampled, so two runs on the
same evidence also differ; step 3 measures that noise.

1. Start the service and the Lab (see "Run from the Lab").
2. In the Lab's Prod data panel pick about 20 items for one source kind (for example `github`
   repos, or `hn` stories that link to an article). Prefer items with several mentions and a
   real linked page. Do one kind at a time.
3. Noise check: pick 2 of those items and run them BEFORE any Live research run on them. In
   `research-ab` turn Live on for `script_a` and `script_b` and Live off for `research`, then run
   twice: the two `script_a` outputs are two runs of the same recipe. Judge that A-against-A pair
   blind, the same way as below. If you can tell the two A runs apart as often as A from B, the
   A/B cannot show a difference for this kind.
4. Open graph `research-ab`, put the item's id in the `fetch` node (`dbItemId`).
5. Turn Live on for `research`, `script_a` and `script_b`. All nodes ship with Live off. With
   Live off a prod item replays prod's saved script on BOTH sides, so the comparison means
   nothing.
6. Run. Judge ONLY from the `compare` node: read the blind diff (X against Y) out loud and pick
   a winner on hook, pacing, clarity and what you learned. Do not open the script or research
   nodes until the verdict is written down: blind holds only inside `compare`.
7. Reveal: open the `compare` node's output JSON. `report.reveal` says which of X and Y is
   `old` (A) and which is `new` (B, with research); `report.scores` has the depth scorecard.
   Record both in the table below. The scorecard is biased: unlabelled prod chunks such as HN
   or Reddit comments score 0 for `attributedOpinions` and `claimsFromNonPrimary`, so it
   favours B by construction. It must not decide the verdict.
8. Spot check the B script: for each claim that cites a research chunk, read that chunk's
   excerpt in the `research` node's "Findings" preview. The excerpt was checked against its
   page ignoring case, whitespace and typographic quotes; the statement beside it is the
   model's paraphrase and is not verified. Count every B claim its excerpt does not support.
9. Notes: copy the `research` node's warnings into the Notes column (plan truncated or fell
   back, extract batches truncated, findings dropped, hosts or hits skipped, "Prompt budget"),
   so a degraded research run is not read as "research is not useful".

Decision rule, per source kind:

- A win for B whose script has an unsupported claim counts as a loss for B.
- A tie is not a win.
- More than 1 unsupported B claim per 20 pairs fails the kind outright.
- Move on for a kind only when B wins at least 70% of the blind pairs (14 of 20) under these
  rules. Below that, change the research step and run the kind again.
- Wins in `statement` chunk mode are not evidence for prod: prod would use `excerpt`.

`chunkMode` on the `research` node picks what the script sees: `excerpt` (default, the
verified quote only) or `statement` (the paraphrase plus the quote). To compare the two on an
item, first run it once with Live on for `research`, `script_a` and `script_b`. Then set
`chunkMode`, turn Live OFF on `research` and `script_a` and keep it on for `script_b`. The
research call replays from the Lab cache at no cost (chunk mode is not part of the cache key)
and only `script_b` is paid again. Without that earlier Live run of the same item, `research`
has nothing cached and `script_a` with Live off replays prod's saved script, not a fresh A.
Live on always makes a new paid call, it never reads the cache.

Cost, measured on four real runs of `research-ab` (2026-12-03, after the fix wave; every
model `claude-haiku-5-5`, research with thinking disabled, scripts at prod's effort `medium`;
research budget defaults 0.15 USD, 4 searches, 8 pages). Time is each node's wall time.

| Item (kind)                   | `research`    | `script_a`   | `script_b`    | Whole run |
| ----------------------------- | ------------- | ------------ | ------------- | --------- |
| GitHub repo, 2 mentions       | $0.016, 88 s  | $0.009, 63 s | $0.016, 113 s | $0.041    |
| HN story linking an article   | $0.005, 34 s  | $0.009, 74 s | $0.011, 86 s  | $0.025    |
| same HN story, after a tuning | $0.007, 51 s  | $0.004, 31 s | $0.010, 71 s  | $0.021    |
| Reddit post                   | $0.007, 46 s  | $0.012, 90 s | $0.008, 62 s  | $0.027    |

Research found 14 to 20 dossier chunks (2.6k to 4.7k characters) per item, all of which fit
the prompt beside every original chunk. A whole run is $0.02 to $0.04, so a 20-item pass for
one kind costs about $0.50 to $0.80 with Haiku (an estimate from these four runs). Script cost
is mostly output tokens and varies with style rewrites (up to 3 attempts). With
`claude-sonnet-5-5` a script call costs about 20 times more, an estimate of about $0.14 per
call, so about $0.30 per side per item.

Results (one row per item; verdict is the blind pick, reveal is what X was):

| Date | Kind | Item | Verdict (X/Y/tie) | X was | Winner (old/new) | Unsupported B claims | Notes |
| ---- | ---- | ---- | ----------------- | ----- | ---------------- | -------------------- | ----- |
|      |      |      |                   |       |                  |                      |       |

Tally per kind: new wins / pairs = __ / 20 (gate: 70%, after the rules above).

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
  without consulting the guard (Playwright never routes redirects). The probe showed this for
  images and `fetch`; top-level navigations were not probed and are assumed to behave the same;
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

Prompt injection: every fetched text reaches the model inside an `<untrusted_source>` block
(spaced or upper-case closing tags in page text are defused), and the system prompts say to
ignore instructions found there. The grounding check only proves an excerpt appears in its page
(ignoring case, whitespace and typography): a page's injected instruction quoted as a
finding's excerpt is KEPT as data, not rejected (a test asserts this). This deviates from the
spec's review focus 1. The script prompt (prod's, which the Lab script stage uses) wraps every
evidence chunk, research chunks included, as untrusted. Nothing in this service scans excerpts
for instruction-like text.

Secrets (`RESEARCH_TOKEN`, `ANTHROPIC_API_KEY`, `SEARXNG_SECRET`, `GITHUB_TOKEN`) live only in
`.env`; `.env.example` lists names only. Never commit or log them.
