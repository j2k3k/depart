#!/usr/bin/env sh
# Depart — Safe cross-platform uninstaller for macOS and Linux (strict POSIX sh).
# By default keeps your stories (data*/backups) and downloaded AI models (models/)
# unless you explicitly choose to remove them or pass --all.
#
# Usage: ./scripts/uninstall.sh [--dir PATH] [--keep-models] [--keep-data] [--all] [--yes]
set -eu

TARGET_DIR=""
REMOVE_MODELS="ask"
REMOVE_DATA="ask"
REMOVE_CONFIG="ask"
FLAG_ALL=0
FLAG_KEEP_MODELS=0
FLAG_KEEP_DATA=0
NON_INTERACTIVE=0

print_usage() {
  echo "Depart Uninstaller (macOS / Linux)"
  echo "Usage: ./scripts/uninstall.sh [options]"
  echo ""
  echo "Options:"
  echo "  --dir PATH     Depart folder to uninstall (default: auto-detected from script location)"
  echo "  --keep-models  Keep downloaded models (models/, tts/) without prompting"
  echo "  --keep-data    Keep stories, settings, and backups (data*, backups/) without prompting"
  echo "  --all          Remove everything including stories, backups, config, and models"
  echo "  --yes, -y      Non-interactive mode (keeps models & stories unless --all is also passed)"
  echo "  -h, --help     Show this help message"
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --dir)
      if [ "$#" -lt 2 ]; then echo "Error: --dir requires a path." >&2; exit 2; fi
      TARGET_DIR="$2"
      shift 2
      ;;
    --dir=*)
      TARGET_DIR="${1#--dir=}"
      shift
      ;;
    --keep-models)
      FLAG_KEEP_MODELS=1
      shift
      ;;
    --keep-data)
      FLAG_KEEP_DATA=1
      shift
      ;;
    --all)
      FLAG_ALL=1
      shift
      ;;
    -y|--yes)
      NON_INTERACTIVE=1
      shift
      ;;
    -h|--help)
      print_usage
      exit 0
      ;;
    *)
      echo "Error: Unknown option: $1" >&2
      print_usage >&2
      exit 2
      ;;
  esac
done

# Explicit --keep-* flags always override --all regardless of argument order.
if [ "$FLAG_ALL" -eq 1 ]; then
  REMOVE_MODELS="yes"
  REMOVE_DATA="yes"
  REMOVE_CONFIG="yes"
fi
[ "$FLAG_KEEP_MODELS" -eq 1 ] && REMOVE_MODELS="no"
[ "$FLAG_KEEP_DATA" -eq 1 ] && REMOVE_DATA="no"

SCRIPT_DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
if [ -z "$TARGET_DIR" ]; then
  if [ -f "$SCRIPT_DIR/package.json" ] && [ -f "$SCRIPT_DIR/bin/depart.mjs" ]; then
    TARGET_DIR="$SCRIPT_DIR"
  elif [ -f "$SCRIPT_DIR/../package.json" ] && [ -f "$SCRIPT_DIR/../bin/depart.mjs" ]; then
    TARGET_DIR="$(CDPATH= cd -- "$SCRIPT_DIR/.." && pwd)"
  elif [ -f "./package.json" ] && [ -f "./bin/depart.mjs" ]; then
    TARGET_DIR="$(pwd)"
  elif [ -f "$HOME/Documents/Depart/package.json" ] && [ -f "$HOME/Documents/Depart/bin/depart.mjs" ]; then
    TARGET_DIR="$HOME/Documents/Depart"
  elif [ -f "$HOME/Depart/package.json" ] && [ -f "$HOME/Depart/bin/depart.mjs" ]; then
    TARGET_DIR="$HOME/Depart"
  else
    echo "Error: Could not find a Depart installation. Pass --dir PATH." >&2
    exit 1
  fi
fi

if [ -L "$TARGET_DIR" ] || [ ! -d "$TARGET_DIR" ]; then
  echo "Error: Refusing to uninstall — target is missing or a symlink: $TARGET_DIR" >&2
  exit 1
fi
APP_DIR="$(CDPATH= cd -- "$TARGET_DIR" && pwd -P)"
HOME_REAL="$(CDPATH= cd -- "$HOME" 2>/dev/null && pwd -P || printf '%s' "$HOME")"

# Safety guard: refuse drive roots, home dir, newlines, symlinks, or non-Depart folders.
case "$APP_DIR" in
  *"
"*)
    echo "Error: Refusing to uninstall — invalid directory path." >&2
    exit 1
    ;;
esac
PKG_OK=0
if [ ! -L "$APP_DIR/package.json" ] && [ -f "$APP_DIR/package.json" ] && [ ! -L "$APP_DIR/bin/depart.mjs" ] && [ -f "$APP_DIR/bin/depart.mjs" ]; then
  if grep -Eq '(^|[[:space:]{,])"name"[[:space:]]*:[[:space:]]*"depart"([[:space:]},]|$)' -- "$APP_DIR/package.json"; then
    PKG_OK=1
  fi
