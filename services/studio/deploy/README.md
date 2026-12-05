# Studio box infra

The Hetzner CX23 `reelset-studio` (2 vCPU, 3.8 GB RAM, 4 GB swap, Ubuntu 26.04) runs the craft reel
pipeline. One job at a time. The Oracle boxes `box1` and `box2` keep classic renders and never run
craft jobs.

```
render worker -> https://studio.reelset.app -> Cloudflare -> cloudflared -> 127.0.0.1:3200 studio-api
                                                                     |-> 127.0.0.1:8088 research (compose)
                                                                     |-> 127.0.0.1:3124 craft-render (no outbound network)
```

Nothing listens on a public port: ufw allows only ssh, and the tunnel is outbound only. Only the
studio API is routed (ingress for `studio.reelset.app`, catch-all 404).

## Files

| File                                       | What it does                                                                  |
| ------------------------------------------ | ----------------------------------------------------------------------------- |
| `install.sh <host>`                        | Syncs and installs everything over ssh. Idempotent. Never writes a secret.    |
| `tunnel-setup.sh`                          | Creates or reuses the tunnel, ingress and CNAME, writes `TUNNEL_TOKEN`.       |
| `studio-api.service`                       | The box API on 127.0.0.1:3200 (written by the API task).                      |
| `craft-render.service`                     | Sandboxed render server (no outbound network).                                |
| `research.service`                         | `docker compose up` for `services/research`, loopback 8088, 1g per container. |
| `cloudflared.service`, `cloudflared.yml`   | The tunnel client and its routing.                                            |
| `derive-env.sh`                            | ExecStartPre helper: builds per-service env files in `/run` (tmpfs).          |
| `swap.sh`                                  | Ensures a 4 GB swap file and `vm.swappiness=10`.                              |
| `prune.sh`, `prune.service`, `prune.timer` | Daily: stale job dirs, unused images and build cache.                         |

The existing `studio-render.service` (haiku runner, port 3123) and the haiku runner are not touched.
The craft render server therefore runs on 3124: `install.sh` adds a drop-in
(`craft-render.service.d/10-port.conf`) and tells the API where it is
(`studio-api.service.d/10-render-url.conf`, `RENDER_URL`). Override with `CRAFT_RENDER_PORT`.
The idle haiku render server holds a warm Chrome (about 170 MB); stop it if the haiku runner is
not in use and memory is tight.

## First install

1. Fill in the secrets by hand on the box: `DEEPSEEK_API_KEY`, `CLAUDE_API_KEY`, `STUDIO_BOX_TOKEN`
   in `/etc/reelset/studio.env` (mode 640, `root:studio`). Use a long random value for
   `STUDIO_BOX_TOKEN`; the worker gets the same value as the `STUDIO_BOX_TOKEN` secret.
2. Tunnel and DNS, from the Mac. Needs `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID` and
   `CLOUDFLARE_ZONE_ID` in the repo's `.env.local`:

   ```sh
   services/studio/deploy/tunnel-setup.sh --dry-run   # prints the calls, secrets redacted
   services/studio/deploy/tunnel-setup.sh
   ```

   It writes `TUNNEL_TOKEN` into the box's env file over ssh (stdin, never argv, never printed).
   Re-running it reuses the tunnel and fixes drift.

3. Install:

   ```sh
   services/studio/deploy/install.sh reelset-studio
   ```

   It fails early, naming the missing variables, if the four names are not all in the env file. The
   first run builds the research images (about 4 minutes) and runs `npm ci`.

4. Smoke, on the box and through the tunnel:

   ```sh
   for s in research api render; do ssh reelset-studio 'bash -s' < scripts/smoke/studio/$s.sh; done
   STUDIO_API_URL=https://studio.reelset.app STUDIO_BOX_TOKEN=... scripts/smoke/studio/api.sh
   ```

   Each script exits non-zero on a non-200 answer. Run them when the box is idle: the research job
   and the render each use real memory, and the box takes one job at a time.

Update later with the same `install.sh reelset-studio`. A deploy during a render is allowed but
cuts that job short: the worker falls back to classic after its time limit.

