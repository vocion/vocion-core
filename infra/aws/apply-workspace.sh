#!/usr/bin/env bash
# infra/aws/apply-workspace.sh — apply a workspace folder to a deployed box's
# database, from the box itself, as one step of every deploy.
#
# A parent project (a client repo that pins vocion-core) calls this from its
# bootstrap, after `docker compose up` and after apply-migrations.sh:
#
#   sudo WORKSPACE_DIR=/opt/acme/workspace/northwind \
#     WORKSPACE_PROJECT=proj-00000000-0000-0000-0000-000000000000 \
#     WORKSPACE_APPLIED_BY="deploy@$(git -C /opt/acme rev-parse --short HEAD)" \
#     bash /opt/acme/vocion-core/infra/aws/apply-workspace.sh
#
# Inputs (environment, like apply-migrations.sh):
#   WORKSPACE_DIR          required. The workspace folder on the box.
#   WORKSPACE_PROJECT      required. The project id or slug to apply under, the
#                          same value `workspace:apply --project` takes.
#   WORKSPACE_OVERLAY_DIR  optional. A folder laid over a copy of
#                          WORKSPACE_DIR, file by file, before the apply. A
#                          parent uses it for one environment's differences
#                          (a test marker on dev, say). The committed folder
#                          is never changed.
#   WORKSPACE_APPLIED_BY   who the apply is recorded as. Default: deploy.
# Deployment shape, overridable for a non-standard stack:
#   APP_CONTAINER (vocion-app), POSTGRES_CONTAINER (vocion-postgres),
#   POSTGRES_USER (postgres), COMPOSE_NETWORK (vocion_default),
#   TOOLING_IMAGE, APPLY_CONTAINER_NAME (vocion-workspace-apply),
#   APPLY_TIMEOUT_SECONDS (900), EXECUTOR_WAIT_ATTEMPTS (90),
#   EXECUTOR_POLL_SECONDS (2).
#
# Core holds no environment logic here: which folder, which overlay and
# which project are the parent's to decide, per environment.
#
# Why a container: `workspace:apply` needs tsx and src/, both trimmed out of
# the runtime image, and the box has no Node. So a one-off Node container
# mounts this checkout, runs `npm ci`, and runs `npm run workspace:apply`
# on the stack's network, reaching Postgres the way the app does.
#
# What the container gets, and what it doesn't:
#   - From the app container, only the settings the apply reads: DATABASE_URL,
#     AWS_REGION, VOCION_AGENTCORE_REGION, VOCION_SCHEDULE_OWNER, the
#     DURABLE_* settings (packages/core/src/libs/durable/dbos.ts, index.ts),
#     WORKSPACE_TEMPLATE_VARS and each variable it names
#     (libs/workspace/template-vars.ts). So the apply writes to the database
#     the app reads, fills `{{env.NAME}}` tokens as the app would, and, with
#     VOCION_SCHEDULE_OWNER=1, reconciles schedules onto the app's executor.
#     They travel in a 0600 file that is deleted on exit, and are never
#     printed. Passing the app's whole environment is wrong, not just wider:
#     its PATH replaces the image's and the container can't find npm.
#   - `npm ci --ignore-scripts`, as packages/core/Dockerfile does, so no
#     package's install script runs on the box.
#   - Every `.env*` file in the mounted folders (except `*.example`) is
#     covered with an empty read-only file, so a parent's secret file
#     sitting in the checkout (its `.env.production`, say) can't be read by
#     anything the apply loads.
#   - The workspace folder is mounted read-only, and nothing else of the
#     parent's checkout. With no overlay, the checkout's `.git` is mounted
#     read-only too, so the apply can record the commit as the workspace_sha
#     (packages/core/src/libs/workspace/sha.ts) without the rest of the
#     parent's files in reach. An overlaid copy isn't a git checkout, so its
#     sha is `local-` plus a hash that changes on every run.
#
# Order of checks, each before anything is applied:
#   1. the app has a DATABASE_URL;
#   2. the project exists in that database. A database with no projects at
#      all is a fresh box (a parent's first boot runs bootstrap before anyone
#      has signed up): that logs and exits 0, so the first deploy succeeds
#      and the next deploy after the project exists applies. Projects that
#      exist with none matching WORKSPACE_PROJECT is a wrong id: exit 1;
#   3. on an app with VOCION_SCHEDULE_OWNER=1, its job executor is up. The
#      apply writes source and automation schedules into
#      durable.workflow_schedules, which only that app creates, so an apply
#      that beats a freshly started app fails on every schedule. An app that
#      isn't the schedule owner (or runs DURABLE_MODE=memory) gets no wait:
#      the apply skips schedules there (libs/workspace/applier.ts).
# Checks 2 and 3 run psql inside POSTGRES_CONTAINER, then `\connect` to the
# app's own DATABASE_URL (DURABLE_DATABASE_URL for check 3 when the app sets
# it), read from the environment inside psql, so they read the database the
# apply will write to and the URL never appears in a process list.
#
# One apply at a time per box: when an earlier run's container is still
# running under APPLY_CONTAINER_NAME (an overlapping deploy, or one whose
# script was killed), this run waits for it, up to APPLY_TIMEOUT_SECONDS,
# then removes it. A run that passes APPLY_TIMEOUT_SECONDS is stopped and
# removed, and the script fails.
#
# Exits 0 when applied, or when the database has no projects yet; 1 on
# anything else. A failure here fails the deploy, but the new app is
# already serving by then: fix the cause, then re-run the deploy or this
# script with the same environment.

