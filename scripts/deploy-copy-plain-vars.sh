#!/usr/bin/env bash
# Deploy SMSinBox to a COPY account (e.g. OXI SI) with the six credential
# values as PLAINTEXT vars (type plain_text) instead of secrets, so they show
# as readable variables in the Cloudflare dashboard.
#
# Repo secrets stay secrets in GitHub: the values arrive here only through
# environment variables and are never written to disk or printed.
#
# This script is ONLY for the copy deployment. The original site (Agents
# account) still deploys through .github/workflows/deploy.yml, which syncs
# the same values as secrets. Flipping the original site needs Roye's
# explicit decision; do not point this script at the original account.
#
# Usage (run from the repo root, or anywhere: the script cds to the repo):
#   CLOUDFLARE_ACCOUNT_ID=<copy account id> \
#   CLOUDFLARE_API_TOKEN=<copy account token> \
#   COPY_ADMIN_USERNAME=<value> COPY_ADMIN_PASSWORD=<value> \
#   COPY_AI_MODEL=<value> COPY_DEVICE_JWT_SECRET=<value> \
#   COPY_GH_CLIENT_ID=<value> COPY_GH_CLIENT_SECRET=<value> \
#   [WRANGLER_CONFIG=<copy wrangler config>] \
#   scripts/deploy-copy-plain-vars.sh
#
# The copy deployment line prepares WRANGLER_CONFIG beforehand (copy D1
# database_id, copy cron) if it differs from wrangler.jsonc.
#
# Steps:
#   1. Validate all six values are present and single-line.
#   2. Delete any same-name secrets already on the copy Worker, so a
#      plain_text var with the same name does not collide with a secret
#      binding. A fresh copy has none; a 404 here is fine.
#   3. One `wrangler deploy` with the six values as `--var NAME:VALUE`
#      (wrangler stores CLI --var entries as plain_text bindings).
#   4. Verify through the Cloudflare API that the newest deployed version
#      lists all six as plain_text and none as secret_text. Values are
#      never printed; only names and types are shown.
set -euo pipefail

cd "$(dirname "$0")/.."

: "${CLOUDFLARE_ACCOUNT_ID:?CLOUDFLARE_ACCOUNT_ID is required (copy account)}"
: "${CLOUDFLARE_API_TOKEN:?CLOUDFLARE_API_TOKEN is required (copy account)}"

NAMES=(ADMIN_USERNAME ADMIN_PASSWORD AI_MODEL DEVICE_JWT_SECRET GH_CLIENT_ID GH_CLIENT_SECRET)
VALUES=(COPY_ADMIN_USERNAME COPY_ADMIN_PASSWORD COPY_AI_MODEL COPY_DEVICE_JWT_SECRET COPY_GH_CLIENT_ID COPY_GH_CLIENT_SECRET)

for var in "${VALUES[@]}"; do
  if [ -z "${!var:-}" ]; then
    echo "error: $var is empty or unset" >&2
    exit 1
  fi
  if [ "$(printf '%s' "${!var}" | wc -l)" -ne 0 ]; then
    echo "error: $var must be a single line" >&2
    exit 1
  fi
done

WORKER_NAME="${WORKER_NAME:-smsinbox}"
WRANGLER_CONFIG="${WRANGLER_CONFIG:-wrangler.jsonc}"
API="https://api.cloudflare.com/client/v4/accounts/$CLOUDFLARE_ACCOUNT_ID"

# 1. Delete same-name secrets first (no-op on a fresh copy).
for name in "${NAMES[@]}"; do
  code=$(curl -s -o /dev/null -w '%{http_code}' -X DELETE \
    -H "Authorization: Bearer $CLOUDFLARE_API_TOKEN" \
    "$API/workers/scripts/$WORKER_NAME/secrets/$name")
  echo "delete secret $name: HTTP $code"
  if [ "$code" != "200" ] && [ "$code" != "404" ]; then
    echo "error: unexpected HTTP $code deleting secret $name" >&2
    exit 1
  fi
done

# 2. Deploy once, with the six values as plain_text vars.
# NOTE: values travel as command-line arguments to wrangler for the duration
# of this one deploy only. Do not run this script with `set -x` and do not
# add logging that prints the command line.
npx wrangler deploy --config "$WRANGLER_CONFIG" \
  --var "ADMIN_USERNAME:${COPY_ADMIN_USERNAME}" \
  --var "ADMIN_PASSWORD:${COPY_ADMIN_PASSWORD}" \
  --var "AI_MODEL:${COPY_AI_MODEL}" \
  --var "DEVICE_JWT_SECRET:${COPY_DEVICE_JWT_SECRET}" \
  --var "GH_CLIENT_ID:${COPY_GH_CLIENT_ID}" \
  --var "GH_CLIENT_SECRET:${COPY_GH_CLIENT_SECRET}"

# 3. Verify the newest version's bindings through the API.
CLOUDFLARE_ACCOUNT_ID="$CLOUDFLARE_ACCOUNT_ID" \
CLOUDFLARE_API_TOKEN="$CLOUDFLARE_API_TOKEN" \
WORKER_NAME="$WORKER_NAME" \
python3 - <<'PY'
import json
import os
import sys
import urllib.request

account = os.environ["CLOUDFLARE_ACCOUNT_ID"]
token = os.environ["CLOUDFLARE_API_TOKEN"]
worker = os.environ["WORKER_NAME"]
expected = ["ADMIN_USERNAME", "ADMIN_PASSWORD", "AI_MODEL",
            "DEVICE_JWT_SECRET", "GH_CLIENT_ID", "GH_CLIENT_SECRET"]

def api(path):
    req = urllib.request.Request(
        f"https://api.cloudflare.com/client/v4/accounts/{account}{path}",
        headers={"Authorization": f"Bearer {token}"},
    )
    with urllib.request.urlopen(req, timeout=30) as resp:
        data = json.load(resp)
    if not data.get("success"):
        print("API error:", json.dumps(data.get("errors")), file=sys.stderr)
        sys.exit(1)
    return data["result"]

versions = api(f"/workers/scripts/{worker}/versions?page=1&per_page=1")
version = versions["items"][0]
detail = api(f"/workers/scripts/{worker}/versions/{version['id']}")
bindings = {b["name"]: b["type"] for b in detail["resources"]["bindings"]}

ok = True
for name in expected:
    got = bindings.get(name)
    print(f"{name}: {got}")
    if got != "plain_text":
        ok = False
if not ok:
    print("error: not all six values are plain_text on the newest version", file=sys.stderr)
    sys.exit(1)
print("verified: all six values are plain_text on version", version["number"])
PY
