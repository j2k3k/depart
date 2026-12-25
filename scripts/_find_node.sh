# Depart — Shared POSIX sh helper that locates Node.js (>=20) and sets $NODE.
# Sourced by Start_Depart.sh and Backup_Depart.sh (expects $APP_DIR to be set).
NODE=""
_depart_old_node=""

_depart_check_node() {
  _cand="$1"
  [ -n "$_cand" ] && [ -x "$_cand" ] || return 1
  _major="$("$_cand" -p "Number(process.versions.node.split('.')[0])" 2>/dev/null || echo 0)"
  case "$_major" in
    ''|*[!0-9]*) _major=0 ;;
  esac
  if [ "$_major" -ge 20 ]; then
    NODE="$_cand"
    return 0
  fi
  if [ -z "$_depart_old_node" ]; then _depart_old_node="$_cand"; fi
  return 1
}

if [ -n "${DEPART_NODE:-}" ]; then
  _depart_check_node "$DEPART_NODE" || true
else
  for _cand in \
    "$APP_DIR/.runtime/node/bin/node" \
    "$(command -v node 2>/dev/null || true)" \
    "/opt/homebrew/bin/node" \
    "/usr/local/bin/node"
  do
    if _depart_check_node "$_cand"; then
      break
    fi
  done
fi

if [ -z "$NODE" ]; then
  if [ -n "$_depart_old_node" ]; then
    echo "Error: Node.js 20+ is required (found $("$_depart_old_node" -v 2>/dev/null || echo unknown)). Install it from https://nodejs.org" >&2
  else
    echo "Error: Node.js (>=20) is required. Install it from https://nodejs.org" >&2
  fi
  exit 1
fi
unset _cand _major _depart_old_node
