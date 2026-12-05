#!/usr/bin/env bash
# Smoke test for the research service. Fails (non-zero) on any unexpected status or a failed job.
#
#   ssh reelset-studio 'bash -s' < scripts/smoke/studio/research.sh
#   scripts/smoke/studio/research.sh                 from the box, or against a local compose stack
#
# Checks GET /health, then submits one dump-mode job with a single query and polls until it is
# done (it costs a fraction of a cent and takes about 30 s). The service is single-flight: run it
# when the box is idle. The token comes from RESEARCH_TOKEN, STUDIO_BOX_TOKEN (the box uses the
# same value for both) or the box env file, and is never printed.
set -euo pipefail

BASE="${RESEARCH_URL:-http://127.0.0.1:8088}"
ENV_FILE="${STUDIO_ENV_FILE:-/etc/reelset/studio.env}"
POLL_S="${SMOKE_POLL_S:-3}"
TIMEOUT_S="${SMOKE_TIMEOUT_S:-240}"
TOKEN="${RESEARCH_TOKEN:-${STUDIO_BOX_TOKEN:-}}"
if [ -z "$TOKEN" ] && [ -r "$ENV_FILE" ]; then
  TOKEN="$(grep -m1 '^STUDIO_BOX_TOKEN=' "$ENV_FILE" | cut -d= -f2- || true)"
fi
[ -n "$TOKEN" ] || { echo 'research smoke: RESEARCH_TOKEN or STUDIO_BOX_TOKEN is not set' >&2; exit 1; }

fail() { echo "research smoke: FAIL: $*" >&2; exit 1; }

AUTH_CFG="$(mktemp)"
trap 'rm -f "$AUTH_CFG"' EXIT
chmod 600 "$AUTH_CFG"
printf 'header = "Authorization: Bearer %s"\n' "$TOKEN" >"$AUTH_CFG"

# http METHOD PATH [auth [JSON]]: sets CODE and BODY
http() {
  local args=(-sS --max-time 30 -X "$1" -w '\n%{http_code}') resp
  if [ "${3:-}" = auth ]; then
    args+=(-K "$AUTH_CFG")
  fi
  if [ -n "${4:-}" ]; then args+=(-H 'Content-Type: application/json' --data-binary "$4"); fi
  resp="$(curl "${args[@]}" "$BASE$2")" || fail "$1 $2: request failed"
  CODE="${resp##*$'\n'}"
  BODY="${resp%$'\n'*}"
}

http GET /health
[ "$CODE" = 200 ] || fail "GET /health -> $CODE"
echo 'ok  GET /health 200'

job="$(jq -cn '{
  itemId: "smoke-research", title: "Cloudflare Tunnel", kind: "article",
  canonicalUrl: "https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/",
  mentions: [], mode: "dump", queries: ["cloudflare tunnel cloudflared"],
  budget: {maxUsd: 0.05, maxSearches: 1, maxPages: 2, targetChars: 4000}
}')"
http POST /v1/dossier auth "$job"
[ "$CODE" = 202 ] || fail "POST /v1/dossier -> $CODE (want 202)"
id="$(printf '%s' "$BODY" | jq -r '.jobId // empty')"
[ -n "$id" ] || fail 'POST /v1/dossier returned no jobId'
echo 'ok  POST /v1/dossier 202'

deadline=$(( $(date +%s) + TIMEOUT_S ))
while :; do
  http GET "/v1/jobs/$id" auth
  [ "$CODE" = 200 ] || fail "GET /v1/jobs/<id> -> $CODE"
  status="$(printf '%s' "$BODY" | jq -r '.status // empty')"
  case "$status" in
    done) break ;;
    failed) fail "job failed: $(printf '%s' "$BODY" | jq -r '.error // "no error given"')" ;;
  esac
  [ "$(date +%s)" -lt "$deadline" ] || fail "job still '$status' after ${TIMEOUT_S}s"
  sleep "$POLL_S"
done
echo 'ok  job done'
echo 'research smoke: ok'
