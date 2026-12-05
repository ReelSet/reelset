#!/usr/bin/env bash
# Creates or reuses the remotely-managed Cloudflare Tunnel "reelset-studio", sets its ingress,
# points the proxied CNAME studio.reelset.app at it, and writes the tunnel token into
# /etc/reelset/studio.env on the box over ssh. Safe to re-run.
#
#   tunnel-setup.sh [--dry-run] [--env-file <path>] [--host <ssh-alias>]
#
# Reads CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID, CLOUDFLARE_ZONE_ID from the environment or
# from the env file (default: <repo>/.env.local). Nothing secret is ever printed: --dry-run shows
# the calls with credentials redacted, and the tunnel token only travels over ssh stdin.
set -euo pipefail

TUNNEL_NAME="${TUNNEL_NAME:-reelset-studio}"
PUBLIC_HOST="${STUDIO_HOSTNAME:-studio.reelset.app}"
ORIGIN="${STUDIO_ORIGIN:-http://127.0.0.1:3200}"
SSH_HOST="${STUDIO_SSH_HOST:-reelset-studio}"
API="${CLOUDFLARE_API_BASE:-https://api.cloudflare.com/client/v4}"
REMOTE_ENV=/etc/reelset/studio.env
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ENV_FILE="$HERE/../../../.env.local"
DRY=0

die() { printf 'tunnel-setup: %s\n' "$*" >&2; exit 1; }
log() { printf 'tunnel-setup: %s\n' "$*"; }

while [ $# -gt 0 ]; do
  case "$1" in
    --dry-run) DRY=1 ;;
    --env-file) ENV_FILE="${2:?--env-file needs a path}"; shift ;;
    --host) SSH_HOST="${2:?--host needs an ssh alias}"; shift ;;
    -h | --help) sed -n '2,10p' "$0"; exit 0 ;;
    *) die "unknown argument: $1" ;;
  esac
  shift
done

command -v jq >/dev/null || die 'jq is required'
command -v curl >/dev/null || die 'curl is required'

load_var() {
  local name="$1" line value
  if [ -n "${!name:-}" ]; then return 0; fi
  [ -f "$ENV_FILE" ] || return 0
  line="$(grep -m1 "^${name}=" "$ENV_FILE" || true)"
  [ -n "$line" ] || return 0
  value="${line#*=}"
  value="${value%\"}"; value="${value#\"}"; value="${value%\'}"; value="${value#\'}"
  export "$name=$value"
}

missing=()
for name in CLOUDFLARE_API_TOKEN CLOUDFLARE_ACCOUNT_ID CLOUDFLARE_ZONE_ID; do
  load_var "$name"
  [ -n "${!name:-}" ] || missing+=("$name")
