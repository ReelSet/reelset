#!/usr/bin/env bash
# Smoke test for the studio box API. Fails (non-zero) on any unexpected status.
#
#   scripts/smoke/studio/api.sh                      from the box (loopback)
#   STUDIO_API_URL=https://studio.reelset.app STUDIO_BOX_TOKEN=... scripts/smoke/studio/api.sh
#   ssh reelset-studio 'bash -s' < scripts/smoke/studio/api.sh
#
# Checks: GET /health is 200; GET /render/x without a token is 401; with the token it is 200 and
# {"state":"absent"}. The token comes from STUDIO_BOX_TOKEN or from the box env file
# (STUDIO_ENV_FILE, default /etc/reelset/studio.env) and is never printed.
set -euo pipefail

BASE="${STUDIO_API_URL:-http://127.0.0.1:3200}"
ENV_FILE="${STUDIO_ENV_FILE:-/etc/reelset/studio.env}"
TOKEN="${STUDIO_BOX_TOKEN:-}"
if [ -z "$TOKEN" ] && [ -r "$ENV_FILE" ]; then
  TOKEN="$(grep -m1 '^STUDIO_BOX_TOKEN=' "$ENV_FILE" | cut -d= -f2- || true)"
fi
[ -n "$TOKEN" ] || { echo 'api smoke: STUDIO_BOX_TOKEN is not set and not in the env file' >&2; exit 1; }

fail() { echo "api smoke: FAIL: $*" >&2; exit 1; }

AUTH_CFG="$(mktemp)"
trap 'rm -f "$AUTH_CFG"' EXIT
chmod 600 "$AUTH_CFG"
printf 'header = "Authorization: Bearer %s"\n' "$TOKEN" >"$AUTH_CFG"

# http METHOD PATH [auth]: sets CODE and BODY
http() {
  local args=(-sS --max-time 20 -X "$1" -w '\n%{http_code}') resp
  if [ "${3:-}" = auth ]; then
    args+=(-K "$AUTH_CFG")
  fi
  resp="$(curl "${args[@]}" "$BASE$2")" || fail "$1 $2: request failed"
  CODE="${resp##*$'\n'}"
  BODY="${resp%$'\n'*}"
}

http GET /health
[ "$CODE" = 200 ] || fail "GET /health -> $CODE"
echo 'ok  GET /health 200'

http GET /render/x
[ "$CODE" = 401 ] || fail "GET /render/x without a token -> $CODE (want 401)"
echo 'ok  GET /render/x without a token 401'

http GET /render/x auth
[ "$CODE" = 200 ] || fail "GET /render/x with the token -> $CODE (want 200)"
state="$(printf '%s' "$BODY" | jq -r '.state // empty' 2>/dev/null || true)"
[ "$state" = absent ] || fail "GET /render/x state is '${state:-none}' (want absent)"
echo 'ok  GET /render/x with the token 200 absent'
echo 'api smoke: ok'