set -euo pipefail

# The full image, not -alpine: the apply runs git to stamp the workspace_sha.
# Same mirror packages/core/Dockerfile pulls Node from.
TOOLING_IMAGE="${TOOLING_IMAGE:-public.ecr.aws/docker/library/node:20}"
APP_CONTAINER="${APP_CONTAINER:-vocion-app}"
POSTGRES_CONTAINER="${POSTGRES_CONTAINER:-vocion-postgres}"
POSTGRES_USER="${POSTGRES_USER:-postgres}"
# The network `docker compose -p vocion` creates (bootstrap.sh, update.sh).
COMPOSE_NETWORK="${COMPOSE_NETWORK:-vocion_default}"
APPLY_CONTAINER_NAME="${APPLY_CONTAINER_NAME:-vocion-workspace-apply}"
APPLY_TIMEOUT_SECONDS="${APPLY_TIMEOUT_SECONDS:-900}"
EXECUTOR_WAIT_ATTEMPTS="${EXECUTOR_WAIT_ATTEMPTS:-90}"
EXECUTOR_POLL_SECONDS="${EXECUTOR_POLL_SECONDS:-2}"
WORKSPACE_DIR="${WORKSPACE_DIR:-}"
WORKSPACE_PROJECT="${WORKSPACE_PROJECT:-}"
WORKSPACE_OVERLAY_DIR="${WORKSPACE_OVERLAY_DIR:-}"
WORKSPACE_APPLIED_BY="${WORKSPACE_APPLIED_BY:-deploy}"

# The app's settings the apply needs, besides the variables
# WORKSPACE_TEMPLATE_VARS names. Anything else stays in the app.
readonly APP_SETTINGS_FOR_APPLY='DATABASE_URL AWS_REGION VOCION_AGENTCORE_REGION VOCION_SCHEDULE_OWNER DURABLE_DATABASE_URL DURABLE_APP_VERSION DURABLE_MODE WORKSPACE_TEMPLATE_VARS'
# How deep to look for `.env*` files to hide in each mounted folder. Four
# reaches <parent>/vocion-core/infra/aws/.env.production from the parent.
readonly SECRET_FILE_SEARCH_DEPTH=4
# The npm cache survives between runs, so a deploy's `npm ci` mostly reads
# from disk.
readonly NPM_CACHE_VOLUME='vocion-workspace-apply-npm-cache'

log() { echo "[apply-workspace] $*"; }

print_usage() {
  cat <<USAGE
Usage: WORKSPACE_DIR=<folder> WORKSPACE_PROJECT=<id|slug> apply-workspace.sh

Applies a workspace folder to this box's database from a one-off Node
container. Optional: WORKSPACE_OVERLAY_DIR, WORKSPACE_APPLIED_BY.
Deployment shape: APP_CONTAINER, POSTGRES_CONTAINER, POSTGRES_USER,
COMPOSE_NETWORK, TOOLING_IMAGE, APPLY_CONTAINER_NAME, APPLY_TIMEOUT_SECONDS,
EXECUTOR_WAIT_ATTEMPTS, EXECUTOR_POLL_SECONDS. The header of this script
says what each one does.
USAGE
}

