# Infrastructure

Secrets and ids live in `reelset/.env.local` (git-ignored). Nothing here is secret.

## Domains

| Host                           | Serves                                                   |
| ------------------------------ | -------------------------------------------------------- |
| `reelset.app`                  | Worker `reelset-web` (Custom Domain)                     |
| `admin.reelset.app`            | Same Worker, host-routed to `/admin` by `proxy.ts`       |
| `media.reelset.app`            | R2 bucket `reelset-media` (custom domain, SSL active)    |
| `ingest.reelset.app`           | Worker `reelset-ingest` (token-gated `/internal/*` only) |
| `render-api.reelset.app`       | Worker `reelset-render`                                  |
| `resend-forwarder.reelset.app` | Worker `resend-forwarder` (Resend webhook)               |

DNS is on Cloudflare (zone `reelset.app`). The two web hosts are Workers Custom Domains: Cloudflare owns their DNS records and certificates, so there are no A/CNAME records to edit by hand.

`workers.dev` and preview URLs are off for every Worker (`workers_dev: false`, `preview_urls: false`); Workers are reached only through the custom domains above and service bindings. Keep it that way so no account-specific hostname is public. Values that name a personal account (for example the Modal endpoint `CHATTERBOX_URL` on `reelset-render`) are secrets, not `vars`.

## Cloudflare (account `deea05d3…`, Workers Paid)

- Queues: `ingest-items`, `ingest-items-dlq`, `render-jobs`, `render-jobs-dlq`
- R2: `reelset-media`, custom domain `media.reelset.app`
- Hyperdrive: `reelset-db` (id in `.env.local` as `HYPERDRIVE_ID`; `reelset-web` binds `cf0f4b14…`) -> Supabase direct connection. Query caching is off (`wrangler hyperdrive update <id> --caching-disabled`): with it on, reads after a write (admin settings, credits, worker settings) came back up to 60s stale.
- R2: `reelset-next-cache` (OpenNext incremental cache, cache only)
- D1: `reelset-next-tags` (OpenNext tag cache, cache only)
- Workers: `reelset-web`, `reelset-ingest`, `reelset-render` (deployed)

## Supabase (project `ydcasrnilwtvtcfveamz`)

- Postgres 17, pgvector 0.8.2, RLS on every public table, migrations via `npm run db:deploy`
- Auth: Site URL `https://reelset.app`; redirects `https://reelset.app/**`, `https://admin.reelset.app/**`, `http://localhost:3000/**`
- Keys: publishable key in `.env.local` as `NEXT_PUBLIC_SUPABASE_ANON_KEY`
- Auth email goes through Resend SMTP (`smtp.resend.com:465`, user `resend`, password = `RESEND_API_KEY`), sent as `Reelset <login@reelset.app>` from the verified `reelset.app` domain. Rate limit is 100 emails/hour (`auth.rate_limit.email_sent`).
- Auth config lives in `supabase/config.toml`; branded email templates (magic link, confirm signup, email change) live in `supabase/templates/`. Apply with `RESEND_API_KEY=... npx supabase config push --remote ydcasrnilwtvtcfveamz`. Run it without `--yes` first to read the diff; keep `config.toml` aligned with the remote so the push changes only what you mean to. The SMTP password is read from `env(RESEND_API_KEY)` and is never committed.
- Templates use `{{ .ConfirmationURL }}` (PKCE); the app's `/auth/callback` accepts both `code` and `token_hash`.
- The direct DB host is IPv6-only; Vercel needed the transaction pooler URL (see `.env.example`). Hyperdrive connects to the direct host.

## Web (Cloudflare Workers, OpenNext)

`apps/web` runs on the Worker `reelset-web` through `@opennextjs/cloudflare`. Config: `apps/web/wrangler.jsonc`, `apps/web/open-next.config.ts`, entry `apps/web/worker.ts`.

