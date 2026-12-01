#!/usr/bin/env bash
# infra/aws/pull-app-image.sh — put a CI-built app image on this box.
#
# Building packages/core/Dockerfile on the box that serves the app competes
# with the running stack for memory: a first build needs about 9.0 GiB, and an
# out-of-memory kill can take Postgres or Langfuse instead of the build
# (#670). So CI builds the image (push-app-image.sh), and a deploy only pulls
# it. This pulls one image and tags it `vocion-app:latest`, the name
# infra/aws/docker-compose.prod.yml runs.
#
#   bash infra/aws/pull-app-image.sh <registry>/<repository>:<tag>
#
# update.sh and bootstrap.sh call it when VOCION_APP_IMAGE is set. A parent
# project's own deploy script should call it rather than copy it.
#
# An ECR image logs in with the box's own IAM role, which needs
# ecr:GetAuthorizationToken plus pull on the repository. Any other registry
# must be logged in already.
#
# EXPECTED_APP_URL, when set, must match the URL the image was built for.
# Next bakes NEXT_PUBLIC_APP_URL into the client bundle, so an image built for
# another environment would send every sign-in to the wrong host.
#
# Before pulling, it removes this repository's older images: everything but
# the image `vocion-app:latest` names (the one running, and the rollback) and
# the one being pulled. So a box keeps two app images, not every image it has
# ever pulled. KEEP_OLD_APP_IMAGES=1 skips that.
#
# Safe to run twice: pulling and tagging the same image again changes nothing.
# A failed pull exits non-zero and leaves the running containers alone.

set -euo pipefail

log() { echo "[pull-app-image] $*"; }

image="${1:-}"
if [ -z "${image}" ]; then
  log "ERROR: no image given. Usage: pull-app-image.sh <registry>/<repository>:<tag>"
  exit 1
fi

# The tag is what makes a deploy repeatable and a rollback possible: without
# one, Docker pulls :latest, which is whatever was pushed last. :latest by
# name is the same problem, and :buildcache is push-app-image.sh's build
# cache, not an image that runs. A digest (name@sha256:...) passes.
image_name="${image##*/}"
case "${image_name}" in
  *@sha256:*) ;;
  *:latest | *:buildcache)
    log "ERROR: ${image} doesn't name one build. Deploy the tag CI pushed, usually the commit."
    exit 1
    ;;
  *:*) ;;
  *)
    log "ERROR: ${image} has no tag. Deploy the tag CI pushed, usually the commit."
    exit 1
    ;;
esac

registry_host="${image%%/*}"
ecr_host_pattern='^[0-9]{12}\.dkr\.ecr\.([a-z0-9-]+)\.amazonaws\.com$'
if [[ "${registry_host}" =~ ${ecr_host_pattern} ]]; then
  ecr_region="${BASH_REMATCH[1]}"
  log "logging in to ${registry_host}"
  if ! aws ecr get-login-password --region "${ecr_region}" \
    | docker login --username AWS --password-stdin "${registry_host}" >/dev/null; then
    log "ERROR: could not log in to ${registry_host}."
    log "  The box's IAM role needs ecr:GetAuthorizationToken, and"
    log "  ecr:BatchGetImage plus ecr:GetDownloadUrlForLayer on the repository."
    exit 1
  fi
fi

# Every deploy pulls a new image of about 2 GB, and nothing removed the old
# ones: on 2026-11-30 app.vocion.ai's box held 52 of them (80 GB), its disk
# was full, and a deploy failed with "no space left on device". `docker rmi`
# without -f won't remove an image a container still uses, and dangling
# layers go with `image prune`, which only takes images nothing names.
if [ "${KEEP_OLD_APP_IMAGES:-}" != "1" ]; then
  repository="${image%@*}"
  case "${repository##*/}" in *:*) repository="${repository%:*}" ;; esac
  keep_id=$(docker image inspect --format '{{.Id}}' vocion-app:latest 2>/dev/null || true)
  pulling_id=$(docker image inspect --format '{{.Id}}' "${image}" 2>/dev/null || true)
  removed=0
  while read -r ref id; do
    case "${ref}" in "" | *:"<none>") continue ;; esac
    if [ -n "${id}" ] && { [ "${id}" = "${keep_id}" ] || [ "${id}" = "${pulling_id}" ]; }; then
      continue
    fi
    if docker rmi "${ref}" >/dev/null 2>&1; then removed=$((removed + 1)); fi
  done < <(docker image ls --no-trunc --format '{{.Repository}}:{{.Tag}} {{.ID}}' "${repository}" 2>/dev/null || true)
  docker image prune -f >/dev/null 2>&1 || true
  [ "${removed}" -eq 0 ] || log "removed ${removed} older image(s) of ${repository}; kept vocion-app:latest"
fi

# A pull can fail on a network blip; three tries with a pause between them.
attempt=1
until docker pull --quiet "${image}" >/dev/null; do
  if [ "${attempt}" -ge 3 ]; then
    log "ERROR: could not pull ${image} after ${attempt} tries."
    log "  Check that CI pushed this tag, that the box can reach the registry,"
    log "  and that Docker's disk has room for it (df -h /var/lib/docker)."
    exit 1
  fi
  log "pull failed (try ${attempt} of 3); retrying in 10s"
  sleep "${PULL_RETRY_SECONDS:-10}"
  attempt=$((attempt + 1))
done

if [ -n "${EXPECTED_APP_URL:-}" ]; then
  built_for=$(docker image inspect --format '{{ index .Config.Labels "org.vocion.app-url" }}' "${image}")
  if [ "${built_for}" != "${EXPECTED_APP_URL}" ]; then
    log "ERROR: ${image} was built for '${built_for:-an unknown URL}', but this box serves ${EXPECTED_APP_URL}."
    log "  Next bakes the app URL into the client bundle, so sign-in would break."
    log "  Deploy the image CI built for this environment."
    exit 1
  fi
fi

docker tag "${image}" vocion-app:latest
log "pulled ${image} and tagged it vocion-app:latest"
