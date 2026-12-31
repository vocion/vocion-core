#!/usr/bin/env bash
# Re-renders test/user-data.terraform-rendered.sh with OpenTofu's own
# templatefile(), from core's infra/terraform/user-data.sh. Run after changing
# that script; the CDK renderer test then checks it renders identically.
# Needs `tofu` and `python3`. Reads nothing from AWS.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
tf="$(cd "${here}/../../terraform" && pwd)"
work="$(mktemp -d)"
trap 'rm -rf "${work}"' EXIT
cp "${tf}/user-data.sh" "${work}/user-data.sh"
cd "${work}"
echo 'jsonencode(templatefile("user-data.sh", {secret_id="vocion/production", region="us-east-1", git_repo="https://github.com/vocion/core.git", git_ref="main"}))' \
  | tofu console \
  | python3 -c 'import json,sys; sys.stdout.write(json.loads(json.loads(sys.stdin.read().strip())))' \
  > "${here}/user-data.terraform-rendered.sh"
echo "wrote ${here}/user-data.terraform-rendered.sh"
