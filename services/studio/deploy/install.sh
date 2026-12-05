#!/usr/bin/env bash
# Installs or updates the studio box (Hetzner CX23, Ubuntu 26.04). Safe to re-run.
#
#   services/studio/deploy/install.sh <ssh-host>     from a checkout: syncs, then installs over ssh
#   install.sh --on-box                              the box side (runs as root on the box)
#   install.sh --check-env <file>                    checks the required names, prints no values
#
# Needs root on the box. It never writes or prints a secret: /etc/reelset/studio.env must already
# hold the four names below (tunnel-setup.sh writes TUNNEL_TOKEN; the others are set by hand).
# Ubuntu 26.04 quirks handled here: Rust coreutils (no `install /dev/stdin`), t64 package names,
# system Python 3.14 (so the venv is made by uv with 3.12).
set -euo pipefail

REQUIRED_NAMES=(DEEPSEEK_API_KEY CLAUDE_API_KEY STUDIO_BOX_TOKEN TUNNEL_TOKEN)
SECRETS=/etc/reelset/studio.env
OPT=/opt/studio
APP="$OPT/app"
RESEARCH="$OPT/research"
VENV="$OPT/venv"
JOBS=/srv/studio/jobs
NODE_MAJOR="${NODE_MAJOR:-22}"
SWAP_GB="${SWAP_GB:-4}"
CRAFT_RENDER_PORT="${CRAFT_RENDER_PORT:-3124}"
UNITS=(studio-api.service craft-render.service research.service cloudflared.service prune.service prune.timer)

log() { printf '\n[install %s] %s\n' "$(date -u +%H:%M:%S)" "$*"; }
die() { printf 'install: %s\n' "$*" >&2; exit 1; }

