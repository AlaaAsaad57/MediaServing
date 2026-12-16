#!/usr/bin/env bash
# Deploys one MediaServing image on the live server (212.68.36.107).
#
# Who runs it: the "Deploy server" GitHub workflow
# (.github/workflows/deploy-server.yml), over SSH, after every push to `main`.
# The workflow builds the image; this script only pulls it.
#
# The deploy key in ~/.ssh/authorized_keys can run ONLY this script:
#   restrict,command="/home/frontenddev/bin/deploy-mediaserving" ssh-ed25519 ...
# The commit SHA from the workflow arrives in SSH_ORIGINAL_COMMAND.
#
# The server runs a COPY of this file, because a deploy changes the checkout and
# bash must not read a script that changes under it. After you change this file,
# copy it again on the server:
#   install -m 755 ~/apps/MediaServing/deploy/server-deploy-mediaserving.sh ~/bin/deploy-mediaserving
#
# Rollback by hand, in ~/apps/MediaServing:
#   docker tag mediaserving-server:previous mediaserving-server:latest
#   docker compose -f docker-compose.server.yml up -d --no-build --force-recreate app worker

set -euo pipefail

REPO_DIR="$HOME/apps/MediaServing"
IMAGE_REPO="ghcr.io/alaaasaad57/mediaserving"
# The image name in docker-compose.server.yml.
LOCAL_IMAGE="mediaserving-server"
HEALTH_URL="http://127.0.0.1:4001/health"
MIN_FREE_GB=3
HEALTH_WAIT_SECONDS=90
# The worker has no health check. It must still run, without a restart, after this.
WORKER_SETTLE_SECONDS=10

log() { printf '%s %s\n' "$(date -u +%H:%M:%S)" "$*"; }
fail() { log "DEPLOY_FAILED: $*"; exit 1; }
image_id() { docker image inspect -f '{{.Id}}' "$1" 2>/dev/null || true; }
# Redis is left out: it keeps running, with its queue and its tickets.
start_stack() {
  docker compose -f docker-compose.server.yml up -d --no-build --force-recreate app worker
}

# ---------- 1. input, lock, disk ----------
SHA="${SSH_ORIGINAL_COMMAND:-${1:-}}"
[[ "$SHA" =~ ^[0-9a-f]{40}$ ]] || fail "expected a 40-character commit SHA"

# One deploy at a time. A second one waits up to 10 minutes.
exec 9>"$HOME/.deploy-mediaserving.lock"
flock -w 600 9 || fail "another deploy still runs after 10 minutes"
log "deploy ${SHA}"

free_gb="$(df -BG --output=avail "$HOME" | tail -1 | tr -dc '0-9')"
(( free_gb >= MIN_FREE_GB )) || fail "only ${free_gb} GB free, need ${MIN_FREE_GB} GB"

# ---------- 2. pull ----------
# First, so a missing image stops the deploy before anything changes.
docker pull -q "${IMAGE_REPO}:${SHA}" >/dev/null || fail "pull failed for ${IMAGE_REPO}:${SHA}"

# ---------- 3. checkout (for docker-compose.server.yml) ----------
cd "$REPO_DIR"
[[ "$(git branch --show-current)" == "main" ]] || fail "the server checkout is not on main"
[[ -z "$(git status --porcelain --untracked-files=no)" ]] \
  || fail "the server checkout has local changes to tracked files"
git fetch -q origin main
# An older SHA (a re-run, to roll back) is already merged, so the checkout stays.
git merge -q --ff-only "$SHA" || fail "cannot fast-forward the checkout to ${SHA}"

# ---------- 4. swap ----------
new_id="$(image_id "${IMAGE_REPO}:${SHA}")"
running_id="$(image_id "${LOCAL_IMAGE}:latest")"
old_previous_id="$(image_id "${LOCAL_IMAGE}:previous")"
# Deploying the same image again must not overwrite the rollback copy with it.
if [[ -n "$running_id" && "$running_id" != "$new_id" ]]; then
  docker tag "${LOCAL_IMAGE}:latest" "${LOCAL_IMAGE}:previous"
fi
docker tag "${IMAGE_REPO}:${SHA}" "${LOCAL_IMAGE}:latest"

# ---------- 5. start and check ----------
app_healthy() { curl -fsS -o /dev/null -m 5 "$HEALTH_URL"; }
worker_healthy() {
  [[ "$(docker inspect -f '{{.State.Running}} {{.RestartCount}}' mediaserving-worker 2>/dev/null)" == "true 0" ]]
}
stack_healthy() {
  local deadline=$(( SECONDS + HEALTH_WAIT_SECONDS ))
  until app_healthy; do
    (( SECONDS < deadline )) || { log "/health did not answer 200 in ${HEALTH_WAIT_SECONDS} s"; return 1; }
    sleep 2
  done
  sleep "$WORKER_SETTLE_SECONDS"
  worker_healthy || { log "the worker does not stay up"; return 1; }
  app_healthy || { log "the app stopped answering"; return 1; }
}

if ! start_stack || ! stack_healthy; then
  # Container states only. Run logs on GitHub are public, and app logs hold user data.
  docker ps -a --filter name=mediaserving --format '{{.Names}}: {{.Status}}' || true
  [[ -n "$(image_id "${LOCAL_IMAGE}:previous")" ]] || fail "no previous image to go back to"
  docker tag "${LOCAL_IMAGE}:previous" "${LOCAL_IMAGE}:latest"
  start_stack || fail "the new image failed, and the previous one did not start"
  stack_healthy || fail "the new image failed, and the previous one is not healthy"
  fail "went back to the previous image. Search Loki for this time to see the error"
fi

# ---------- 6. clean up ----------
# Keep two images: the running one and :previous.
docker images "$IMAGE_REPO" --format '{{.Repository}}:{{.Tag}}' | while read -r ref; do
  [[ "$ref" == "${IMAGE_REPO}:${SHA}" ]] || docker rmi "$ref" >/dev/null 2>&1 || true
done
if [[ -n "$old_previous_id" && "$old_previous_id" != "$(image_id "${LOCAL_IMAGE}:previous")" ]]; then
  docker rmi "$old_previous_id" >/dev/null 2>&1 || true
fi

log "DEPLOY_OK ${SHA}"