- Bindings:
  - `HYPERDRIVE` (`reelset-db`): the runtime database. `server/db.ts` opens one client per request; never share a pg pool across requests on Workers.
  - `NEXT_INC_CACHE_R2_BUCKET` (R2 `reelset-next-cache`, wrapped in `withRegionalCache` long-lived), `NEXT_TAG_CACHE_D1` (D1 `reelset-next-tags`), `NEXT_CACHE_DO_QUEUE` (Durable Object `DOQueueHandler`, ISR revalidation), `WORKER_SELF_REFERENCE` (service binding to itself).
  - `INGEST` and `RENDER`: service bindings to `reelset-ingest` and `reelset-render`. When present they replace the public `INGEST_INTERNAL_URL` / `IG_ADMIN_URL` calls.
  - `RENDER_JOBS`: queue producer for `render-jobs` (admin "Render with version" sends `{itemId, pipeline, priority}`).
  - `ASSETS`: `.open-next/assets`.
- Vars (in `wrangler.jsonc`, not secret): `ADMIN_HOST`, `AUTH_COOKIE_DOMAIN`, `MEDIA_PUBLIC_BASE_URL`, `GEMINI_EMBEDDING_MODEL`, `IG_ADMIN_URL`, `INGEST_INTERNAL_URL`, `LOG_LEVEL`.
- Secrets (`wrangler secret bulk`, names only): `CLAUDE_API_KEY`, `GEMINI_API_KEY`, `RESEND_API_KEY`, `INGEST_INTERNAL_TOKEN`, `IG_ADMIN_TOKEN`, `ADMIN_EMAILS`, `NEXT_PUBLIC_SUPABASE_URL`, `NEXT_PUBLIC_SUPABASE_ANON_KEY`. There is no `DATABASE_URL` secret: Hyperdrive replaces it.
- Build-time env (read by `next build`, inlined or used for prerender): `NEXT_PUBLIC_SUPABASE_URL`, `NEXT_PUBLIC_SUPABASE_ANON_KEY`, `AUTH_COOKIE_DOMAIN` (becomes `NEXT_PUBLIC_AUTH_COOKIE_DOMAIN` through `next.config.ts`), `MEDIA_PUBLIC_BASE_URL`, `DATABASE_URL` (prerender, and the local Hyperdrive string `deploy:cf` passes to wrangler). Keep them in a temp file outside the repo (for example `/private/tmp/claude-501/reelset-web.build.env`, from `vercel env pull` or `.env.local`) and delete it after the deploy.
- Deploy (from the repo root, never plain `wrangler deploy`: it skips OpenNext's `populateCache`, so the R2/D1 caches are left stale):

```bash
unset CLOUDFLARE_API_TOKEN
set -a; . /private/tmp/claude-501/reelset-web.build.env; set +a
npm run deploy:cf -w @reelset/web     # patch-opennext-cookie, opennextjs-cloudflare build, populateCache, deploy
npx wrangler secret bulk <secrets.json> # only when a secret changes; creates a new version
```

- Auto-deploy: `.github/workflows/deploy-web.yml` runs `deploy:canary` after CI passes on `main` (and on manual dispatch): it uploads a new version at 0% traffic, smoke-tests it on reelset.app through the `Cloudflare-Workers-Version-Overrides` header (Workers with Durable Objects get no preview URLs), promotes it to 100% only if every check passes, and otherwise leaves the current version live. Run it locally the same way (`npm run deploy:canary -w @reelset/web` with the build env sourced). Manual rollback: `npx wrangler rollback <version-id>`. Repo secrets `CLOUDFLARE_API_TOKEN` (Workers Scripts, R2, D1 edit + Account Settings read; zone reelset.app Workers Routes edit), `DATABASE_URL` (transaction pooler), `NEXT_PUBLIC_SUPABASE_URL`, `NEXT_PUBLIC_SUPABASE_ANON_KEY`; repo variable `CLOUDFLARE_ACCOUNT_ID`. Without the token the job warns and skips.
- Other scripts: `preview:cf` (local workerd preview against the real database), `upload:cf` (new version without promoting it), `build:cf`, `cf-typegen`. Each runs `scripts/patch-opennext-cookie.mjs` first (OpenNext's `cookie` default import is `undefined` with cookie@1.1.1 and throws 1101 on every request with a `Cookie` header; the script fails the build if an OpenNext upgrade changes the file). `npm run build -w @reelset/web` stays plain `next build`.
- `limits.cpu_ms` is 10000: a cost guard so a runaway render fails fast. The heaviest legitimate path (an OG render) takes about 300 ms.
- Caching:
  - Public pages (`/`, `/r/*`, `/t`, `/t/*`, sitemap, OG images) are ISR. Anonymous responses carry no `Set-Cookie`; per-user state is fetched on the client when the `rs_auth=1` hint cookie is set. `enableCacheInterception` serves hits without loading NextServer.
  - Takedowns call `expireReels` (`server/cache-revalidate.ts`), which revalidates the `reel:<id>` tags in D1, so a hidden reel drops from `/r/<slug>` at once.
  - Edge-cache allowlist (`worker.ts` + `src/lib/edge-cache.ts`, Cache API per colo): GET only, not `ADMIN_HOST`, paths `/api/reel/*`, `/api/avatar/*`, `/api/showcase/*`, `/llms.txt`, `/llms-full.txt`, no `sb-*-auth-token` cookie, no `authorization` or `rsc` header. The response must be 200, no `set-cookie`, `cache-control` with `public` and `s-maxage`. Range requests are answered as 206 slices of the cached 200. Responses carry `x-edge-cache: HIT|MISS`. The Cache API is a no-op on `*.workers.dev`; check HITs on the custom domains.
  - `public/_headers`: `/_next/static/*` is `public,max-age=31536000,immutable`.
- Logs and metrics: `npx wrangler tail reelset-web --format json`; dashboard > Workers > reelset-web > Metrics (observability on, head sampling 1).
- Rollback (about 5 minutes; only works once the Vercel pause lifts):
  - Remove the custom domains: delete `routes` from `wrangler.jsonc` and redeploy, or Dashboard > Domains & Routes > remove.
  - Recreate A `reelset.app` -> `216.198.79.1` and CNAME `admin` -> `5bf357ca727ecb12.vercel-dns-017.com`, both DNS-only.
  - Re-attach the domains to Vercel: `vercel api -X POST /v10/projects/reelset/domains` with body `{"name":"reelset.app"}`, then again for `admin.reelset.app`.
  - A bad Worker version alone: `npx wrangler rollback` (or Dashboard > Deployments) to the previous version.
  - R2 `reelset-next-cache`, D1 `reelset-next-tags` and the DO hold cache only and can stay.
- PWA icons live in `apps/web/public` (`icon-192.png`, `icon-512.png`, `icon-maskable-512.png`) and are referenced by `src/app/manifest.ts`.
- Generate-a-reel and MCP (`/api/mcp`, Streamable HTTP, Bearer `rs_live_...` API keys): `RESEND_API_KEY` (credit-request emails to the `admin_email` setting, sent from `notifications@reelset.app`; missing key = warn log, no email), `INGEST_INTERNAL_TOKEN` (the web app POSTs `/internal/generate/kick` on the ingest worker, through the `INGEST` binding, so a new request starts at once; best effort, the 5-minute cron is the fallback; the token equals the ingest worker's `SELFCHECK_TOKEN`).

## Legacy: Vercel (paused, kept for rollback)

- Project `reelset` (root directory `apps/web`, Framework Preset Next.js, no `vercel.json`) was paused on 2026-11-21 for exceeding the Hobby 4 CPU-hour Fluid Active CPU limit. The domains were detached; the project and `reelset-drab.vercel.app` are kept. Do not delete it.
- Its env vars are still the source for the build env: `npx --yes vercel@latest env pull <file>` from `apps/web` (link first with `vercel link --yes --project reelset`). There `DATABASE_URL` is the transaction pooler URL, because the direct DB host is IPv6-only.
- `npm run build -w @reelset/web` is still plain `next build`, so the Vercel project builds as before.

## Still to do

- Secrets: `GEMINI_API_KEY` (embeddings only), `CLAUDE_API_KEY` (scripts and image vetting), `GITHUB_TOKEN`, `ALERT_WEBHOOK_URL`; render worker `PEXELS_API_KEY` (`unset CLOUDFLARE_API_TOKEN; wrangler secret put PEXELS_API_KEY` in `workers/render`; without it reels render without stock b-roll)
- Fill `HYPERDRIVE` id in both `wrangler.jsonc` files, then `wrangler deploy` ingest + render
- Workers Builds CI for `reelset-web` (needs the build env duplicated as build variables)

## Render box (Oracle)

Rendering and Instagram posting run on an Oracle Always Free Ampere A1 VM (arm64, 2 OCPU / 12 GB, Ubuntu 24.04) instead of Cloudflare Containers. The image comes from `workers/render/container`, built by `.github/workflows/render-image.yml` on the native arm runner and pushed to `ghcr.io/reelset/reelset-render` (`latest` + commit sha).

- Path: render Worker -> `https://box.reelset.app` (Cloudflare Tunnel, outbound only, no inbound ports) -> `render:8080`, with `Authorization: Bearer <BOX_TOKEN>`. `GET /health` is the only unauthenticated route.
- Box env (`/etc/reelset/box.env`): `BOX_TOKEN`, `PROXY_URLS`, `TUNNEL_TOKEN`, `MAX_RENDERS` (default 1), `RENDER_TIMEOUT_SECONDS` (default 7200), `CLAUDE_API_KEY` (render director; without it every render uses the generic Skia renderer and reports `fallbackReason: no_api_key`).
- Concurrency: `MAX_RENDERS` renders at once; extra `POST /render` get `409 {"error":"busy"}` and the Worker retries. Instagram ops are serialized the same way.
- Setup, update timer and verification steps: `scripts/box/README.md`.

## Narration engines (render container)

Chain: Qwen3-TTS on Modal (`tts_provider=qwen`, the default in production since 2026-11-24) -> Chatterbox on Modal -> Kokoro in the container -> edge-tts, or Aura-2 + Nova-3 (Workers AI, `tts_provider=aura2`) -> Kokoro -> edge-tts. Modal apps: `modal deploy workers/tts-modal/qwen_app.py` (app `reelset-qwen-tts`, GPU) and `modal deploy workers/tts-modal/chatterbox_app.py` (app `reelset-chatterbox`, CPU); both read Modal secret `reelset-tts`. `reelset-render` secrets `QWEN_TTS_URL` and `CHATTERBOX_URL` hold the endpoints (they name the Modal account, so never `vars`), `CHATTERBOX_TOKEN` authenticates both. Rollback from Qwen: set `tts_provider` to `chatterbox`. Any Aura failure falls back on the same delivery. Settings: `tts_provider` accepts `edge` (default), `aura2`, `kokoro` (no database change; it is a JSON value in `app_setting`).

- Kokoro files are baked into the image at build from `github.com/thewh1teagle/kokoro-onnx` release `model-files-v1.1` into `/opt/kokoro` (`KOKORO_MODEL_DIR`), each pinned by `ADD --checksum=sha256:...` in per-arch Dockerfile stages chosen by `TARGETARCH` (buildx sets it). amd64: `kokoro-v1.0.fp16.onnx` (164 MB, `f3a290d3...ac96`). arm64: `kokoro-v1.0.onnx` fp32 (326 MB, `beb0d184...f0df3a`). Both: `voices-v1.0.bin` (28 MB, `bca610b8...bf7d`). The build needs outbound access to GitHub; a hash mismatch fails the build. Python deps (`kokoro-onnx`, `onnxruntime`, `numpy`, `espeakng-loader`, `phonemizer`) are pinned in `container/requirements.txt`; wheels exist for linux x86_64 (manylinux_2_28) and aarch64.
- Why fp16 on amd64, not int8: int8 loses 6-7 dB of 6-11.5 kHz energy against fp32 (muffled narration); fp16 matches fp32 (-13.7 vs -13.9 dB HF ratio). Use the v1.1 files: the v1.0 release files have no `duration` output, so there are no phoneme timings and Kokoro raises (the v1.1 fp32 file has `waveform` + `duration`).
- Why fp32 on arm64: onnxruntime 1.24.1 through at least 1.31.1 on linux aarch64 returns all-NaN audio for fp16 models (works on macOS arm64, linux x86_64 and onnxruntime 1.23.2; upstream: microsoft/onnxruntime#32600, KleidiAI fp16 CPU kernels from #29709). fp32 does not use those kernels. `kokoro_tts.model_file()` picks the file by `platform.machine()`; the image only contains the matching one. Revisit (fp16 everywhere) once onnxruntime fixes it.
- Guard: `kokoro_tts.assert_audible` raises `KokoroError` for empty, NaN/inf or silent (peak < 1e-3) audio on every render, so a regression falls back to edge-tts visibly (`kokoro failed` log) instead of shipping broken narration.
- CI proof: `.github/workflows/render-image.yml` builds on the native `ubuntu-24.04-arm` runner, loads the image, runs `python -m reel.kokoro_smoke` in it (real Kokoro synthesis, fails on NaN/silence/fallback), and only then pushes to GHCR, so a broken image is never tagged `latest`.
- Level: `encode_mp3` applies `loudnorm=I=-15:TP=-1.5` (raw Kokoro is about -26.6 LUFS, Aura about -14.6); `reel/mix.py` still normalizes the voice to -16 LUFS and masters to -14, so the mix sees the same level for every engine.
- Local smoke (v14 paper script, 110 tokens, linux/amd64 under emulation, 2 CPUs): 57.0 s of audio, -16.4 LUFS, 110 timed words for 110 tokens, 52.6 s wall (two passes), 24 kHz mono 128k mp3. Model load about 2-3 s once per process; container RSS about 1 GB. Not measured on the Cloudflare `standard-3` instance. Image 3.35 GB.
- Rollback: set `tts_provider` to `edge` (the worker then sends `ttsEngine: edge` and Kokoro never runs). A missing or unloadable model only makes Kokoro raise, and edge-tts takes over for that render.

## Script LLM: Claude (model picked in /admin/settings)

Scripts and image vetting run on Claude only (Gemini credits were depleted: HTTP 402 paused the pipeline); Gemini is kept for embeddings. The `LLM_PROVIDER` switch was removed. Setup:

```bash
cd workers/ingest
unset CLOUDFLARE_API_TOKEN
wrangler secret put CLAUDE_API_KEY          # paste the key from reelset/.env.local
# models are not env vars: script_model, script_effort and image_vet_model live in app_setting
wrangler deploy
```

Embeddings keep using `GEMINI_API_KEY`, so they need Gemini credits regardless. Offline check without touching the database: `npx tsx --env-file=.env.local scripts/maintenance/gen-claude-samples.ts <outDir> <slug>=<itemId> ... [--model claude-haiku-5-5|claude-sonnet-5-5|claude-opus-5-5] [--effort low|medium|high] [--dry]` (live Claude calls, writes script, usage, cost and brief per item as JSON; `--dry` only writes the prompt). Regenerating stored scripts: `scripts/maintenance/regen-scripts.ts`.

## Template upgrade sweep and ingest gating

- The render cron's template-upgrade sweep (re-renders already rendered items on the newest template) is off unless `app_setting` `render_upgrade_enabled` is `true` (`scripts/maintenance/set-setting.ts renderUpgradeEnabled true`). New items always render on the current template through the queue. `feed_min_template` stays 6 until the old reels are deliberately retired.
- Template 8 renders take 7-12 minutes on a 2 vCPU machine (Pexels b-roll vetting plus the Skia render), so the first queue attempt can time out; the retry returns the box's cached result.
- The ingest pipeline pause probe is a Gemini embedding call. While Gemini prepay credits are depleted (HTTP 402) the pause is renewed every probe and no new items are scripted. Top up Gemini credits to resume ingest.

## Render container fonts and image

- The image installs `fonts-noto-cjk` (SIL OFL) and deletes every weight except `NotoSansCJK-Regular.ttc` and `NotoSansCJK-Bold.ttc` in the same layer (about 40 MB); the Skia font stacks (`skia/src/engine/draw.ts` `F`, `skia/src/director/kit.ts` `FAMS`) fall back to it, then to DejaVu, after the bundled Geist. `@napi-rs/canvas` picks the system faces up from `/usr/share/fonts`.

## Render worker behavior worth knowing

- Narration: ingest keeps scripts to 100-112 words / 760 spoken characters; the worker rounds long decimals before TTS, retries Aura up to 2 times on shorter scripts, then Kokoro (pause-aware speed refit), then edge-tts. Check `spend_ledger` rows with `category = 'tts'` (`meta.provider`) to see which engine each reel used.
- `markRetryPending` (render consumer): while a retry is waiting the render row is `queued`, not `rendering`, so the 20-minute stuck reaper does not fail it. The item title is clamped to 200 characters before the container call.
- Deploy render only when no render row is `rendering` and the `render-jobs` queue is empty, otherwise in-flight jobs are orphaned. The deploy needs no Docker: renders run on the box, not in a Cloudflare Container (`ReelContainer` was deleted by migration `v2`).
- Worker -> box: the worker is a plain client of the render boxes in `BOX_URLS` (`https://box1.reelset.app,https://box2.reelset.app`, Cloudflare Tunnels) with `Authorization: Bearer RENDER_BOX_TOKEN` (`src/box-fetcher.ts`; the `http://container/<path>` URLs are rewritten onto it). `GET /health` is open. The `render-jobs` consumer runs `max_batch_size 1`, `max_concurrency 1`; the box renders `MAX_RENDERS` (default 1) at a time and answers 429 (409 also accepted) `{"error":"busy"}` otherwise.
- Busy box: a busy answer does not burn the retry budget. The consumer releases the render row to `queued` and re-sends a fresh `render-jobs` message `{itemId, deferrals}` with a 45 s delay (max 160 deferrals, about 2 h, then normal retries and failure). Cloudflare answers a tunnel request that stays silent for 100 s with 524; that is treated as busy too, because the box keeps rendering and the next poll gets `busy` (still running) or the cached result (`done`, kept 30 min). Renders are one long `POST /render` (client timeout 14 min under the 15 min queue wall limit); the busy poll is what keeps a slow box from stranding renders (`STUCK_RENDER_MINUTES` 30 only reaps rows stuck in `rendering`).
- `PROXY_URLS` is a box env var now (the worker no longer forwards it).
- B-roll: Pexels cache keys in R2 `cache/pexels/`: `search-30-<sha1>.json` (7 days), `rate.json`, `usage.json` (all-time clip counts), `recent.json` (clip ids of the last 8 reels).

## Instagram posting (server side)

Admin (`/admin/instagram`) queues rows in `instagram_post`; the render worker posts them through instagrapi running on the render box. Nothing runs on a laptop.

- Flow: admin "Queue post" inserts a `queued` row, then pokes `POST https://render-api.reelset.app/admin/ig/run`. The poke and the 5-minute cron only send a message to the `instagram-run` queue; its consumer (one run at a time, up to 15 minutes) claims one row with `FOR UPDATE SKIP LOCKED`, at least 10 minutes after the previous attempt, calls the container `/instagram/post` (video URL plus the render's poster URL, which becomes the reel cover so Instagram matches the app; a video frame is used only if the poster is missing or unusable), and writes `posted` (media_pk, permalink) or `failed`. Never run the upload in a fetch's `waitUntil`: it is cut about 30s after the response while an upload takes 30-60s, which left reels live on Instagram but stuck in `posting`. A row stuck in `posting` for 10 minutes is failed as lost, never re-sent; each run then looks up one lost row (up to 3 days old) through the container `/instagram/find` (the account's 12 newest media: same caption published after `started_at`, else the video published soonest after it within 30 minutes that no other post has recorded, because Instagram can publish a reel without its caption): found becomes `posted` with its media_pk and permalink, not found reads "safe to queue it again", a failed lookup retries next run. A reel that comes back from Instagram without the caption we sent (seen on a caption with a long link) gets it restored once with `media_edit`, after upload and when a lost reel is found; a failed restore never fails the post. Delete requests (`delete_requested_at` on a `posted` row) go through `/instagram/delete`.
- Public surface: the worker has a custom domain `render-api.reelset.app` (DNS on Cloudflare, created by `wrangler deploy`). Only `POST /admin/ig/{status,connect,run}` answer there, each needs `Authorization: Bearer IG_ADMIN_TOKEN` (constant-time check, 404 otherwise). The internal routes (`/transcript`, `/youtube/search`, `/parse/paper`) only answer for the `render.internal` service-binding host.
- Worker secrets: `IG_ADMIN_TOKEN`, `IG_SESSION_KEY` (32 random bytes, base64), optional fallback `IG_USERNAME` / `IG_PASSWORD` / `IG_TOTP_SECRET`. Credentials entered in /admin/instagram ("Use a different account") are stored encrypted with `IG_SESSION_KEY` and win over these; "Disconnect" forgets the session, device ids and stored credentials. `RENDER_BOX_TOKEN` (secret) is the box bearer token; `PROXY_URLS` lives on the box. Web env: `IG_ADMIN_URL` (var), `IG_ADMIN_TOKEN` (secret). Values live in `reelset/.env.local`.
- Session: instagrapi settings (session + device ids) plus the pinned proxy index are AES-GCM encrypted by the worker and stored in `app_setting` key `ig_session_enc`; the account card state is `app_setting` `ig_account` (no secrets). Seed from a local login with `npx tsx --env-file=.env.local scripts/maintenance/seed-ig-session.ts` (reads `~/.reelset/ig_session.json`, prints nothing sensitive).
- Logins: only the admin "Connect" click logs in (one attempt, 2FA code typed in admin). Status checks and posts reuse the session and never log in. After 3 failed logins the card recommends the official Graph API.
- Proxy: all instagrapi traffic goes through one pinned entry of `PROXY_URLS`. Before every call the container fetches an IP-echo endpoint through it; if the pinned proxy is dead it uses the other one (flagged "backup proxy in use") and if none answers the call is blocked with `proxy_down`. It never falls back to the direct Cloudflare IP. Risk: the proxies are datacenter IPs and Instagram flags datacenter ranges, and the saved session was created from a home IP, so the first call from the proxy can trigger a challenge.
- Deploy: `scripts/maintenance/deploy-render.sh` (uploads the IG secrets and `RENDER_BOX_TOKEN` from `.env.local` with the worker version; first deploy also creates the `render-api.reelset.app` custom domain; no Docker build).
- Box capacity: Instagram calls share the one box with renders and are not limited by `MAX_RENDERS`, so a post during a render competes for the 2 cores.
- Container route contract: `POST /instagram/{status,login,post,delete}` with `{session, proxyIndex, ...}`; replies include `proxy {index, country, switched, down}`; the container keeps no state and logs no credentials.

## Oracle render boxes (two Always Free Micros)

- Two Oracle Cloud Always Free `VM.Standard.E2.1.Micro` VMs in Hyderabad (1/8 OCPU baseline with bursts, 1 GB RAM + 8 GB swap + zswap, Ubuntu 24.04, slimmed: unused daemons masked, Oracle agent with only the Monitoring plugin). `box1.reelset.app` and `box2.reelset.app` reach them through Cloudflare Tunnels (`/etc/cloudflared/config.yml`, no open ports).
- Each runs the render container as a rootful Podman quadlet `/etc/containers/systemd/reel.container` (`ghcr.io/reelset/reelset-render:latest`, `127.0.0.1:8080`, `AutoUpdate=registry` via `podman-auto-update.timer`). Env in `/etc/reelset/box.env`: `BOX_TOKEN`, `PROXY_URLS`, `MAX_RENDERS=1`, `RENDER_TIMEOUT_SECONDS=7200`, `BOX_NAME`, `CLAUDE_API_KEY` (add it to `/etc/reelset/box.env` and restart the unit to enable the render director).
- Routing (`src/box-fetcher.ts`, `BOX_URLS` var): a render first asks every box `GET /render/<jobId>` (`running`/`done`/`absent`) and goes to the box that already holds the job; otherwise boxes are tried in job-id hash order, moving on when a box is down or busy with another job (429), stopping on `in_progress` (409, the job runs there) or 524 (the render started there). Asset fetches and deletes follow the same order and move on at 404. Transcripts, YouTube search, papers and Instagram try the last box first.
- A render takes about 60-90 min on a Micro (measured 78 min with the former Remotion renderer; the browser-free Skia renderer should be faster, re-measure after rollout); the consumer re-checks every 45 s for up to `BUSY_MAX_DEFERRALS` (about 4 h).
- Health: `GET /health` (open) returns `{ok, box, running, inflight, idleSeconds, cpuPct, load1, memUsedMb, swapUsedMb}`; the `*/5` cron stores one `box_sample` row per box (pruned after 30 days). `/admin/capacity` shows renders per day, capacity, utilization, render times and box CPU.
- Idle reclaim: Oracle reclaims Always Free VMs whose 7-day P95 CPU is under 20%. `oci-keepalive.timer` (every 10 min) burns CPU for 150 s at `SCHED_IDLE` priority when the box has had no requests for 9 min and no render is running; renders always win the CPU.

## Skia renderer and render director (box)

- No browser runs on the boxes. `workers/render/container/skia` draws every frame with Skia (`@napi-rs/canvas`) at 1080x1920, 24 fps and pipes raw frames to ffmpeg (H.264 + the narration). The image is multi-stage: a `node:22-bookworm-slim` stage builds `skia/dist` (esbuild: `render.mjs` orchestrator, `draw.mjs` drawing child), a second stage installs production `node_modules`, and the final image adds Python, Kokoro, ffmpeg, ghostscript and the fonts. `SKIA_DIR=/app/skia`.
- Python (`reel/video.py` `run_skia`) runs `node $SKIA_DIR/dist/render.mjs <jobDir>` with the box environment; `RENDER_TIMEOUT_SECONDS` (legacy `REMOTION_TIMEOUT_SECONDS`) bounds it, default 7200 s.
- Without a `director` block in the request, `render.mjs` just runs `draw.mjs <jobDir>`: the planner (`skia/src/planner`) places generic screens (`skia/src/screens`). That is also the fallback.
- With a `director` block and a key (`CLAUDE_API_KEY`, or `ANTHROPIC_API_KEY`) the orchestrator calls Claude (`@anthropic-ai/sdk`, streamed, system block cached) with the configured rules, the fixed kit API doc, the icon names, the example scenes and the skills; the user turn is the reel DATA. The reply's longest complete ```js block is the scene script. With `review: true` it renders a contact sheet (JPEG, two frames per scene, 270x480 tiles, under 5 MB), sends it back with the review prompt plus any load or per-scene runtime errors, and takes the corrected script when it loads (else the first). Then it renders the final video.
- Isolation: model-written code never runs in the process that holds the API key and `BOX_TOKEN`/Instagram credentials. The orchestrator spawns `draw.mjs` with a scrubbed environment (only `PATH`, `HOME=/tmp`, `TMPDIR`, `LANG`, `SKIA_ASSETS`, `X264_PRESET`); the child evaluates the script with `node:vm` in a fresh context holding only the kit names and `DATA` (`codeGeneration: { strings: false, wasm: false }`, 10 s load timeout, the script wrapped in a block so it may shadow kit names). `vm` is not a hard security boundary (kit objects expose host constructors); the scrubbed environment is what protects the secrets, and the drawing child has no network credentials to steal.
- Failure handling: a scene that throws while drawing falls back to the generic screen for that scene (counted in `sceneErrors`). The orchestrator kills the child when it prints nothing for 120 s (the child prints a `tick` per frame). A script that does not load, a crash, a stall, a refusal, a reply with no code block or an API error ends in the generic renderer with `fallbackReason` one of `no_api_key | api_error | load_error | crash | timeout`.
- Result: `<job>/director-result.json` (`{ used, model, scenes, sceneErrors, fallbackReason, inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, ms }`) is copied into the render metadata as `director` whenever a director block was sent. No prompt text or key is ever logged.
- Debug: `node dist/draw.mjs <jobDir> --sheet --out dir` (contact sheet), `--stills t1,t2`, `--show Name`, `--scenes script.js` to draw a saved model script, `--selftest` (renders a 2 s fixture with no network; run in CI and after the image build).

## Hiding items (moderation)

- `item.visibility` is `public | private | hidden` (CHECK constraint). `hidden` is admin-only: excluded from feed, `/r/<slug>` (404), `/api/reel`, sitemap, related, topics, profile likes/saves, Ask, Instagram auto-post and manual queue; a reel request for a hidden item fails and refunds. `hidden_reason` is `spam | low_quality | other`, `hidden_at` the time.
- Hide/unhide at `/admin/items` (per row, bulk, or the drawer). Hiding fails any queued Instagram post with `Hidden from the feed`. Unhide returns the item to `public` (or `private` when it has an owner).
- GitHub spam is rejected at ingest by `githubSpamVerdict` (`packages/core/src/domain/github-spam.ts`, score >= 3); the same function drives the `Suspected spam` filter on `/admin/items`.
