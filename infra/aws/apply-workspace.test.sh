#!/usr/bin/env bash
# infra/aws/apply-workspace.test.sh — a deploy applies the parent's workspace
# to the app's own database, hides the box's secret files from the apply,
# or fails loudly before applying anything.
#
#   bash infra/aws/apply-workspace.test.sh
#
# Runs a copy of infra/aws/apply-workspace.sh inside a scratch parent project
# laid out the way a real one is (a git checkout with vocion-core inside it),
# with stand-in `docker`, `timeout` and `npm` first on PATH. The stand-in
# docker records every command line in full, answers the database checks
# from files this test writes, and runs a `docker run` command on this
# machine in a cleared environment holding only what the run passes in. The
# stand-in npm records what core was asked to apply instead of touching a
# database. Checks:
#   - the whole `docker run` and `docker exec` command lines, so a changed
#     network, mount, image, install flag or psql option fails here;
#   - with an overlay, the apply gets a copy with the overlay laid over it,
#     and the committed folder is untouched;
#   - without one, the workspace's git checkout is mounted read-only, so the
#     apply can stamp the commit;
#   - every `.env*` file in a mounted folder is covered, `*.example` and
#     node_modules are not;
#   - only the four settings the apply needs leave the app container, in a
#     0600 file that is gone afterwards, and the database checks use the
#     app's DATABASE_URL;
#   - a fresh box with no projects applies nothing and succeeds, without
#     waiting for the executor;
#   - a wrong project, a failing psql, an executor that never comes up, an
#     app with no DATABASE_URL and bad settings each fail with nothing
#     applied;
#   - a failed or timed-out apply fails and removes its container;
#   - the database password is never printed.
# Not covered: the real container, npm ci and a real database. Needs bash
# (3.2 is enough), git and standard tools. CI runs it on every pull request.

set -euo pipefail

# Assigned, then made readonly: `readonly X="$(cmd)"` would hide a failing cmd
# from `set -e`.
SOURCE_SCRIPT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/apply-workspace.sh"
readonly SOURCE_SCRIPT
WORK_DIR="$(mktemp -d)"
WORK_DIR="$(cd "${WORK_DIR}" && pwd -P)"
readonly WORK_DIR
trap 'rm -rf "${WORK_DIR}"' EXIT

readonly APP_DATABASE_URL='postgres://app:not-a-real-password@postgres:5432/vocion'
readonly PROJECT='proj-00000000-0000-0000-0000-000000000000'
readonly IMAGE='public.ecr.aws/docker/library/node:20'
# shellcheck disable=SC2016 # the container's shell expands these, as in the script.
readonly CONTAINER_COMMAND='npm ci --include=dev --ignore-scripts --no-audit --no-fund && exec npm run workspace:apply -- "$0" --project "$1" --applied-by "$2"'
readonly BIN_DIR="${WORK_DIR}/bin"
readonly STUB_DIR="${WORK_DIR}/stub"
readonly DOCKER_CALLS="${STUB_DIR}/docker-calls"
readonly RUN_ARGV="${STUB_DIR}/run-argv"
readonly EXEC_ARGV="${STUB_DIR}/exec-argv"
readonly EXEC_SQL="${STUB_DIR}/exec-sql"
readonly EXEC_DATABASE_URL="${STUB_DIR}/exec-database-url"
readonly RM_ARGV="${STUB_DIR}/rm-argv"
readonly RUN_ENV_FILE_PATH="${STUB_DIR}/run-env-file-path"
readonly RUN_ENV_FILE_MODE="${STUB_DIR}/run-env-file-mode"
readonly TIMEOUT_ARGS="${STUB_DIR}/timeout-args"
readonly NPM_CI_ARGS="${STUB_DIR}/npm-ci-args"
readonly APPLY_ARGS="${STUB_DIR}/apply-args"
readonly APPLY_ENVIRONMENT="${STUB_DIR}/apply-environment"
readonly APPLY_CAPTURE="${STUB_DIR}/applied-copy"
readonly PROJECT_COUNTS="${STUB_DIR}/project-counts"
readonly EXECUTOR_READY_FLAG="${STUB_DIR}/executor-ready"
readonly PSQL_FAILS_FLAG="${STUB_DIR}/psql-fails"
readonly APPLY_FAILS_FLAG="${STUB_DIR}/apply-fails"
readonly TIMEOUT_EXIT="${STUB_DIR}/timeout-exit"
readonly RUNNING_CONTAINERS="${STUB_DIR}/running-containers"
readonly APP_ENVIRONMENT="${WORK_DIR}/app-environment"
mkdir -p "${STUB_DIR}" "${BIN_DIR}"

