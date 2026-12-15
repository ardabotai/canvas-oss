#!/usr/bin/env bash
# Pull-based Nova deploy, run by nova-update.timer on the host.
#
# CI pushes ghcr.io/ardabotai/nova-{web,connections,preview}:sha-<commit> and an
# approved promotion moves :production. This script pulls :production and, when
# it names a new revision, recreates only the app services, checks health and
# rolls back to the previous images on failure. A failed revision is recorded
# and not retried until a newer one is promoted.
#
# It never builds, never runs `down`, never removes volumes or orphans (the
# `direct` ingress), and never touches edge/tunnel. It never prints resolved
# Compose configuration, which contains runtime secrets.
set -euo pipefail

CONFIG="${NOVA_UPDATE_CONFIG:-/etc/nova/update.env}"
if [ -r "$CONFIG" ]; then
  # shellcheck source=/dev/null
  . "$CONFIG"
fi

APP_DIR="${NOVA_APP_DIR:-/opt/nova/app}"
ENV_FILE="${NOVA_ENV_FILE:-/opt/nova/secrets/runtime.env}"
STATE_DIR="${NOVA_UPDATE_STATE_DIR:-/var/lib/nova-update}"
COMPOSE_FILES="${NOVA_COMPOSE_FILES:-Web/deploy/compose.yaml Web/deploy/compose.direct.yaml Web/deploy/compose.images.yaml}"
HEALTH_URL="${NOVA_HEALTH_URL:-https://nova.ardabot.ai/healthz}"
HEALTH_ATTEMPTS="${NOVA_HEALTH_ATTEMPTS:-36}"
HEALTH_INTERVAL="${NOVA_HEALTH_INTERVAL:-5}"
REGISTRY="${NOVA_IMAGE_REGISTRY:-ghcr.io/ardabotai}"
TAG="${NOVA_IMAGE_TAG:-production}"

log() { printf 'nova-update: %s\n' "$*" >&2; }

SERVICES=(connections web)
case " $COMPOSE_FILES " in
  *compose.preview.yaml*) SERVICES+=(preview) ;;
esac

compose() {
  local args=(--env-file "$ENV_FILE")
  local file
  for file in $COMPOSE_FILES; do args+=(-f "$file"); done
  docker compose "${args[@]}" "$@"
}

# Must match compose.images.yaml / compose.preview-images.yaml.
image_ref() { printf '%s/nova-%s:%s' "$REGISTRY" "$1" "$TAG"; }

running_image() {
  local cid
  cid="$(compose ps -q "$1" 2>/dev/null || true)"
  [ -n "$cid" ] || return 0
  docker inspect --format '{{.Image}}' "$cid" 2>/dev/null || true
}

local_image() { docker image inspect --format '{{.Id}}' "$1" 2>/dev/null || true; }

revision() {
  docker image inspect --format '{{index .Config.Labels "org.opencontainers.image.revision"}}' "$1" 2>/dev/null || true
}

# Point the deploy tags back at what is running, so a manual `compose up`
# never starts a pulled image this script declined.
restore_tags() {
  local s
  for s in "${SERVICES[@]}"; do
    if [ -n "${BEFORE[$s]}" ]; then docker tag "${BEFORE[$s]}" "$(image_ref "$s")"; fi
  done
}

service_ready() {
  local cid state
  cid="$(compose ps -q "$1" 2>/dev/null || true)"
  [ -n "$cid" ] || return 1
  if [ "$1" = web ]; then
    state="$(docker inspect --format '{{.State.Health.Status}}' "$cid" 2>/dev/null || true)"
    [ "$state" = healthy ]
  else
    state="$(docker inspect --format '{{.State.Status}}' "$cid" 2>/dev/null || true)"
    [ "$state" = running ]
  fi
}

healthy() {
  local attempt s ok
  for ((attempt = 1; attempt <= HEALTH_ATTEMPTS; attempt++)); do
    ok=1
    for s in "${SERVICES[@]}"; do
      service_ready "$s" || { ok=0; break; }
    done
    if [ "$ok" = 1 ] && curl --fail --silent --show-error --max-time 10 --output /dev/null "$HEALTH_URL"; then
      return 0
    fi
    sleep "$HEALTH_INTERVAL"
  done
  return 1
}

main() {
  install -d -m 0700 "$STATE_DIR"
  exec 9>"$STATE_DIR/lock"
  if ! flock -n 9; then
    log "another update is running"
    return 0
  fi
  touch "$STATE_DIR/failed"
  cd "$APP_DIR"

  declare -gA BEFORE=()
  local s
  for s in "${SERVICES[@]}"; do BEFORE[$s]="$(running_image "$s")"; done

  if ! compose pull --quiet "${SERVICES[@]}"; then
    log "pull failed"
    return 1
  fi

  local changed=0 rev="" r after
  for s in "${SERVICES[@]}"; do
    after="$(local_image "$(image_ref "$s")")"
    if [ -z "$after" ]; then
      log "no local image for $s after pull"
      restore_tags
      return 1
    fi
    [ "$after" = "${BEFORE[$s]}" ] || changed=1
    r="$(revision "$(image_ref "$s")")"
    if [ -z "$r" ] || { [ -n "$rev" ] && [ "$r" != "$rev" ]; }; then
      # Promotion retags images one at a time; wait for a consistent set.
      log "images do not share one revision yet; keeping the running release"
      restore_tags
      return 0
    fi
    rev="$r"
  done

  if [ "$changed" = 0 ]; then
    return 0
  fi
  if grep -qxF "$rev" "$STATE_DIR/failed"; then
    log "revision $rev failed before; waiting for a newer promotion"
    restore_tags
    return 0
  fi

  for s in "${SERVICES[@]}"; do
    if [ -n "${BEFORE[$s]}" ]; then docker tag "${BEFORE[$s]}" "nova-rollback/$s:last-good"; fi
  done

  log "deploying $rev"
  if compose up -d --no-build --no-deps "${SERVICES[@]}" && healthy; then
    printf '%s\n' "$rev" >"$STATE_DIR/current"
    docker image prune --force >/dev/null || true
    log "deployed $rev"
    return 0
  fi

  printf '%s\n' "$rev" >>"$STATE_DIR/failed"
  log "revision $rev is unhealthy; rolling back"
  for s in "${SERVICES[@]}"; do
    if [ -z "${BEFORE[$s]}" ]; then
      log "no previous image for $s; cannot roll back automatically"
      return 1
    fi
  done
  restore_tags
  if compose up -d --no-build --no-deps "${SERVICES[@]}" && healthy; then
    log "rolled back"
  else
    log "rollback is unhealthy too; manual attention needed"
  fi
  return 1
}

main "$@"
