# Box API

HTTP on `127.0.0.1:3200` (`node:http`, no framework), started by `npm run start:api` under
`deploy/studio-api.service`. One job runs at a time; the lock lives in this process
(`JobManager.running()`, also `running` in `GET /health`), and the research client refuses to call
the research service while no job holds it.

| Route                               | Answer                                                                          |
| ----------------------------------- | ------------------------------------------------------------------------------- |
| `GET /health` (open)                | `{ ok, freeMemMb, memTotalMb, memUsedMb, swapUsedMb, load1, running, version }` |
| `POST /render`                      | 202 `{state:'running'}`; 400 `invalid_job`; 409 `in_progress`; 429 `busy`       |
| `GET /render/<jobId>`               | `{ state: running\|done\|gated\|failed\|absent, reasons?, report? }`            |
| `GET /render/<jobId>/video\|poster` | the file, streamed; 404 until the job is done                                   |
| `DELETE /render/<jobId>`            | stops the job if it runs, removes its dir; always `{state:'absent'}`            |

Everything but `/health` needs `Authorization: Bearer $STUDIO_BOX_TOKEN` (constant-time compare,
401 never echoes it). 429 `busy` means another job runs or `MemAvailable` is under the floor.

The body is `studioCraftJobSchema` (`contract/job.ts`, the one schema the worker also sends),
which includes `profileRef` (`name@version`, for the report) and `scriptPrompts` (the script
pipeline's rows by name, each `{ name, version, sha256, content }`). `payload.ts` adds the checks
a schema cannot: safe ids, kit version, models present, hashes, every `PROMPT_CATALOG` row present.

Job dirs live in `/srv/studio/jobs/<jobId>` (mode 700). `job.json` (the payload with its prompts)
exists only while the job runs. A job that is gated or failed is removed at once; a done job keeps
`out/final.mp4` and `out/poster.jpg` until `DELETE`, 6 hours, or a restart without them. A job
that runs past 35 minutes is stopped as `failed` with reason `timeout`.

Environment (`/etc/reelset/studio.env`, plus the unit's own): `STUDIO_BOX_TOKEN` (required),
`DEEPSEEK_API_KEY` and `CLAUDE_API_KEY` (the keys named by the model rows), `RENDER_URL`,
`RESEARCH_URL`, `RESEARCH_TOKEN` (defaults to the box token), `STUDIO_VENV` (python at
`$STUDIO_VENV/bin/python`), `STUDIO_NODE_MODULES`, `STUDIO_MUSIC_DIR` (the bed folder; default `craft/audio/music`),
`STUDIO_MUSIC_BED` (one file that wins over it), `QWEN_TTS_URL` (or `QWEN_DEV_URL`) and
`CHATTERBOX_TOKEN` (the Qwen voice, optional), `STUDIO_MIN_FREE_MB`
(1000; 0 means no floor), `STUDIO_JOB_TIMEOUT_MS` (35 min), `STUDIO_RETAIN_MS` (6 h), `STUDIO_JOBS_ROOT`.

The stages (`craft/engine/run.ts`) run in a fixed order: script and its truth gate, voice, images,
b-roll, assemble, author and its gate, render, encode. Each is injectable; `stages.ts` wires the
real ones.