# The stand-in docker. `inspect` prints the app's environment; `exec` is
# psql, answering from the SQL it is sent; `run` records its command line,
# then runs the command after the image in -w, with only the --env-file and
# -e values set. Paths are written in now, because the cleared environment
# of a run can't carry them.
cat >"${BIN_DIR}/docker" <<STUB
#!/usr/bin/env bash
set -euo pipefail
echo "\$1" >>'${DOCKER_CALLS}'
case "\$1" in
  inspect)
    cat '${APP_ENVIRONMENT}'
    ;;
  exec)
    printf '%s\n' "\$@" >'${EXEC_ARGV}'
    shift
    env_file=''
    while [[ \$# -gt 0 ]]; do
      case "\$1" in
        -i) shift ;;
        --env-file) env_file="\$2"; shift 2 ;;
        *) break ;;
      esac
    done
    sql="\$(cat)"
    printf '%s\n' "\${sql}" >>'${EXEC_SQL}'
    { grep '^DATABASE_URL=' "\${env_file}" || true; } | cut -d= -f2- >'${EXEC_DATABASE_URL}'
    if [[ -e '${PSQL_FAILS_FLAG}' ]]; then echo 'psql: error: connection failed' >&2; exit 2; fi
    case "\${sql}" in
      *to_regclass*) if [[ -e '${EXECUTOR_READY_FLAG}' ]]; then echo t; else echo f; fi ;;
      *'from project'*) cat '${PROJECT_COUNTS}' ;;
      *) echo 'stand-in docker: unexpected SQL' >&2; exit 99 ;;
    esac
    ;;
  logs)
    echo '[durable] executor not started: VOCION_SCHEDULE_OWNER is not 1'
    echo 'error: connect failed for ${APP_DATABASE_URL}'
    ;;
  rm)
    shift
    printf '%s\n' "\$*" >>'${RM_ARGV}'
    ;;
  ps)
    cat '${RUNNING_CONTAINERS}' 2>/dev/null || true
    ;;
  wait) ;;
  run)
    printf '%s\n' "\$@" >'${RUN_ARGV}'
    shift
    workdir=''
    settings=()
    while [[ \$# -gt 0 ]]; do
      case "\$1" in
        --rm | --init) shift ;;
        --name | --network | -v) shift 2 ;;
        -w) workdir="\$2"; shift 2 ;;
        --env-file)
          ls -l "\$2" | cut -c1-10 >'${RUN_ENV_FILE_MODE}'
          echo "\$2" >'${RUN_ENV_FILE_PATH}'
          while IFS= read -r line; do settings+=("\${line}"); done <"\$2"
          shift 2
          ;;
        -e) settings+=("\$2"); shift 2 ;;
        -*) echo "stand-in docker: unexpected option \$1" >&2; exit 99 ;;
        *) break ;;
      esac
    done
    shift # the image
    cd "\${workdir}"
    exec env -i PATH='${BIN_DIR}:/usr/bin:/bin:/usr/sbin:/sbin' "\${settings[@]}" "\$@" </dev/null
    ;;
  *) echo "stand-in docker: unexpected command \$1" >&2; exit 99 ;;
esac
STUB

# The stand-in timeout: records the limit of the apply run, then either
# runs the command or, when a case writes an exit code for it, reports the
# limit was hit with that code (124, or 137 after a kill) without running it.
cat >"${BIN_DIR}/timeout" <<STUB
#!/usr/bin/env bash
set -euo pipefail
if [[ "\$1" == --kill-after=* ]]; then
  printf '%s\n' "\$1" "\$2" >'${TIMEOUT_ARGS}'
  if [[ -e '${TIMEOUT_EXIT}' ]]; then exit "\$(cat '${TIMEOUT_EXIT}')"; fi
  shift 2