fi
if [ "$APP_DIR" = "/" ] || [ "$APP_DIR" = "$HOME" ] || [ "$APP_DIR" = "$HOME_REAL" ] || [ "$PKG_OK" -ne 1 ]; then
  echo "Error: Refusing to uninstall — $APP_DIR does not look like a Depart installation." >&2
  exit 1
fi

echo "============================================================"
echo "  Depart — Local Uninstaller (macOS / Linux)"
echo "============================================================"
echo "Target folder: $APP_DIR"

ask_yes_no() {
  if [ "$2" = "y" ]; then
    printf '%s [Y/n]: ' "$1"
    IFS= read -r ans || ans="y"
    case "$ans" in [nN]|[nN][oO]) return 1 ;; *) return 0 ;; esac
  fi
  printf '%s [y/N]: ' "$1"
  IFS= read -r ans || ans="n"
  case "$ans" in [yY]|[yY][eE][sS]) return 0 ;; *) return 1 ;; esac
}

IS_TTY=0
if [ -t 0 ] && [ -t 1 ]; then IS_TTY=1; fi

if [ "$NON_INTERACTIVE" -eq 1 ] || [ "$IS_TTY" -eq 0 ]; then
  [ "$REMOVE_MODELS" = "ask" ] && REMOVE_MODELS="no"
  [ "$REMOVE_DATA" = "ask" ] && REMOVE_DATA="no"
  [ "$REMOVE_CONFIG" = "ask" ] && REMOVE_CONFIG="yes"
else
  if [ -d "$APP_DIR/.git" ]; then
    echo ""
    echo "Warning: This folder contains a .git repository."
  fi
  if [ "$REMOVE_MODELS" = "ask" ]; then
    REMOVE_MODELS="yes"
    if [ -d "$APP_DIR/models" ] || [ -d "$APP_DIR/tts" ] || [ -d "$APP_DIR/.depart-tts.noindex" ]; then
      if ask_yes_no 'Keep your downloaded .gguf / image models (models/, tts/)?' y; then REMOVE_MODELS="no"; fi
    fi
  fi
  if [ "$REMOVE_DATA" = "ask" ]; then
    REMOVE_DATA="yes"
    if [ -d "$APP_DIR/data" ] || [ -d "$APP_DIR/data.noindex" ] || [ -d "$APP_DIR/backups" ]; then
      if ask_yes_no 'Keep your stories, cards, and backups (data*, backups/)?' y; then REMOVE_DATA="no"; fi
    fi
  fi
  if [ "$REMOVE_CONFIG" = "ask" ]; then
    REMOVE_CONFIG="yes"
    if [ -f "$APP_DIR/config.local.json" ] || [ -f "$APP_DIR/config.json" ]; then
      if ask_yes_no 'Keep your local config (config.local.json)?' n; then REMOVE_CONFIG="no"; fi
    fi
  fi

  echo ""
  echo "Summary:"
  echo "  Remove app files, dependencies, and bundled runtime (.runtime/, node_modules/)"
  [ "$REMOVE_CONFIG" = "yes" ] && echo "  Remove config.local.json / config.json" || echo "  Keep   config.local.json / config.json"
  [ "$REMOVE_MODELS" = "yes" ] && echo "  Remove models/ and tts/" || echo "  Keep   your models in models/ and tts/ (cleaning KoboldCpp runtime & temp files)"
  [ "$REMOVE_DATA" = "yes" ] && echo "  Remove data/, data.noindex/, and backups/" || echo "  Keep   data/, data.noindex/, and backups/"
  echo ""
  if ! ask_yes_no 'Proceed with uninstall?' n; then
    echo "Uninstall cancelled."
    exit 0
  fi
fi

# Move out of APP_DIR before deleting files inside it.
cd -- "$HOME" 2>/dev/null || cd /tmp

stop_pid_if_scoped() {
  pid="$1"
  case "$pid" in
    ''|*[!0-9]*) return 0 ;;
  esac
  [ "$pid" -gt 1 ] || return 0
  cmd="$(ps -p "$pid" -o args= 2>/dev/null || true)"
  case "$cmd" in
    *"$APP_DIR/"*)
      kill -TERM "$pid" 2>/dev/null || true
      i=0
      while [ "$i" -lt 15 ] && kill -0 "$pid" 2>/dev/null; do
        sleep 0.2 2>/dev/null || sleep 1
        i=$((i + 1))
      done
      if kill -0 "$pid" 2>/dev/null; then
        kill -KILL "$pid" 2>/dev/null || true
      fi
      ;;
  esac
}

# 1. Stop running Depart server via PID metadata (never executes untrusted scripts in target dir)
echo "Stopping Depart if running..."
for pid_rel in data/.depart.pid.json data.noindex/.depart.pid.json .depart.pid.json; do
  pid_file="$APP_DIR/$pid_rel"
  if [ -f "$pid_file" ] && [ ! -L "$pid_file" ]; then
    for key in pid gatePid; do
      found_pid="$(sed -n "s/.*\"$key\"[[:space:]]*:[[:space:]]*\([0-9][0-9]*\).*/\1/p" -- "$pid_file" | head -n 1 || true)"
      if [ -n "$found_pid" ]; then
        stop_pid_if_scoped "$found_pid"
      fi
    done
  fi
