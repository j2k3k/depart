#!/usr/bin/env sh
# Depart (by Cantos AI) — Linux/POSIX launcher (delegates to bin/depart.mjs).
set -eu
SCRIPT_DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
APP_DIR="$(CDPATH= cd -- "$SCRIPT_DIR/.." && pwd)"
cd "$APP_DIR"

. "$SCRIPT_DIR/_find_node.sh"

if [ ! -f "config.local.json" ] && [ ! -f "config.json" ] && [ -z "${DEPART_CONFIG:-}" ]; then
  "$NODE" bin/depart.mjs init
fi

if [ "$#" -eq 0 ]; then
  exec "$NODE" bin/depart.mjs start --restart --open
fi
exec "$NODE" bin/depart.mjs start --restart "$@"