# Prints the absolute, symlink-free path of an existing folder. Fails with a
# message naming the setting when the folder doesn't exist.
resolve_folder() {
  local setting_name="$1" folder="$2"
  if [[ ! -d "${folder}" ]]; then
    log "ERROR: ${setting_name}=${folder} is not a folder on this box."
    return 1
  fi
  (cd "${folder}" && pwd -P)
}

# Fails with a message when a setting isn't a whole number of at least
# minimum (0 or 1). No leading zero: bash reads 08 as a bad octal number in
# later tests.
check_whole_number() {
  local setting_name="$1" value="$2" minimum="$3"
  if [[ "${minimum}" == 0 && "${value}" == 0 ]]; then
    return 0
  fi
  if [[ ! "${value}" =~ ^[1-9][0-9]*$ ]]; then
    log "ERROR: ${setting_name}=${value} must be a whole number of at least ${minimum}."
    return 1
  fi
}

# True when word is one of the space-separated words in list.
is_listed() {
  local word="$1" list="$2"
  [[ " ${list} " == *" ${word} "* ]]
}

# Writes the app container's settings the apply needs to settings_file, one
# KEY=value per line, as `docker run --env-file` reads them: the ones in
# APP_SETTINGS_FOR_APPLY, plus each variable the app's
# WORKSPACE_TEMPLATE_VARS names (comma-separated, read as template-vars.ts
# reads it). A listed name that isn't a plain variable name is ignored.
# Returns 1 when the app has no DATABASE_URL.
write_app_settings_file() {
  local app_container="$1" settings_file="$2"
  local app_environment line name template_names='' wanted
  app_environment="$(docker inspect --format '{{range .Config.Env}}{{println .}}{{end}}' "${app_container}")"
  while IFS= read -r line; do
    if [[ "${line}" == WORKSPACE_TEMPLATE_VARS=* ]]; then
      for name in $(printf '%s' "${line#WORKSPACE_TEMPLATE_VARS=}" | tr ',' ' '); do
        if [[ "${name}" =~ ^[A-Za-z_][A-Za-z0-9_]*$ ]]; then
          template_names="${template_names} ${name}"
        fi
      done
    fi
  done <<<"${app_environment}"
  wanted="${APP_SETTINGS_FOR_APPLY}${template_names}"
  while IFS= read -r line; do
    if [[ "${line}" == *=* ]] && is_listed "${line%%=*}" "${wanted}"; then
      printf '%s\n' "${line}"
    fi
  done <<<"${app_environment}" >"${settings_file}"
  grep -q '^DATABASE_URL=.' "${settings_file}"
}

# Prints the value of one setting in the settings file, or nothing.
setting_value() {
  local settings_file="$1" name="$2"
  { grep "^${name}=" "${settings_file}" || true; } | head -1 | cut -d= -f2-
}

# Runs the SQL on stdin against one of the app's databases and prints the
# rows, unaligned, fields separated by a space. psql connects to the Postgres
# container's local socket first, then `\connect`s to the URL in
# url_setting (DATABASE_URL or DURABLE_DATABASE_URL), which psql reads from
# its own environment (the settings file) with printenv. So the URL is never
# an argument anywhere, and psql's errors name the host and database but not
# the password. The project travels as a psql variable, quoted by psql as
# :'project', never spliced into the SQL.
query_app_database() {
  local settings_file="$1" postgres_container="$2" postgres_user="$3" project="$4" url_setting="$5"
  # shellcheck disable=SC2016 # psql runs the backquoted printenv, not bash.
  { printf '\\connect `printenv %s`\n' "${url_setting}"; cat; } \
    | docker exec -i --env-file "${settings_file}" "${postgres_container}" \
      psql -X -q -t -A -F ' ' -U "${postgres_user}" -d postgres \
      -v ON_ERROR_STOP=1 -v "project=${project}"
}

# Prints "<projects> <matching>": how many projects the database has, and
# how many have WORKSPACE_PROJECT as their id or slug.
count_projects() {
  local settings_file="$1" postgres_container="$2" postgres_user="$3" project="$4"
  query_app_database "${settings_file}" "${postgres_container}" "${postgres_user}" "${project}" DATABASE_URL <<'SQL'
select count(*), count(*) filter (where id = :'project' or slug = :'project') from project;
SQL
}