done

# Stop any detached KoboldCpp process running strictly from inside this Depart folder.
ps -eo pid=,args= 2>/dev/null | while IFS= read -r line; do
  clean_line="${line#"${line%%[![:space:]]*}"}"
  p_id="${clean_line%%[[:space:]]*}"
  p_cmd="${clean_line#"$p_id"}"
  case "$p_cmd" in
    *"$APP_DIR/"*koboldcpp*)
      echo "Stopping KoboldCpp (PID $p_id)..."
      stop_pid_if_scoped "$p_id"
      ;;
  esac
done

# 2. Remove Desktop / app-menu shortcuts if they point to this Depart install
MAC_BUNDLE="$HOME/Desktop/Depart.app"
if [ -f "$MAC_BUNDLE/Contents/Resources/depart-app-dir.txt" ] && [ ! -L "$MAC_BUNDLE" ]; then
  BUNDLE_TARGET="$(cat -- "$MAC_BUNDLE/Contents/Resources/depart-app-dir.txt" 2>/dev/null || true)"
  if [ "$BUNDLE_TARGET" = "$APP_DIR" ]; then
    rm -rf -- "$MAC_BUNDLE"
    echo "Removed Desktop shortcut: $MAC_BUNDLE"
  fi
fi
for desk_entry in "$HOME/Desktop/Depart.desktop" "$HOME/.local/share/applications/depart.desktop"; do
  if [ -f "$desk_entry" ] && [ ! -L "$desk_entry" ] && grep -Fqx -- "Path=$APP_DIR" "$desk_entry"; then
    rm -f -- "$desk_entry"
    echo "Removed launcher: $desk_entry"
  fi
done

# 3. Remove Depart application files, dependencies, and bundled runtime
echo "Removing Depart application files..."
for d in addons bin docs examples scripts server shared tests web node_modules .runtime dist coverage output logs; do
  rm -rf -- "$APP_DIR/$d"
done
for f in package.json package-lock.json config.example.json README.md SECURITY.md LICENSE THIRD_PARTY_LICENSES.md .gitignore .depart.pid.json .depart-install.json Uninstall_Depart.bat Uninstall_Depart.command Uninstall_Depart.sh; do
  rm -f -- "$APP_DIR/$f"
done
for tmp_upd in "$APP_DIR"/.depart-update-tmp-* "$APP_DIR"/.depart-addon-tmp-*; do
  if [ -e "$tmp_upd" ] || [ -L "$tmp_upd" ]; then rm -rf -- "$tmp_upd"; fi
done

if [ "$REMOVE_CONFIG" = "yes" ]; then
  rm -f -- "$APP_DIR/config.local.json" "$APP_DIR/config.json" "$APP_DIR/config.yaml"
fi

if [ "$REMOVE_MODELS" = "yes" ]; then
  rm -rf -- "$APP_DIR/models" "$APP_DIR/tts" "$APP_DIR/.depart-tts.noindex"
elif [ -d "$APP_DIR/models" ] && [ ! -L "$APP_DIR/models" ]; then
  # Always clean Depart-generated runtime state, secrets, temp files, and engine binaries from models/.
  for rt in kcpp-admin kcpp-tmp .kcpp-password .kcpp-admin-password koboldcpp koboldcpp-mac-arm64 koboldcpp-mac-x64 koboldcpp-linux-x64 koboldcpp-linux-x64-nocuda koboldcpp-linux-x64-cuda1210 koboldcpp-linux-arm64; do
    rm -rf -- "$APP_DIR/models/$rt"
  done
  for kcpps in "$APP_DIR/models"/depart-*.kcpps; do
    if [ -e "$kcpps" ] || [ -L "$kcpps" ]; then rm -f -- "$kcpps"; fi
  done
  rmdir -- "$APP_DIR/models" 2>/dev/null || true
fi

if [ "$REMOVE_DATA" = "yes" ]; then
  rm -rf -- "$APP_DIR/data" "$APP_DIR/data.noindex" "$APP_DIR/backups"
fi

# Remove the root folder if it is now empty (and not a .git repo)
if [ ! -d "$APP_DIR/.git" ]; then
  rmdir -- "$APP_DIR" 2>/dev/null || true
fi

echo ""
echo "Depart has been uninstalled."
if [ "$REMOVE_MODELS" = "no" ] && [ -d "$APP_DIR/models" ]; then
  echo "  Kept models : $APP_DIR/models"
  echo "  Tip: On reinstall, point Step 1 (Advanced -> Models folder) at that path — or reinstall into the same Depart folder."
fi
if [ "$REMOVE_DATA" = "no" ]; then
  if [ -d "$APP_DIR/data.noindex" ]; then
    echo "  Kept stories: $APP_DIR/data.noindex"
  elif [ -d "$APP_DIR/data" ]; then
    echo "  Kept stories: $APP_DIR/data"
  fi
fi
