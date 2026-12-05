# Render server

Keeps one Chrome open and one Remotion bundle per job project, so a still takes ~0.5 s instead of
~13 s with `npx remotion still`. Work is serialized through a queue (`RENDER_SLOTS`, default 1).

```
GET  /health
POST /still  {project, composition, frame, scale?=1, out}                     -> {ms, out, rebundled}
POST /sheet  {project, composition, frames:number[] | everySec, scale?=0.5,
              tileWidth?=270, out}                                             -> {ms, out, frames}
POST /render {project, composition?='Reel', out?='out/reel.mp4', concurrency?, crf?=18}
                                                                               -> {ms, out, frames}
POST /encode {project, crf, maxBytes, input?='out/reel.mp4', out?='out/final.mp4',
              poster?='out/poster.jpg', strip?='out/qa-strip.jpg', posterAtSec?=1, stripFrames?=12}
                                                  -> {out, bytes, crf, reencoded, durationSec, poster, strip}
```

`/render` is the lossless-ish intermediate (CRF 18). `/encode` makes the delivery file from the
profile's `encode` block: single-pass x264 CRF, yuv420p, `+faststart`, AAC-LC 128 kbps 48 kHz stereo.
`maxBytes` is a ceiling: over it, the original is re-encoded once at `crf + 2`, and a second miss
answers 422 `{code: 'too_large', bytes, maxBytes, crf}` with no `final.mp4` written. The poster (jpg)
and the QA strip (12 frames tiled 6x2) come from the final file.

Limits and sandbox:

- `/render` has a whole-job deadline, `RENDER_TIMEOUT_MS` (default 15 min), counted from when the
  job gets the slot. At the deadline the render is cancelled, the browser is recycled, and the
  answer is 504 `{code: 'timeout'}`. `/encode` is bounded by `ENCODE_TIMEOUT_MS` per ffmpeg call.
- `RENDER_HOST` must be loopback; any other value stops the server at start.
- `project` must resolve (symlinks followed) under `STUDIO_PROJECT_ROOTS`. `out`, `poster`, `strip`
  and `input` must stay inside the project after symlink resolution; outputs may not be symlinks.
- `deploy/craft-render.service` runs it as user `studio` with `IPAddressDeny=any`,
  `IPAddressAllow=localhost`, `MemoryHigh=2200M`, `MemoryMax=2560M` and no secrets.

`project` must be an absolute path under `STUDIO_PROJECT_ROOTS`; `out` is relative to it and must
stay inside. Errors come back as `{error}` with 400 (bad input) or 500 (render error, message
included so agents can fix their scene). A crash from a file saved mid-bundle, or a dead browser,
gets one automatic retry.

Run locally from `services/studio`: `STUDIO_PROJECT_ROOTS=/path/to/jobs npm run start:render`.

Moved from the Lab's `studio/runner/render-server`; Task 10 added the sandboxing, encode and poster
steps.