# Waits until the app's job executor has created durable.workflow_schedules.
# Returns 1 when it hasn't after every attempt. A failed query counts as not
# ready yet; its error is not repeated on every attempt.
wait_for_job_executor() {
  local settings_file="$1" postgres_container="$2" postgres_user="$3" attempts="$4" poll_seconds="$5" url_setting="$6"
  local attempt ready
  for attempt in $(seq 1 "${attempts}"); do
    ready="$(query_app_database "${settings_file}" "${postgres_container}" "${postgres_user}" '' "${url_setting}" \
      <<<"select to_regclass('durable.workflow_schedules') is not null;" 2>/dev/null \
      | tr -d '[:space:]' || true)"
    if [[ "${ready}" == t ]]; then
      return 0
    fi
    if [[ "${attempt}" -lt "${attempts}" ]]; then
      sleep "${poll_seconds}"
    fi
  done
  return 1
}

# Prints, one per line, the git paths the container needs to read the
# workspace's commit: the checkout's `.git` (a folder, or the file a
# worktree or submodule has), plus, when it's a file, the git folders it
# points at. Prints nothing when the workspace isn't in a git checkout.
# safe.directory: root running this on a checkout another user cloned would
# otherwise be refused, and the apply would quietly lose the commit.
workspace_git_paths() {
  local workspace_dir="$1" toplevel git_dir common_dir
  if ! toplevel="$(git -c safe.directory='*' -C "${workspace_dir}" rev-parse --show-toplevel 2>/dev/null)"; then
    return 0
  fi
  toplevel="$(cd "${toplevel}" && pwd -P)"
  printf '%s\n' "${toplevel}/.git"
  if [[ -f "${toplevel}/.git" ]]; then
    git_dir="$(git -c safe.directory='*' -C "${workspace_dir}" rev-parse --absolute-git-dir)"
    common_dir="$(cd "${workspace_dir}" && cd "$(git -c safe.directory='*' rev-parse --git-common-dir)" && pwd -P)"
    printf '%s\n' "${git_dir}"
    if [[ "${common_dir}" != "${git_dir}" ]]; then
      printf '%s\n' "${common_dir}"
    fi
  fi
}

# Prints every `.env*` file under a folder, down to SECRET_FILE_SEARCH_DEPTH,
# skipping `*.example` and anything in node_modules or .git.
find_secret_files() {
  local folder="$1"
  find "${folder}" -maxdepth "${SECRET_FILE_SEARCH_DEPTH}" \
    \( -name node_modules -o -name .git \) -prune \
    -o -type f -name '.env*' ! -name '*.example' -print
}

# True when path is folder itself or inside it.
is_same_or_inside() {
  local path="$1" folder="$2"
  [[ "${path}" == "${folder}" || "${path}" == "${folder}/"* ]]
}

if [[ $# -gt 0 ]]; then
  case "$1" in
    -h | --help) print_usage; exit 0 ;;
    *) log "ERROR: unknown argument '$1'. Settings are environment variables."; print_usage; exit 1 ;;
  esac
fi

if [[ -z "${WORKSPACE_DIR}" || -z "${WORKSPACE_PROJECT}" ]]; then
  log "ERROR: set WORKSPACE_DIR and WORKSPACE_PROJECT."
  print_usage
  exit 1
fi
check_whole_number APPLY_TIMEOUT_SECONDS "${APPLY_TIMEOUT_SECONDS}" 1
check_whole_number EXECUTOR_WAIT_ATTEMPTS "${EXECUTOR_WAIT_ATTEMPTS}" 1
check_whole_number EXECUTOR_POLL_SECONDS "${EXECUTOR_POLL_SECONDS}" 0
# Assigned, then made readonly: `readonly X="$(cmd)"` would hide a failing
# cmd from `set -e`.
CORE_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd -P)"
readonly CORE_DIR
WORKSPACE_DIR="$(resolve_folder WORKSPACE_DIR "${WORKSPACE_DIR}")"
readonly WORKSPACE_DIR
if [[ -n "${WORKSPACE_OVERLAY_DIR}" ]]; then
  WORKSPACE_OVERLAY_DIR="$(resolve_folder WORKSPACE_OVERLAY_DIR "${WORKSPACE_OVERLAY_DIR}")"
