#!/usr/bin/env bash
# Daily housekeeping, run by prune.timer as root. The API removes its own job dirs after a download,
# a timeout, or six hours; this is the backstop for dirs it missed.
#
#   prune.sh [--dry-run]
#
# Env: PRUNE_JOBS_DIR (default /srv/studio/jobs), PRUNE_JOBS_HOURS (default 24), PRUNE_SKIP_DOCKER=1.
# A job dir is left alone when it holds a .studio dir (a haiku-runner reel) or a .keep file.
set -euo pipefail

JOBS="${PRUNE_JOBS_DIR:-/srv/studio/jobs}"
HOURS="${PRUNE_JOBS_HOURS:-24}"
DRY=0
[ "${1:-}" = --dry-run ] && DRY=1

log() { printf '[prune] %s\n' "$*"; }

if [ -d "$JOBS" ]; then
  mins=$((HOURS * 60))
  while IFS= read -r dir; do
    [ -n "$dir" ] || continue
    if [ -d "$dir/.studio" ] || [ -e "$dir/.keep" ]; then
      log "keep $(basename "$dir") (marked)"
      continue
    fi
    if [ "$DRY" = 1 ]; then
      log "would remove job dir $(basename "$dir")"
    else
      rm -rf -- "$dir"
      log "removed job dir $(basename "$dir")"
    fi
  done < <(find "$JOBS" -mindepth 1 -maxdepth 1 -type d -mmin +"$mins")
else
  log "no jobs dir at $JOBS"
fi

if [ "${PRUNE_SKIP_DOCKER:-0}" != 1 ] && command -v docker >/dev/null 2>&1; then
  if [ "$DRY" = 1 ]; then
    log 'would run: docker image prune -f; docker builder prune -f --filter until=168h'
  else
    docker image prune -f >/dev/null || log 'docker image prune failed'
    docker builder prune -f --filter until=168h >/dev/null || log 'docker builder prune failed'
  fi
fi

if [ "$DRY" != 1 ] && [ -d "$JOBS" ]; then
  log "disk: $(df -h "$JOBS" | awk 'NR==2 {print $4 " free of " $2}')"
fi