else
  shift
fi
exec "\$@"
STUB

# The stand-in npm, run inside the stand-in container. `ci` records its
# flags; `run workspace:apply -- <dir> --project <p> --applied-by <x>`
# records its working directory, arguments and environment, and copies
# <dir>, because an overlaid copy is deleted when the script exits.
cat >"${BIN_DIR}/npm" <<STUB
#!/usr/bin/env bash
set -euo pipefail
case "\$1" in
  ci) printf '%s\n' "\$@" >'${NPM_CI_ARGS}' ;;
  run)
    printf '%s\n' "\${PWD}" "\$@" >'${APPLY_ARGS}'
    env >'${APPLY_ENVIRONMENT}'
    cp -R "\$4" '${APPLY_CAPTURE}'
    [[ ! -e '${APPLY_FAILS_FLAG}' ]]
    ;;
  *) echo "stand-in npm: unexpected command \$1" >&2; exit 99 ;;
esac
STUB
chmod +x "${BIN_DIR}/docker" "${BIN_DIR}/timeout" "${BIN_DIR}/npm"

# A scratch parent project: a git checkout holding vocion-core, the
# workspace and a dev overlay, with secret files where real parents keep
# them. Fixture names come from the cast in realDataGuard.ts.
readonly PARENT="${WORK_DIR}/parent"
readonly CORE="${PARENT}/vocion-core"
readonly WORKSPACE="${PARENT}/workspace/northwind"
readonly OVERLAY="${PARENT}/workspace/overlays/dev"
mkdir -p "${CORE}/infra/aws" "${CORE}/packages/core" "${CORE}/node_modules/some-package" \
  "${WORKSPACE}/sources" "${OVERLAY}/sources"
cp "${SOURCE_SCRIPT}" "${CORE}/infra/aws/apply-workspace.sh"
echo 'AUTH_SECRET=core-secret' >"${CORE}/.env.production"
echo 'AUTH_SECRET=' >"${CORE}/packages/core/.env.example"
echo 'TOKEN=package-file' >"${CORE}/node_modules/some-package/.env"
echo 'AWS_SECRET=parent-secret' >"${PARENT}/.env.local"
printf 'name: northwind\norgId: northwind\n' >"${WORKSPACE}/workspace.yaml"
printf "slug: helpdesk\nsubjectPrefix: ''\n" >"${WORKSPACE}/sources/helpdesk.yaml"
printf "slug: helpdesk\nsubjectPrefix: '[TEST]'\n" >"${OVERLAY}/sources/helpdesk.yaml"
git -C "${PARENT}" init -q
git -C "${PARENT}" add -A
git -C "${PARENT}" -c user.name=test -c user.email=test@example.com \
  -c commit.gpgsign=false commit -q -m scratch
# A core checkout of its own (no parent), with a workspace inside it.
readonly STANDALONE_CORE="${WORK_DIR}/standalone-core"
mkdir -p "${STANDALONE_CORE}/infra/aws" "${STANDALONE_CORE}/demo/workspace"
cp "${SOURCE_SCRIPT}" "${STANDALONE_CORE}/infra/aws/apply-workspace.sh"
printf 'name: demo\n' >"${STANDALONE_CORE}/demo/workspace/workspace.yaml"
git -C "${STANDALONE_CORE}" init -q
git -C "${STANDALONE_CORE}" add -A
git -C "${STANDALONE_CORE}" -c user.name=test -c user.email=test@example.com \
  -c commit.gpgsign=false commit -q -m scratch
# A workspace that isn't in any git checkout.
readonly LOOSE_WORKSPACE="${WORK_DIR}/loose/northwind"
mkdir -p "${LOOSE_WORKSPACE}"
printf 'name: northwind\n' >"${LOOSE_WORKSPACE}/workspace.yaml"
# A git worktree of the parent, whose `.git` is a file pointing back at the
# parent's git folder.
readonly PARENT_WORKTREE="${WORK_DIR}/parent-worktree"
git -C "${PARENT}" worktree add -q "${PARENT_WORKTREE}"