done
if [ ${#missing[@]} -gt 0 ]; then
  die "missing in ${ENV_FILE##*/} or the environment: ${missing[*]}"
fi

INGRESS="$(jq -cn --arg h "$PUBLIC_HOST" --arg s "$ORIGIN" \
  '{config: {ingress: [{hostname: $h, service: $s}, {service: "http_status:404"}]}}')"

redact() { printf '%s' "$1" | sed -e "s|${CLOUDFLARE_ACCOUNT_ID}|<account-id>|g" -e "s|${CLOUDFLARE_ZONE_ID}|<zone-id>|g"; }

# api METHOD PATH [JSON]: prints the .result of a successful call; exits on any error.
# The bearer token goes to curl through a process-substitution config, never through argv.
api() {
  local method="$1" path="$2" body="${3:-}" resp code json
  local args=(-sS --max-time 30 -X "$method" -w '\n%{http_code}'
    -K <(printf 'header = "Authorization: Bearer %s"\n' "$CLOUDFLARE_API_TOKEN")
    -H 'Content-Type: application/json')
  if [ -n "$body" ]; then args+=(--data-binary "$body"); fi
  resp="$(curl "${args[@]}" "$API$path")" || die "request failed: $method $(redact "$path")"
  code="${resp##*$'\n'}"
  json="${resp%$'\n'*}"
  if [ "${code:0:1}" != 2 ] || [ "$(printf '%s' "$json" | jq -r '.success // false')" != true ]; then
    printf 'tunnel-setup: %s %s -> HTTP %s: %s\n' "$method" "$(redact "$path")" "$code" \
      "$(printf '%s' "$json" | jq -r '[.errors[]?.message] | join("; ")' 2>/dev/null || true)" >&2
    exit 1
  fi
  printf '%s' "$json" | jq -c '.result'
}

dry() {
  local method="$1" path="$2" body="${3:-}"
  printf '%s %s\n    header: Authorization: Bearer [REDACTED]\n' "$method" "$(redact "$API$path")"
  if [ -n "$body" ]; then printf '    body: %s\n' "$body"; fi
}

# shellcheck disable=SC2016  # runs on the box: nothing here may expand locally
remote_script='set -eu
IFS= read -r tok
f=/etc/reelset/studio.env
[ -n "$tok" ] || { echo "empty tunnel token" >&2; exit 1; }
umask 077
tmp=$(mktemp /etc/reelset/.studio.env.XXXXXX)
trap "rm -f \"$tmp\"" EXIT
{ [ -f "$f" ] && awk "!/^TUNNEL_TOKEN=/" "$f"; printf "TUNNEL_TOKEN=%s\n" "$tok"; } > "$tmp"
chown root:studio "$tmp"
chmod 640 "$tmp"
mv -f "$tmp" "$f"
trap - EXIT
echo "TUNNEL_TOKEN written (640 root:studio)"'

ACC="/accounts/${CLOUDFLARE_ACCOUNT_ID}"
ZONE="/zones/${CLOUDFLARE_ZONE_ID}"

if [ "$DRY" = 1 ]; then
  log "dry run: no network calls, no ssh. Credentials and ids are redacted."
  dry GET "$ACC/cfd_tunnel?name=${TUNNEL_NAME}&is_deleted=false"
  log "  (reuse the tunnel when one is found, otherwise:)"
  dry POST "$ACC/cfd_tunnel" "$(jq -cn --arg n "$TUNNEL_NAME" '{name: $n, config_src: "cloudflare"}')"
  dry PUT "$ACC/cfd_tunnel/<tunnel-id>/configurations" "$INGRESS"
  dry GET "$ZONE/dns_records?name=${PUBLIC_HOST}"
  log "  (update the record when a CNAME exists, otherwise create it; a non-CNAME record stops the run:)"
  dns_body="$(jq -cn --arg n "$PUBLIC_HOST" \
    '{type: "CNAME", name: $n, content: "<tunnel-id>.cfargotunnel.com", proxied: true, ttl: 1}')"
  dry POST "$ZONE/dns_records" "$dns_body"
  dry PUT "$ZONE/dns_records/<record-id>" "$dns_body"
  dry GET "$ACC/cfd_tunnel/<tunnel-id>/token"
  log "ssh $SSH_HOST: set TUNNEL_TOKEN in $REMOTE_ENV (mode 640 root:studio); the token is read from stdin and never printed"
  exit 0
fi

log "looking for tunnel $TUNNEL_NAME"
found="$(api GET "$ACC/cfd_tunnel?name=${TUNNEL_NAME}&is_deleted=false")"
tunnel_id="$(printf '%s' "$found" | jq -r --arg n "$TUNNEL_NAME" '[.[] | select(.name == $n)][0].id // empty')"
if [ -z "$tunnel_id" ]; then
  tunnel_id="$(api POST "$ACC/cfd_tunnel" \
    "$(jq -cn --arg n "$TUNNEL_NAME" '{name: $n, config_src: "cloudflare"}')" | jq -r '.id')"
  [ -n "$tunnel_id" ] && [ "$tunnel_id" != null ] || die 'tunnel create returned no id'
  log "created tunnel $TUNNEL_NAME"
else
  log "reusing tunnel $TUNNEL_NAME"
fi

api PUT "$ACC/cfd_tunnel/$tunnel_id/configurations" "$INGRESS" >/dev/null
log "ingress set: $PUBLIC_HOST -> $ORIGIN, everything else 404"

dns_body="$(jq -cn --arg n "$PUBLIC_HOST" --arg c "${tunnel_id}.cfargotunnel.com" \
  '{type: "CNAME", name: $n, content: $c, proxied: true, ttl: 1}')"
records="$(api GET "$ZONE/dns_records?name=${PUBLIC_HOST}")"
other="$(printf '%s' "$records" | jq -r '[.[] | select(.type != "CNAME")][0].type // empty')"
[ -z "$other" ] || die "$PUBLIC_HOST already has a $other record, not a CNAME: remove it first (conflict)"
record_id="$(printf '%s' "$records" | jq -r '[.[] | select(.type == "CNAME")][0].id // empty')"
if [ -n "$record_id" ]; then
  api PUT "$ZONE/dns_records/$record_id" "$dns_body" >/dev/null
  log "updated CNAME $PUBLIC_HOST"
else
  api POST "$ZONE/dns_records" "$dns_body" >/dev/null
  log "created CNAME $PUBLIC_HOST"
fi

token="$(api GET "$ACC/cfd_tunnel/$tunnel_id/token" | jq -r '.')"
[ -n "$token" ] && [ "$token" != null ] || die 'no tunnel token returned'
printf '%s\n' "$token" | ssh -o BatchMode=yes "$SSH_HOST" "$remote_script"
unset token
log "done. On the box, restart the tunnel to pick up a new token: systemctl restart cloudflared"
