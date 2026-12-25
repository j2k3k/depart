#!/usr/bin/env sh
# Depart (by Cantos AI) — Linux/POSIX encrypted backup helper (delegates to bin/depart.mjs).
set -eu
SCRIPT_DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
APP_DIR="$(CDPATH= cd -- "$SCRIPT_DIR/.." && pwd)"
cd "$APP_DIR"

. "$SCRIPT_DIR/_find_node.sh"

case "${1:-}" in
  verify|--verify)
    shift
    exec "$NODE" bin/depart.mjs verify "$@"
    ;;
  restore|--restore)
    shift
    exec "$NODE" bin/depart.mjs restore "$@"
    ;;
  backup)
    shift
    exec "$NODE" bin/depart.mjs backup "$@"
    ;;
  *)
    exec "$NODE" bin/depart.mjs backup "$@"
    ;;
esac