readonly APP_SETTINGS="DATABASE_URL=${APP_DATABASE_URL}
AWS_REGION=us-west-2
VOCION_AGENTCORE_REGION=us-west-2
VOCION_SCHEDULE_OWNER=1
DURABLE_APP_VERSION=v7
WORKSPACE_TEMPLATE_VARS=CRM_URL, not a name ,HELPDESK_HOST
CRM_URL=https://crm.example
HELPDESK_HOST=help.example
UNLISTED=stays-in-the-app
AUTH_SECRET=never-leaves-the-app
PATH=/usr/local/bin:/usr/bin"

failures=0
last_output=''
all_output=''
# One case's settings, reset by set_up_case.
case_workspace_dir=''
case_project=''
case_overlay_dir=''
case_applied_by=''
case_timeout_seconds=''
case_core_dir=''
case_poll_seconds=''

# Records one failed check and keeps going, so one run lists every failure.
fail() {
  echo "FAIL: $1" >&2
  failures=$((failures + 1))
}

# Clears every record and flag, and sets up a box whose app has
# APP_SETTINGS, whose database has one matching project of two, and whose
# executor is up. Cases change what they test after calling this.
set_up_case() {
  rm -rf "${STUB_DIR:?}"/*
  printf '%s\n' "${APP_SETTINGS}" >"${APP_ENVIRONMENT}"
  echo '2 1' >"${PROJECT_COUNTS}"
  touch "${EXECUTOR_READY_FLAG}"
  case_workspace_dir="${WORKSPACE}"
  case_project="${PROJECT}"
  case_overlay_dir=''
  case_applied_by=''
  case_timeout_seconds=''
  case_core_dir="${CORE}"
  case_poll_seconds=0
}

# Runs the script with no terminal and only this case's settings, keeps its
# output, and fails the check unless it exits with the expected status.
run_case() {
  local expected="$1" description="$2" actual=0
  last_output="$(env WORKSPACE_DIR="${case_workspace_dir}" WORKSPACE_PROJECT="${case_project}" \
    WORKSPACE_OVERLAY_DIR="${case_overlay_dir}" WORKSPACE_APPLIED_BY="${case_applied_by}" \
    APPLY_TIMEOUT_SECONDS="${case_timeout_seconds}" EXECUTOR_WAIT_ATTEMPTS=2 \
    EXECUTOR_POLL_SECONDS="${case_poll_seconds}" PATH="${BIN_DIR}:${PATH}" \
    bash "${case_core_dir}/infra/aws/apply-workspace.sh" </dev/null 2>&1)" || actual=$?
  all_output="${all_output}${last_output}"
  if [[ "${actual}" != "${expected}" ]]; then
    fail "${description}: exited ${actual}, expected ${expected}"
    printf '%s\n' "${last_output}" >&2
  fi
}

# Fails the check if a container was run or core was asked to apply.
expect_nothing_applied() {
  if grep -qx run "${DOCKER_CALLS}" 2>/dev/null; then
    fail "$1: a container was run"
  fi
  if [[ -e "${APPLY_ARGS}" ]]; then
    fail "$1: core was asked to apply"
  fi
}

# Fails the check unless the output says what was expected.
expect_output() {
  if ! grep -qF -- "$2" <<<"${last_output}"; then
    fail "$1: output doesn't say '$2'"
  fi
}

# Fails the check unless a recorded command line, one argument per line,
# matches the expected arguments exactly. Shows the difference.
expect_command_line() {
  local description="$1" recorded="$2"
  shift 2
  if [[ ! -e "${recorded}" ]]; then
    fail "${description}: the command was never run"
    return
  fi
  if ! diff <(printf '%s\n' "$@") "${recorded}" >"${STUB_DIR}/difference"; then
    fail "${description}: command line differs (< expected, > actual)"
    cat "${STUB_DIR}/difference" >&2
  fi
}

# The value of one setting the apply saw, or nothing.
applied_setting() {
  { grep -E "^$1=" "${APPLY_ENVIRONMENT}" || true; } | cut -d= -f2-
}

# Fails the check if docker was called at all in the last case.
expect_no_docker() {
  if [[ -e "${DOCKER_CALLS}" ]]; then
    fail "$1: docker was called: $(tr '\n' ' ' <"${DOCKER_CALLS}")"
  fi
}

# Line n of a record file.
recorded_line() {
  sed -n "$2p" "$1"
}

# ---------------------------------------------------------------------------
# With an overlay: the apply gets an overlaid copy, with the app's settings.
set_up_case
case_overlay_dir="${OVERLAY}"
case_applied_by='deploy@abc1234'
run_case 0 "overlay"
applied_copy="$(recorded_line "${APPLY_ARGS}" 5)"
settings_file="$(cat "${RUN_ENV_FILE_PATH}" 2>/dev/null || true)"
expect_command_line "overlay: docker run" "${RUN_ARGV}" \
  run --rm --init --name vocion-workspace-apply --network vocion_default \
  -v "${CORE}:${CORE}" \
  -v "${applied_copy}:${applied_copy}:ro" \
  -v "/dev/null:${CORE}/.env.production:ro" \
  -v vocion-workspace-apply-npm-cache:/root/.npm \
  -w "${CORE}" --env-file "${settings_file}" \
  -e GIT_CONFIG_COUNT=1 -e GIT_CONFIG_KEY_0=safe.directory -e 'GIT_CONFIG_VALUE_0=*' \
  -e GIT_DISCOVERY_ACROSS_FILESYSTEM=1 \
  "${IMAGE}" bash -c "${CONTAINER_COMMAND}" "${applied_copy}" "${PROJECT}" deploy@abc1234
expect_command_line "overlay: npm ci" "${NPM_CI_ARGS}" \
  ci --include=dev --ignore-scripts --no-audit --no-fund
expect_command_line "overlay: workspace:apply" "${APPLY_ARGS}" \
  "${CORE}" run workspace:apply -- "${applied_copy}" --project "${PROJECT}" --applied-by deploy@abc1234
expect_command_line "overlay: timeout" "${TIMEOUT_ARGS}" --kill-after=30 900
if [[ "${applied_copy}" == "${WORKSPACE}" ]]; then
  fail "overlay: applied the committed folder, not the overlaid copy"
fi
if ! grep -qF "subjectPrefix: '[TEST]'" "${APPLY_CAPTURE}/sources/helpdesk.yaml" 2>/dev/null; then
  fail "overlay: the overlay's file didn't replace the workspace's"
fi
if [[ ! -e "${APPLY_CAPTURE}/workspace.yaml" ]]; then
  fail "overlay: a file only the workspace has was dropped"
fi
if [[ -n "$(git -C "${PARENT}" status --porcelain)" ]]; then
  fail "overlay: the committed folder was changed"
fi
if [[ -e "${applied_copy}" ]]; then
  fail "overlay: the overlaid copy was left on disk"
fi
if [[ "$(applied_setting DATABASE_URL)" != "${APP_DATABASE_URL}" ]]; then
  fail "overlay: the apply didn't get the app's DATABASE_URL"
fi
if [[ "$(applied_setting VOCION_SCHEDULE_OWNER)" != 1 ]]; then
  fail "overlay: the apply didn't get VOCION_SCHEDULE_OWNER=1, so it would skip schedules"
fi
if [[ "$(applied_setting VOCION_AGENTCORE_REGION)" != us-west-2 || "$(applied_setting AWS_REGION)" != us-west-2 ]]; then
  fail "overlay: the apply didn't get the app's regions"
fi
if [[ -n "$(applied_setting AUTH_SECRET)" || -n "$(applied_setting UNLISTED)" ]]; then
  fail "overlay: a setting the apply doesn't need left the app container"
fi
if [[ "$(applied_setting CRM_URL)" != https://crm.example || "$(applied_setting HELPDESK_HOST)" != help.example ]]; then
  fail "overlay: a variable WORKSPACE_TEMPLATE_VARS names didn't reach the apply"
fi
if [[ "$(applied_setting WORKSPACE_TEMPLATE_VARS)" != 'CRM_URL, not a name ,HELPDESK_HOST' ]]; then
  fail "overlay: WORKSPACE_TEMPLATE_VARS didn't reach the apply as the app has it"
fi
if [[ "$(applied_setting DURABLE_APP_VERSION)" != v7 ]]; then
  fail "overlay: the app's DURABLE_APP_VERSION didn't reach the apply, so its jobs would go to another executor"
fi
if [[ "$(applied_setting PATH)" != "${BIN_DIR}:/usr/bin:/bin:/usr/sbin:/sbin" ]]; then
  fail "overlay: the app's PATH replaced the container's"
fi
if [[ "$(cat "${RUN_ENV_FILE_MODE}" 2>/dev/null)" != '-rw-------' ]]; then
  fail "overlay: the settings file wasn't 0600"
fi
if [[ -z "${settings_file}" || -e "${settings_file}" ]]; then
  fail "overlay: the file holding the app's settings was left on disk"
fi
if [[ "$(cat "${EXEC_DATABASE_URL}" 2>/dev/null)" != "${APP_DATABASE_URL}" ]]; then
  fail "overlay: the database checks didn't use the app's DATABASE_URL"
fi
# shellcheck disable=SC2016 # psql's backquotes, compared as written.
if [[ "$(head -1 "${EXEC_SQL}" 2>/dev/null)" != '\connect `printenv DATABASE_URL`' ]]; then
  fail "overlay: the database checks don't connect to the app's DATABASE_URL first"
fi
if [[ "$(tr '\n' ' ' <"${DOCKER_CALLS}")" != 'inspect exec exec ps rm run ' ]]; then
  fail "overlay: docker calls out of order: $(tr '\n' ' ' <"${DOCKER_CALLS}")"
fi
if [[ "$(cat "${RM_ARGV}" 2>/dev/null)" != '-f vocion-workspace-apply' ]]; then
  fail "overlay: a leftover apply container isn't removed before the run"
fi
expect_output "overlay" '[apply-workspace] applied'

# Without an overlay: the workspace and its checkout's .git are mounted
# read-only, nothing else of the parent, and core's .env file is covered.
set_up_case
case_timeout_seconds=45
run_case 0 "no overlay"
settings_file="$(cat "${RUN_ENV_FILE_PATH}" 2>/dev/null || true)"
expect_command_line "no overlay: docker run" "${RUN_ARGV}" \
  run --rm --init --name vocion-workspace-apply --network vocion_default \
  -v "${CORE}:${CORE}" \
  -v "${WORKSPACE}:${WORKSPACE}:ro" \
  -v "${PARENT}/.git:${PARENT}/.git:ro" \
  -v "/dev/null:${CORE}/.env.production:ro" \
  -v vocion-workspace-apply-npm-cache:/root/.npm \
  -w "${CORE}" --env-file "${settings_file}" \
  -e GIT_CONFIG_COUNT=1 -e GIT_CONFIG_KEY_0=safe.directory -e 'GIT_CONFIG_VALUE_0=*' \
  -e GIT_DISCOVERY_ACROSS_FILESYSTEM=1 \
  "${IMAGE}" bash -c "${CONTAINER_COMMAND}" "${WORKSPACE}" "${PROJECT}" deploy
expect_command_line "no overlay: timeout" "${TIMEOUT_ARGS}" --kill-after=30 45
expect_command_line "no overlay: project check" "${EXEC_ARGV}" \
  exec -i --env-file "${settings_file}" vocion-postgres \
  psql -X -q -t -A -F ' ' -U postgres -d postgres -v ON_ERROR_STOP=1 -v project=

# A workspace outside any git checkout is mounted on its own, and says so.
set_up_case
case_workspace_dir="${LOOSE_WORKSPACE}"
run_case 0 "workspace outside git"
if ! grep -qxF -- "${LOOSE_WORKSPACE}:${LOOSE_WORKSPACE}:ro" "${RUN_ARGV}" 2>/dev/null; then
  fail "workspace outside git: the folder isn't mounted read-only"
fi
if [[ "$(grep -c ':ro$' "${RUN_ARGV}")" != 2 ]]; then
  fail "workspace outside git: mounted more than the folder and core's .env cover"
fi
expect_output "workspace outside git" "isn't in a git checkout"

# A workspace in a git worktree: its .git file and both git folders it
# points at are mounted read-only.
set_up_case
case_workspace_dir="${PARENT_WORKTREE}/workspace/northwind"
run_case 0 "workspace in a worktree"
for git_path in "${PARENT_WORKTREE}/.git" "${PARENT}/.git/worktrees/parent-worktree" "${PARENT}/.git"; do
  if ! grep -qxF -- "${git_path}:${git_path}:ro" "${RUN_ARGV}" 2>/dev/null; then
    fail "workspace in a worktree: ${git_path} isn't mounted read-only"
  fi
done

# An app that isn't the schedule owner gets no executor wait: the apply
# skips schedules there.
set_up_case
printf '%s\n' "${APP_SETTINGS}" | sed 's/^VOCION_SCHEDULE_OWNER=1$/VOCION_SCHEDULE_OWNER=0/' >"${APP_ENVIRONMENT}"
rm "${EXECUTOR_READY_FLAG}"
run_case 0 "not the schedule owner"
if grep -q to_regclass "${EXEC_SQL}"; then
  fail "not the schedule owner: waited for an executor that never comes"
fi
expect_output "not the schedule owner" '[apply-workspace] applied'

# An app with its own DURABLE_DATABASE_URL: the executor check reads that
# database, the project check still reads DATABASE_URL.
set_up_case
printf '%s\nDURABLE_DATABASE_URL=postgres://durable:not-a-real-password@postgres:5432/durable\n' \
  "${APP_SETTINGS}" >"${APP_ENVIRONMENT}"
run_case 0 "separate durable database"
# shellcheck disable=SC2016 # psql's backquotes, matched as written.
if [[ "$(grep -c '^.connect `printenv DURABLE_DATABASE_URL`$' "${EXEC_SQL}")" != 1 \
  || "$(grep -c '^.connect `printenv DATABASE_URL`$' "${EXEC_SQL}")" != 1 ]]; then
  fail "separate durable database: the checks didn't each connect to their own database"
fi

# An earlier apply is still running: this run waits for it, then removes it.
set_up_case
echo vocion-workspace-apply >"${RUNNING_CONTAINERS}"
run_case 0 "earlier apply running"
if [[ "$(tr '\n' ' ' <"${DOCKER_CALLS}")" != 'inspect exec exec ps wait rm run ' ]]; then
  fail "earlier apply running: didn't wait for it before removing it: $(tr '\n' ' ' <"${DOCKER_CALLS}")"
fi

# A workspace inside the core checkout needs no mount of its own.
set_up_case
case_core_dir="${STANDALONE_CORE}"
case_workspace_dir="${STANDALONE_CORE}/demo/workspace"
run_case 0 "workspace inside core"
if grep -q ':ro$' < <(grep -v '^/dev/null:' "${RUN_ARGV}"); then
  fail "workspace inside core: mounted a second time, which docker refuses"
fi
if ! grep -qxF -- "${STANDALONE_CORE}:${STANDALONE_CORE}" "${RUN_ARGV}" 2>/dev/null; then
  fail "workspace inside core: the core checkout isn't mounted read-write"
fi
if [[ "$(recorded_line "${APPLY_ARGS}" 5)" != "${STANDALONE_CORE}/demo/workspace" ]]; then
  fail "workspace inside core: didn't apply the folder itself"
fi

# A fresh box with no projects applies nothing, succeeds, and doesn't wait
# for an executor.
set_up_case
echo '0 0' >"${PROJECT_COUNTS}"
rm "${EXECUTOR_READY_FLAG}"
run_case 0 "fresh box"
expect_nothing_applied "fresh box"
expect_output "fresh box" 'no projects in the database yet'
expect_command_line "fresh box: project check" "${EXEC_ARGV}" \
  exec -i --env-file "$(recorded_line "${EXEC_ARGV}" 4)" vocion-postgres \
  psql -X -q -t -A -F ' ' -U postgres -d postgres -v ON_ERROR_STOP=1 -v "project=${PROJECT}"
if grep -q to_regclass "${EXEC_SQL}"; then
  fail "fresh box: waited for the executor"
fi

# Projects exist, none of them this one.
set_up_case
echo '3 0' >"${PROJECT_COUNTS}"
run_case 1 "wrong project"
expect_nothing_applied "wrong project"
expect_output "wrong project" "no project has id or slug ${PROJECT}"

# psql can't reach the app's database.
set_up_case
touch "${PSQL_FAILS_FLAG}"
run_case 1 "psql fails"
expect_nothing_applied "psql fails"

# The job executor never comes up: only its [durable] lines are shown.
set_up_case
rm "${EXECUTOR_READY_FLAG}"
run_case 1 "executor never up"
expect_nothing_applied "executor never up"
expect_output "executor never up" '[durable] executor not started'

# The app has no DATABASE_URL.
set_up_case
printf 'AWS_REGION=us-west-2\nVOCION_SCHEDULE_OWNER=1\n' >"${APP_ENVIRONMENT}"
run_case 1 "app without DATABASE_URL"
expect_nothing_applied "app without DATABASE_URL"
if grep -qx exec "${DOCKER_CALLS}"; then
  fail "app without DATABASE_URL: the database was queried anyway"
fi

# Missing or bad settings stop before docker is called at all.
set_up_case
case_project=''
run_case 1 "no WORKSPACE_PROJECT"
expect_no_docker "no WORKSPACE_PROJECT"
set_up_case
case_workspace_dir="${WORK_DIR}/no-such-folder"
run_case 1 "WORKSPACE_DIR missing"
expect_no_docker "WORKSPACE_DIR missing"
set_up_case
case_overlay_dir="${WORK_DIR}/no-such-overlay"
run_case 1 "overlay missing"
expect_no_docker "overlay missing"
set_up_case
case_timeout_seconds=soon
run_case 1 "timeout not a number"
expect_no_docker "timeout not a number"
set_up_case
case_timeout_seconds=08
run_case 1 "timeout with a leading zero"
expect_no_docker "timeout with a leading zero"
set_up_case
case_poll_seconds=2s
run_case 1 "poll seconds not a number"
expect_no_docker "poll seconds not a number"

# The apply itself fails.
set_up_case
touch "${APPLY_FAILS_FLAG}"
run_case 1 "apply fails"
if grep -qF '[apply-workspace] applied' <<<"${last_output}"; then
  fail "apply fails: still reported as applied"
fi
if [[ "$(sed -n 2p "${RM_ARGV}" 2>/dev/null)" != '-f vocion-workspace-apply' ]]; then
  fail "apply fails: the container wasn't removed afterwards"
fi

# The apply runs past its limit.
set_up_case
echo 124 >"${TIMEOUT_EXIT}"
run_case 1 "timeout"
expect_output "timeout" 'ran past APPLY_TIMEOUT_SECONDS=900'
if [[ "$(sed -n 2p "${RM_ARGV}" 2>/dev/null)" != '-f vocion-workspace-apply' ]]; then
  fail "timeout: the stopped container wasn't removed"
fi

# The apply ignored the stop and had to be killed.
set_up_case
echo 137 >"${TIMEOUT_EXIT}"
run_case 1 "killed after timeout"
expect_output "killed after timeout" 'was killed (exit 137)'
if [[ "$(sed -n 2p "${RM_ARGV}" 2>/dev/null)" != '-f vocion-workspace-apply' ]]; then
  fail "killed after timeout: the container wasn't removed"
fi

if grep -q 'not-a-real-password' <<<"${all_output}"; then
  fail "the database password was printed"
fi

if [[ "${failures}" -gt 0 ]]; then
  echo "${failures} check(s) failed" >&2
  exit 1
fi
echo "infra/aws/apply-workspace.sh: all checks passed"
