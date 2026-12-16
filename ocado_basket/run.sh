#!/usr/bin/env bash
set -euo pipefail

OPTIONS=/data/options.json
opt() { node -e 'const o = require(process.argv[1]); process.stdout.write(String(o[process.argv[2]] ?? ""))' "$OPTIONS" "$1"; }
API_TOKEN=$(opt api_token)
COOKIES_FILE=$(opt cookies_file)
COOKIES_FILE=${COOKIES_FILE:-ocado-cookies.json}

if [ -z "$API_TOKEN" ]; then
  echo "[ocado_basket] api_token is empty. Set one in the add-on configuration and restart." >&2
  exit 1
fi

# The Ocado session (cookies) lives in /data/.ocado/session.json, which survives restarts.
export HOME=/data

# If a fresh cookie export has been dropped in the add-on config folder, import it, then delete
# the export so the cookies don't sit in a folder that Samba / File editor can see.
if [ -f "/config/$COOKIES_FILE" ]; then
  echo "[ocado_basket] Importing Ocado session from /config/$COOKIES_FILE"
  node /app/dist/cli.js --provider ocado import-session --file "/config/$COOKIES_FILE"
  rm -f "/config/$COOKIES_FILE"
fi

if [ ! -f /data/.ocado/session.json ]; then
  echo "[ocado_basket] No Ocado session yet. Calls will fail until you import cookies (see the Documentation tab)." >&2
fi

export SUPERMARKET_PROVIDER=ocado
export SUPERMARKET_API_HOST=0.0.0.0
export SUPERMARKET_API_PORT=7876
export SUPERMARKET_API_TOKEN="$API_TOKEN"

exec node /app/dist/http-server.js