fi
readonly WORKSPACE_OVERLAY_DIR

TEMP_DIR="$(mktemp -d)"
readonly TEMP_DIR
trap 'rm -rf "${TEMP_DIR}"' EXIT
readonly SETTINGS_FILE="${TEMP_DIR}/app-settings.env"
(umask 077 && touch "${SETTINGS_FILE}")

if ! write_app_settings_file "${APP_CONTAINER}" "${SETTINGS_FILE}"; then
  log "ERROR: couldn't read DATABASE_URL from ${APP_CONTAINER}, so there's no database to apply to."
  exit 1
fi

if ! project_counts="$(count_projects "${SETTINGS_FILE}" "${POSTGRES_CONTAINER}" \
  "${POSTGRES_USER}" "${WORKSPACE_PROJECT}")"; then
  log "ERROR: couldn't read the project table through ${POSTGRES_CONTAINER} with ${APP_CONTAINER}'s DATABASE_URL."
  exit 1
fi
read -r project_count matching_count <<<"${project_counts}" || true
if [[ ! "${project_count:-}" =~ ^[0-9]+$ || ! "${matching_count:-}" =~ ^[0-9]+$ ]]; then
  log "ERROR: couldn't count projects; psql answered '${project_counts}'."
  exit 1
fi
if [[ "${project_count}" == 0 ]]; then
  log "no projects in the database yet, so there's nothing to apply ${WORKSPACE_DIR} to."
  log "  Normal on a fresh box. The first deploy after project ${WORKSPACE_PROJECT} exists applies it."
  exit 0
fi
if [[ "${matching_count}" == 0 ]]; then
  log "ERROR: no project has id or slug ${WORKSPACE_PROJECT} (the database has ${project_count})."
  log "  Check WORKSPACE_PROJECT against the project table."
  exit 1
fi

if [[ "$(setting_value "${SETTINGS_FILE}" VOCION_SCHEDULE_OWNER)" != 1 \
  || "$(setting_value "${SETTINGS_FILE}" DURABLE_MODE)" == memory ]]; then
  log "${APP_CONTAINER} isn't the schedule owner, so the apply skips schedules and there's no executor to wait for."
else
  executor_url_setting=DATABASE_URL
  if [[ -n "$(setting_value "${SETTINGS_FILE}" DURABLE_DATABASE_URL)" ]]; then
    executor_url_setting=DURABLE_DATABASE_URL
  fi
  log "waiting for the app's job executor (durable.workflow_schedules)"
  if ! wait_for_job_executor "${SETTINGS_FILE}" "${POSTGRES_CONTAINER}" "${POSTGRES_USER}" \
    "${EXECUTOR_WAIT_ATTEMPTS}" "${EXECUTOR_POLL_SECONDS}" "${executor_url_setting}"; then
    log "ERROR: no durable.workflow_schedules yet, so the app's job executor isn't up."
    log "  Its [durable] log lines:"
    docker logs --tail 200 "${APP_CONTAINER}" 2>&1 | grep -F '[durable]' | tail -20 || true
    exit 1
  fi
fi

if [[ -n "${WORKSPACE_OVERLAY_DIR}" ]]; then
  workspace_path="${TEMP_DIR}/$(basename "${WORKSPACE_DIR}")"
  mkdir -p "${workspace_path}"
  cp -R "${WORKSPACE_DIR}/." "${workspace_path}/"
  cp -R "${WORKSPACE_OVERLAY_DIR}/." "${workspace_path}/"
  read_only_paths=("${workspace_path}")
  log "applying ${WORKSPACE_DIR} with ${WORKSPACE_OVERLAY_DIR} laid over it, to project ${WORKSPACE_PROJECT}"
else
  workspace_path="${WORKSPACE_DIR}"
  read_only_paths=("${WORKSPACE_DIR}")
  git_paths="$(workspace_git_paths "${WORKSPACE_DIR}")"
  if [[ -z "${git_paths}" ]]; then
    log "${WORKSPACE_DIR} isn't in a git checkout, so the apply records a content hash, not a commit."
  fi
  while IFS= read -r git_path; do
    if [[ -n "${git_path}" ]]; then
      read_only_paths+=("${git_path}")
    fi
  done <<<"${git_paths}"
  log "applying ${WORKSPACE_DIR} to project ${WORKSPACE_PROJECT}"
fi