## Secrets

Only `/etc/reelset/studio.env` holds them: `DEEPSEEK_API_KEY`, `CLAUDE_API_KEY`, `STUDIO_BOX_TOKEN`,
`TUNNEL_TOKEN`. The box has no database credential and no Pexels key.

- `install.sh` only counts the names (`grep -c`), never reads a value.
- Optional, for profiles with `voice.engine: qwen` (set by hand in the same file; no value belongs
  in the repo): `QWEN_TTS_URL` (the deployed `reelset-qwen-tts` web address; `QWEN_DEV_URL` also
  works, with its `-web-dev` suffix rewritten to `-web`) and `CHATTERBOX_TOKEN` (the bearer token
  that app checks). Without both, a Qwen profile uses edge when it names `fallback: 'edge'` and
  fails the voice stage otherwise. `install.sh` does not require them.
- Optional music settings: `STUDIO_MUSIC_DIR` (default: `craft/audio/music` inside the synced app,
  which holds the four classic beds, one picked per job by `crc32(jobId) % count`) and
  `STUDIO_MUSIC_BED` (one file that wins over the folder).
- The research service reads `ANTHROPIC_API_KEY`, `RESEARCH_TOKEN` and `SEARXNG_SECRET`. They are
  derived at start-up into `/run/research/.env` (tmpfs, mode 600, linked as the compose `.env`):
  `CLAUDE_API_KEY` becomes `ANTHROPIC_API_KEY`, and `STUDIO_BOX_TOKEN` is also the research bearer
  token. The studio API uses the same value to call it on loopback. The link is removed when the
  service stops.
- cloudflared runs as its own user and gets only `TUNNEL_TOKEN`, from `/run/cloudflared/env`.
- After `tunnel-setup.sh` changes the token, run `systemctl restart cloudflared` on the box.

## Capacity

Measured on this box (Task 0, `.reelset-lab/task0/step1-box.md`): a 97 s reel renders in about
7.4 minutes from POST to final file. Alone it peaks at 2.8 GB used and 2.5 GB of swap; with the
research stack running (850 MB) it peaks at 3.5 GB used and bottoms out at about 0.3 GB available.
The render leans on swap by design (`MemoryHigh=2200M`). It worked without an OOM kill, but there
is no spare room.

How it is kept safe:

- One job at a time. The research service shares the studio API's busy lock, so a research job and
  a render never overlap.
- Research containers are capped at `mem_limit: 1g` each (measured peak: research-api 725 MiB,
  searxng 124 MiB).
- The API refuses a job (429 busy) when `MemAvailable` is under 1.0 GB at start.
- Timeouts: render 15 minutes, whole box job 35 minutes, the worker's studio limit 40 minutes.
  Then the item goes to classic.
- `prune.timer` clears stale job dirs daily (older than 24 h, skipping dirs with a `.studio` dir
  or a `.keep` file) plus unused images and build cache.

What to watch:

- `ssh reelset-studio 'free -m; swapon --show; cat /proc/pressure/memory'`: swap above 3.5 GB, or
  memory pressure `some avg10` above 25%, is the warning line.
- `dmesg -T | grep -i 'out of memory'` and `systemctl show craft-render -p NRestarts`: any OOM kill
  or restart loop means the limit was hit.
- Render wall time per job in the API report. Over 12 minutes means the box is swapping hard; more
  b-roll makes it slower (the 70 to 80% stretch is already 28% of the time).
- `docker stats --no-stream` and `/health` of the research service (`running`, `queued`).
- Disk: `df -h /` (38 GB disk, about 25 GB free before the research images).

Capacity rule: if peak memory in a full job (research, script, render, encode) goes above the
Task 0 figure, or the warning lines above keep firing, stop and ask the user. The options are a
second small server for research or Firecrawl cloud for research. Buying a second server, or any
other paid capacity, needs the user's approval first. Do not buy or switch anything on your own.

## Rollback

`systemctl disable --now studio-api craft-render research cloudflared prune.timer`. The haiku
runner and the Oracle boxes keep working, and the worker falls back to classic when the studio
box is unreachable.
