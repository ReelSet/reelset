#!/usr/bin/env bash
# Ensures a swap file of at least SWAP_GB (default 4) at /swapfile, listed in fstab, with
# vm.swappiness=10. A render runs on swap by design (see README). Idempotent, needs root.
set -euo pipefail

SWAP_GB="${1:-${SWAP_GB:-4}}"
FILE="${SWAP_FILE:-/swapfile}"
log() { printf '[swap] %s\n' "$*"; }

[ "$(id -u)" -eq 0 ] || { echo 'swap.sh: run as root' >&2; exit 1; }

want_bytes=$((SWAP_GB * 1024 * 1024 * 1024))
have_bytes=0
if [ -f "$FILE" ]; then have_bytes="$(stat -c %s "$FILE")"; fi

if [ "$have_bytes" -lt "$want_bytes" ]; then
  log "resizing $FILE from $((have_bytes / 1024 / 1024)) MiB to ${SWAP_GB} GiB"
  if swapon --show=NAME --noheadings | grep -x "$FILE" >/dev/null; then swapoff "$FILE"; fi
  rm -f "$FILE"
  fallocate -l "${SWAP_GB}G" "$FILE"
  chmod 600 "$FILE"
  mkswap "$FILE" >/dev/null
else
  log "$FILE is $((have_bytes / 1024 / 1024 / 1024)) GiB or more, keeping it"
fi
if ! swapon --show=NAME --noheadings | grep -x "$FILE" >/dev/null; then swapon "$FILE"; fi

grep -q "^$FILE " /etc/fstab || echo "$FILE none swap sw 0 0" >>/etc/fstab
echo 'vm.swappiness=10' >/etc/sysctl.d/99-studio.conf
sysctl -q --system >/dev/null
swapon --show