# The checkout is mounted read-write, because npm ci writes node_modules
# into it. The workspace and its git paths are mounted read-only, except
# what already sits inside the checkout, where a second mount at the same
# path is refused.
mounts=(-v "${CORE_DIR}:${CORE_DIR}")
mounted_folders=("${CORE_DIR}")
for read_only_path in "${read_only_paths[@]}"; do
  if ! is_same_or_inside "${read_only_path}" "${CORE_DIR}"; then
    mounts+=(-v "${read_only_path}:${read_only_path}:ro")
    mounted_folders+=("${read_only_path}")
  fi
done
# A search that fails stops the run rather than mounting unhidden files.
secret_file_list="${TEMP_DIR}/secret-files"
: >"${secret_file_list}"
for folder in "${mounted_folders[@]}"; do
  if ! find_secret_files "${folder}" >>"${secret_file_list}"; then
    log "ERROR: couldn't search ${folder} for .env files to hide, so nothing was applied."
    exit 1
  fi
done
# Sorted and de-duplicated: a workspace checkout that holds the core
# checkout would list core's files twice, and docker refuses two mounts at
# one path.
while IFS= read -r secret_file; do
  if [[ -n "${secret_file}" ]]; then
    mounts+=(-v "/dev/null:${secret_file}:ro")
  fi
done < <(sort -u "${secret_file_list}")
mounts+=(-v "${NPM_CACHE_VOLUME}:/root/.npm")

# An earlier run still going (an overlapping deploy, or one whose script was
# killed) is waited for rather than killed partway through its writes.
if grep -qxF "${APPLY_CONTAINER_NAME}" < <(docker ps --format '{{.Names}}'); then
  log "an earlier apply (${APPLY_CONTAINER_NAME}) is still running; waiting up to ${APPLY_TIMEOUT_SECONDS}s for it"
  timeout "${APPLY_TIMEOUT_SECONDS}" docker wait "${APPLY_CONTAINER_NAME}" >/dev/null 2>&1 || true
fi
docker rm -f "${APPLY_CONTAINER_NAME}" >/dev/null 2>&1 || true
# --init puts a real PID 1 in the container, so the stop `timeout` sends
# reaches bash and the run ends. GIT_CONFIG_* marks every folder safe for
# git inside, which would otherwise refuse a checkout owned by another user
# and leave the apply without its commit. GIT_DISCOVERY_ACROSS_FILESYSTEM
# lets git walk from the workspace mount up to the `.git` mount.
apply_status=0
# shellcheck disable=SC2016 # $0, $1 and $2 expand in the container's shell.
timeout --kill-after=30 "${APPLY_TIMEOUT_SECONDS}" \
  docker run --rm --init --name "${APPLY_CONTAINER_NAME}" \
  --network "${COMPOSE_NETWORK}" \
  "${mounts[@]}" \
  -w "${CORE_DIR}" \
  --env-file "${SETTINGS_FILE}" \
  -e GIT_CONFIG_COUNT=1 -e GIT_CONFIG_KEY_0=safe.directory -e GIT_CONFIG_VALUE_0='*' \
  -e GIT_DISCOVERY_ACROSS_FILESYSTEM=1 \
  "${TOOLING_IMAGE}" \
  bash -c 'npm ci --include=dev --ignore-scripts --no-audit --no-fund && exec npm run workspace:apply -- "$0" --project "$1" --applied-by "$2"' \
  "${workspace_path}" "${WORKSPACE_PROJECT}" "${WORKSPACE_APPLIED_BY}" \
  || apply_status=$?

if [[ "${apply_status}" -ne 0 ]]; then
  docker rm -f "${APPLY_CONTAINER_NAME}" >/dev/null 2>&1 || true
  if [[ "${apply_status}" -eq 124 ]]; then
    log "ERROR: the apply ran past APPLY_TIMEOUT_SECONDS=${APPLY_TIMEOUT_SECONDS} and was stopped."
  elif [[ "${apply_status}" -eq 137 ]]; then
    log "ERROR: the apply was killed (exit 137): it ran past APPLY_TIMEOUT_SECONDS=${APPLY_TIMEOUT_SECONDS} and ignored the stop, or ran out of memory."
  else
    log "ERROR: the apply failed (exit ${apply_status}). Its output is above."
  fi
  exit 1
fi
log "applied"