check_env() {
  local file="$1" name missing=()
  [ -f "$file" ] || die "no env file at $file"
  for name in "${REQUIRED_NAMES[@]}"; do
    if [ "$(grep -c "^${name}=." "$file" || true)" -lt 1 ]; then missing+=("$name"); fi
  done
  if [ ${#missing[@]} -gt 0 ]; then
    die "$file is missing or has empty: ${missing[*]} (run tunnel-setup.sh for TUNNEL_TOKEN)"
  fi
}

usage() {
  echo 'usage: install.sh <ssh-host> | --on-box | --check-env <file>' >&2
  exit 2
}

driver() {
  local host="$1" here repo
  here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
  repo="$(cd "$here/../../.." && pwd)"
  [ -d "$repo/services/studio" ] && [ -d "$repo/services/research" ] || die "not a reelset checkout: $repo"
  [ -f "$here/studio-api.service" ] || die 'deploy/studio-api.service is missing (Task 11 writes it)'

  [ "$(ssh -o BatchMode=yes "$host" 'id -u')" = 0 ] || die "$host: ssh in as root"
  log "dirs on $host"
  # shellcheck disable=SC2029  # the paths are meant to expand here
  ssh "$host" "mkdir -p $APP $RESEARCH"

  log "rsync services/studio -> $host:$APP"
  rsync -az --delete \
    --exclude node_modules --exclude out --exclude .DS_Store --exclude '.env' --exclude '.env.*' \
    "$repo/services/studio/" "$host:$APP/"
  log "rsync services/research -> $host:$RESEARCH"
  rsync -az --delete \
    --exclude tests --exclude .venv --exclude __pycache__ --exclude .pytest_cache \
    --exclude .DS_Store --exclude '.env' --exclude '.env.*' \
    "$repo/services/research/" "$host:$RESEARCH/"

  # shellcheck disable=SC2029
  ssh "$host" "bash $APP/deploy/install.sh --on-box"
}

ensure_packages() {
  log 'packages'
  export DEBIAN_FRONTEND=noninteractive
  local want=(rsync jq curl ca-certificates openssl ffmpeg docker.io docker-compose-v2 docker-buildx) pkg need=()
  for pkg in "${want[@]}"; do
    dpkg -s "$pkg" >/dev/null 2>&1 || need+=("$pkg")
  done
  if [ ${#need[@]} -gt 0 ]; then
    apt-get update -q
    apt-get install -y -q --no-install-recommends "${need[@]}"
  fi
  systemctl enable --now docker
}

ensure_cloudflared() {
  command -v cloudflared >/dev/null 2>&1 && { log "cloudflared $(cloudflared --version | head -1)"; return; }
  log 'cloudflared from the Cloudflare apt repo'
  mkdir -p /usr/share/keyrings
  chmod 755 /usr/share/keyrings
  curl -fsSL https://pkg.cloudflare.com/cloudflare-main.gpg -o /usr/share/keyrings/cloudflare-main.gpg
  echo 'deb [signed-by=/usr/share/keyrings/cloudflare-main.gpg] https://pkg.cloudflare.com/cloudflared any main' \
    >/etc/apt/sources.list.d/cloudflared.list
  apt-get update -q
  DEBIAN_FRONTEND=noninteractive apt-get install -y -q cloudflared
}

ensure_users_and_dirs() {
  log 'users and dirs'
  id studio >/dev/null 2>&1 || useradd --system --create-home --home-dir /srv/studio --shell /bin/bash studio
  id cloudflared >/dev/null 2>&1 || useradd --system --no-create-home --shell /usr/sbin/nologin cloudflared
  mkdir -p "$JOBS" /etc/cloudflared
  chown studio:studio /srv/studio "$JOBS"
  chmod 700 /srv/studio/jobs
  chown -R studio:studio "$APP"
  chown root:studio /etc/reelset "$SECRETS"
  chmod 750 /etc/reelset
  chmod 640 "$SECRETS"
}

ensure_node() {
  local have
  have="$(/usr/local/bin/node --version 2>/dev/null || node --version 2>/dev/null || true)"
  if [[ "$have" == v${NODE_MAJOR}.* ]]; then log "node $have"; return; fi
  log "node $NODE_MAJOR"
  local arch ver tmp
  case "$(uname -m)" in x86_64) arch=x64 ;; aarch64) arch=arm64 ;; *) die "unsupported arch $(uname -m)" ;; esac
  ver="$(curl -fsSL https://nodejs.org/dist/index.json | jq -r --arg m "v${NODE_MAJOR}." '[.[] | select(.version | startswith($m))][0].version')"
  tmp="$(mktemp -d)"
  curl -fsSL -o "$tmp/node.tar.xz" "https://nodejs.org/dist/${ver}/node-${ver}-linux-${arch}.tar.xz"
  curl -fsSL -o "$tmp/SHASUMS256.txt" "https://nodejs.org/dist/${ver}/SHASUMS256.txt"
  (cd "$tmp" && grep " node-${ver}-linux-${arch}.tar.xz\$" SHASUMS256.txt | sed 's/node-.*$/node.tar.xz/' | sha256sum -c -)
  tar -xJf "$tmp/node.tar.xz" -C /usr/local --strip-components=1 --exclude='*.md' --exclude=LICENSE
  rm -rf "$tmp"
}

ensure_venv() {
  if "$VENV/bin/python" -c 'import edge_tts' >/dev/null 2>&1; then log 'venv has edge-tts'; return; fi
  log 'venv with edge-tts (uv, Python 3.12)'
  command -v uv >/dev/null 2>&1 || die 'uv is not installed (see /opt/studio/setup.sh)'
  [ -x "$VENV/bin/python" ] || uv venv --python 3.12 "$VENV"
  uv pip install --python "$VENV/bin/python" edge-tts
}

as_studio() { runuser -u studio -- env HOME=/srv/studio bash -c "$1"; }

ensure_app_deps() {
  log 'npm ci (services/studio)'
  local want have=''
  want="$(sha256sum "$APP/package-lock.json" | cut -d' ' -f1)"
  [ -f "$APP/node_modules/.lock-sha" ] && have="$(cat "$APP/node_modules/.lock-sha")"
  if [ "$want" != "$have" ]; then
    as_studio "cd $APP && npm ci --no-audit --no-fund --loglevel=error"
    printf '%s' "$want" | as_studio "cat > $APP/node_modules/.lock-sha"
  else
    log 'node_modules already match package-lock.json'
  fi
  log 'chrome headless shell for the render server'
  as_studio "cd $APP && node -e \"import('@remotion/renderer').then((m) => m.ensureBrowser())\""
}

ensure_research_image() {
  log 'research images (docker compose build, can take minutes the first time)'
  (cd "$RESEARCH" && docker compose --env-file /dev/null build)
}

install_units() {
  log 'systemd units'
  local u d="$APP/deploy"
  for u in "${UNITS[@]}"; do
    [ -f "$d/$u" ] || die "missing $d/$u"
    cp "$d/$u" "/etc/systemd/system/$u"
    chmod 644 "/etc/systemd/system/$u"
  done
  cp "$d/cloudflared.yml" /etc/cloudflared/config.yml
  chmod 644 /etc/cloudflared/config.yml
  chmod 755 "$d"/derive-env.sh "$d"/prune.sh "$d"/swap.sh

  # The haiku runner's studio-render.service owns 3123; the craft render server gets its own port.
  mkdir -p /etc/systemd/system/craft-render.service.d /etc/systemd/system/studio-api.service.d
  printf '[Service]\nEnvironment=RENDER_PORT=%s\n' "$CRAFT_RENDER_PORT" \
    >/etc/systemd/system/craft-render.service.d/10-port.conf
  printf '[Service]\nEnvironment=RENDER_URL=http://127.0.0.1:%s\n' "$CRAFT_RENDER_PORT" \
    >/etc/systemd/system/studio-api.service.d/10-render-url.conf
  systemctl daemon-reload
  systemctl enable studio-api.service craft-render.service research.service cloudflared.service prune.timer >/dev/null
}

start_all() {
  log 'start'
  systemctl restart craft-render.service research.service studio-api.service cloudflared.service
  systemctl start prune.timer
}

wait_http() {
  local name="$1" url="$2" tries="$3"
  for _ in $(seq 1 "$tries"); do
    if curl -fsS --max-time 3 "$url" >/dev/null 2>&1; then log "$name is up"; return 0; fi
    sleep 2
  done
  journalctl -u "$name" -n 30 --no-pager >&2 || true
  die "$name did not answer at $url"
}

on_box() {
  [ "$(id -u)" -eq 0 ] || die 'run as root'
  check_env "$SECRETS"
  ensure_packages
  ensure_cloudflared
  ensure_users_and_dirs
  log "swap ${SWAP_GB} GB"
  bash "$APP/deploy/swap.sh" "$SWAP_GB"
  ensure_node
  ensure_venv
  ensure_app_deps
  ensure_research_image
  install_units
  start_all
  wait_http craft-render "http://127.0.0.1:${CRAFT_RENDER_PORT}/health" 60
  wait_http research http://127.0.0.1:8088/health 90
  wait_http studio-api http://127.0.0.1:3200/health 60
  systemctl is-active cloudflared.service >/dev/null || die 'cloudflared is not active'
  log 'done. Smoke: scripts/smoke/studio/{research,api,render}.sh'
}

case "${1:-}" in
  --check-env) [ $# -eq 2 ] || usage; check_env "$2" ;;
  --on-box) on_box ;;
  '' | -*) usage ;;
  *) driver "$1" ;;
esac
