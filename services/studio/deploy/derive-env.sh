#!/usr/bin/env bash
# Called by systemd (ExecStartPre=+) as root. Builds a per-service env file under /run (tmpfs, mode
# 600) from /etc/reelset/studio.env, so no second copy of a secret ever lands on disk and the
# install script never has to write one. Prints names on failure, never values.
#
#   derive-env.sh research     -> $OUT/.env, linked as <research project>/.env for compose
#   derive-env.sh cloudflared  -> $OUT/env with TUNNEL_TOKEN only
set -euo pipefail

SRC="${STUDIO_ENV_FILE:-/etc/reelset/studio.env}"
kind="${1:-}"

die() { printf 'derive-env: %s\n' "$*" >&2; exit 1; }

get() { grep -m1 "^$1=" "$SRC" 2>/dev/null | cut -d= -f2- || true; }

need() {
  local missing=() name
  for name in "$@"; do
    [ -n "$(get "$name")" ] || missing+=("$name")
  done
  [ ${#missing[@]} -eq 0 ] || die "missing or empty in ${SRC}: ${missing[*]}"
}

write_private() {
  local dest="$1" tmp
  mkdir -p "$(dirname "$dest")"
  tmp="$(mktemp "$dest.XXXXXX")"
  cat >"$tmp"
  chmod 600 "$tmp"
  mv -f "$tmp" "$dest"
}

[ -f "$SRC" ] || die "no env file at $SRC"

case "$kind" in
  research)
    need CLAUDE_API_KEY STUDIO_BOX_TOKEN
    out="${DERIVE_OUT_DIR:-/run/research}"
    project="${RESEARCH_PROJECT_DIR:-/opt/studio/research}"
    token="$(get STUDIO_BOX_TOKEN)"
    # Stable across restarts, different from every other secret.
    searxng="$(printf 'searxng:%s' "$token" | openssl dgst -sha256 | awk '{print $NF}')"
    umask 077
    {
      printf 'ANTHROPIC_API_KEY=%s\n' "$(get CLAUDE_API_KEY)"
      printf 'RESEARCH_TOKEN=%s\n' "$token"
      printf 'SEARXNG_SECRET=%s\n' "$searxng"
    } | write_private "$out/.env"
    ln -sfn "$out/.env" "$project/.env"
    ;;
  cloudflared)
    need TUNNEL_TOKEN
    out="${DERIVE_OUT_DIR:-/run/cloudflared}"
    umask 077
    printf 'TUNNEL_TOKEN=%s\n' "$(get TUNNEL_TOKEN)" | write_private "$out/env"
    chown cloudflared "$out/env" 2>/dev/null || true
    ;;
  *) die 'usage: derive-env.sh research|cloudflared' ;;
esac
