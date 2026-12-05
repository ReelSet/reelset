#!/usr/bin/env bash
# Smoke test for the craft render server: writes a 2 s fixture Remotion project, renders it with
# POST /render, encodes it with POST /encode, checks the files, and removes the job dir.
# Fails (non-zero) on any non-200 answer or an empty output. Run it on the box:
#
#   ssh reelset-studio 'bash -s' < scripts/smoke/studio/render.sh
#
# Env: RENDER_URL (default http://127.0.0.1:3124, the craft render server), SMOKE_JOBS_DIR
# (default /srv/studio/jobs), STUDIO_APP_DIR (default /opt/studio/app, source of node_modules).
# Run it when the box is idle: a render is memory heavy and the box takes one job at a time.
set -euo pipefail

BASE="${RENDER_URL:-http://127.0.0.1:3124}"
JOBS="${SMOKE_JOBS_DIR:-/srv/studio/jobs}"
APP="${STUDIO_APP_DIR:-/opt/studio/app}"
JOB="$JOBS/smoke-render-$(date +%s)-$$"

fail() { echo "render smoke: FAIL: $*" >&2; exit 1; }
cleanup() { rm -rf -- "$JOB"; }
trap cleanup EXIT

# post PATH JSON: sets CODE and BODY
post() {
  local resp
  resp="$(curl -sS --max-time 1200 -X POST -H 'Content-Type: application/json' \
    --data-binary "$2" -w '\n%{http_code}' "$BASE$1")" || fail "POST $1: request failed"
  CODE="${resp##*$'\n'}"
  BODY="${resp%$'\n'*}"
}

resp="$(curl -sS --max-time 20 -w '\n%{http_code}' "$BASE/health")" || fail 'GET /health: request failed'
[ "${resp##*$'\n'}" = 200 ] || fail "GET /health -> ${resp##*$'\n'}"
echo 'ok  GET /health 200'

[ -d "$APP/node_modules" ] || fail "no node_modules in $APP"
mkdir -p "$JOBS"
mkdir -m 700 "$JOB"
mkdir -p "$JOB/src" "$JOB/public"

cat >"$JOB/package.json" <<'JSON'
{ "name": "smoke-render", "private": true, "type": "module" }
JSON
cat >"$JOB/src/index.ts" <<'TS'
import { registerRoot } from 'remotion'
import { Root } from './Root'

registerRoot(Root)
TS
cat >"$JOB/src/Root.tsx" <<'TSX'
import { AbsoluteFill, Composition, interpolate, useCurrentFrame } from 'remotion'

const Fixture = () => {
  const frame = useCurrentFrame()
  const x = interpolate(frame, [0, 59], [0, 100])
  return (
    <AbsoluteFill style={{ background: '#101418', color: '#fff', fontSize: 72 }}>
      <div style={{ position: 'absolute', left: `${x}%`, top: '45%' }}>smoke</div>
    </AbsoluteFill>
  )
}

export const Root = () => (
  <Composition id="Reel" component={Fixture} durationInFrames={60} fps={30} width={540} height={960} />
)
TSX

# Hard links share the install's node_modules at no disk cost; copy where links are unsupported.
cp -al "$APP/node_modules" "$JOB/node_modules" 2>/dev/null || cp -a "$APP/node_modules" "$JOB/node_modules"
# The server runs as the studio user and needs to own what it writes into.
if [ "$(id -u)" = 0 ] && id studio >/dev/null 2>&1; then
  chown studio:studio "$JOB" "$JOB/package.json" "$JOB/src" "$JOB/src/"* "$JOB/public"
fi

post /render "$(jq -cn --arg p "$JOB" '{project: $p, composition: "Reel", out: "out/reel.mp4"}')"
[ "$CODE" = 200 ] || fail "POST /render -> $CODE: $(printf '%s' "$BODY" | head -c 300)"
echo 'ok  POST /render 200'

post /encode "$(jq -cn --arg p "$JOB" \
  '{project: $p, crf: 23, maxBytes: 20000000, input: "out/reel.mp4", out: "out/final.mp4", poster: "out/poster.jpg"}')"
[ "$CODE" = 200 ] || fail "POST /encode -> $CODE: $(printf '%s' "$BODY" | head -c 300)"
echo 'ok  POST /encode 200'

[ -s "$JOB/out/final.mp4" ] || fail 'final.mp4 is missing or empty'
echo "ok  final.mp4 $(wc -c <"$JOB/out/final.mp4" | tr -d ' ') bytes"
echo 'render smoke: ok'
