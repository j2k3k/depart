#!/usr/bin/env sh
# Depart — Single-script installer for macOS and Linux (strict POSIX sh).
# Works both standalone (downloads Depart + Node.js 22 LTS if needed + AI setup)
# and inside an existing Depart folder.
#
# Usage: sh install.sh [--dir PATH] [--browser | --terminal] [--start | --no-start] [--yes] [--reconfigure] [--no-download]
set -eu

DEPART_REPO_URL="${DEPART_REPO_URL:-https://github.com/j2k3k/depart}"
DEPART_REF="${DEPART_REF:-main}"
DIR_EXPLICIT=0
if [ -n "${DEPART_INSTALL_DIR:-}" ]; then
  INSTALL_DIR="$DEPART_INSTALL_DIR"
  DIR_EXPLICIT=1
elif [ "$(uname -s 2>/dev/null || echo POSIX)" = "Darwin" ] || [ -d "$HOME/Documents" ]; then
  INSTALL_DIR="$HOME/Documents/Depart"
else
  INSTALL_DIR="$HOME/Depart"
fi
NODE_DIST_BASE="https://nodejs.org/dist/latest-v22.x"

SETUP_MODE=""
START_MODE="auto"
NON_INTERACTIVE=0
RECONFIGURE=0
NO_DOWNLOAD=0
NO_SHORTCUT=0

print_usage() {
  echo "Depart Installer (macOS / Linux)"
  echo "Usage: sh install.sh [options]"
  echo ""
  echo "Options:"
  echo "  --dir PATH     Install location when run standalone (default: \$HOME/Documents/Depart)"
  echo "  --ref REF      Branch or tag to download when run standalone (default: main)"
  echo "  --browser      Finish setup in the guided browser installer (http://127.0.0.1:8000/help#setup)"
  echo "  --terminal     Finish setup quickly in the terminal (CLI prompts & downloads)"
  echo "  --start        Launch Depart and open http://127.0.0.1:8000 after setup"
  echo "  --no-start     Install and configure without launching Depart (terminal mode)"
  echo "  --yes, -y      Non-interactive mode (accept defaults; ideal for scripts/CI)"
  echo "  --reconfigure  Re-run setup prompts even if config.local.json already exists"
  echo "  --no-download  Skip downloading KoboldCpp / starter story model during setup"
  echo "  --no-shortcut  Do not create a Depart shortcut on the Desktop"
  echo "  -h, --help     Show this help message"
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --dir)
      if [ "$#" -lt 2 ]; then echo "Error: --dir requires a path." >&2; exit 2; fi
      INSTALL_DIR="$2"
      DIR_EXPLICIT=1
      shift 2
      ;;
    --dir=*)
      INSTALL_DIR="${1#--dir=}"
      DIR_EXPLICIT=1
      shift
      ;;
    --ref)
      if [ "$#" -lt 2 ]; then echo "Error: --ref requires a branch or tag." >&2; exit 2; fi
      DEPART_REF="$2"
      shift 2
      ;;
    --ref=*)
      DEPART_REF="${1#--ref=}"
      shift
      ;;
    --browser)
      if [ "$SETUP_MODE" = "terminal" ]; then echo "Error: Cannot combine --browser and --terminal." >&2; exit 2; fi
      SETUP_MODE="browser"
      shift
      ;;
    --terminal)
      if [ "$SETUP_MODE" = "browser" ]; then echo "Error: Cannot combine --browser and --terminal." >&2; exit 2; fi
      SETUP_MODE="terminal"
      shift
      ;;
    --start)
      START_MODE="yes"
      shift
      ;;
    --no-start)
      START_MODE="no"
      shift
      ;;
    -y|--yes)
      NON_INTERACTIVE=1
      shift
      ;;
    --reconfigure)
      RECONFIGURE=1
      shift
      ;;
    --no-download)
      NO_DOWNLOAD=1
      shift
      ;;
    --no-shortcut)
      NO_SHORTCUT=1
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

if [ "$SETUP_MODE" = "browser" ] && [ "$START_MODE" = "no" ]; then
  echo "Error: Cannot combine --browser and --no-start (guided browser setup launches Depart locally)." >&2
  exit 2
fi

case "$DEPART_REPO_URL" in
  https://*[[:space:]]*|https://*@*)
    echo "Error: DEPART_REPO_URL must be an https:// URL without credentials or whitespace." >&2
    exit 2
    ;;
  https://?*) ;;
  *)
    echo "Error: DEPART_REPO_URL must be an https:// URL." >&2
    exit 2
    ;;
esac

case "$DEPART_REF" in
  ""|-*|/*|*..*|*[!A-Za-z0-9._/-]*)
    echo "Error: Invalid --ref '$DEPART_REF'." >&2
    exit 2
    ;;
esac

echo "============================================================"
echo "  Depart — Local Installer (macOS / Linux)"
echo "============================================================"

TMP_WORK=""
cleanup() {
  if [ -n "$TMP_WORK" ] && [ -d "$TMP_WORK" ]; then
    rm -rf "$TMP_WORK"
  fi
}
trap cleanup EXIT INT TERM

ensure_tmp() {
  if [ -z "$TMP_WORK" ]; then
    TMP_WORK="$(mktemp -d 2>/dev/null || mktemp -d -t depart-install)"
  fi
}

download_file() {
  url="$1"
  dest="$2"
  if command -v curl >/dev/null 2>&1; then
    curl -fsSL --proto '=https' --tlsv1.2 "$url" -o "$dest"
  elif command -v wget >/dev/null 2>&1; then
    wget -q --https-only -O "$dest" "$url"
  else
    echo "Error: curl or wget is required to download files." >&2
    exit 1
  fi
}

sha256_file() {
  target="$1"
  if command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$target" | awk '{print $1}'
  elif command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$target" | awk '{print $1}'
  elif command -v openssl >/dev/null 2>&1; then
    openssl dgst -sha256 "$target" | awk '{print $NF}'
  else
    echo ""
  fi
}

node_is_ok() {
  cand="$1"
  [ -n "$cand" ] && [ -x "$cand" ] || return 1
  ver="$("$cand" -p "Number(process.versions.node.split('.')[0])" 2>/dev/null || echo 0)"
  case "$ver" in
    ''|*[!0-9]*) return 1 ;;
  esac
  [ "$ver" -ge 20 ]
}

# Detect whether we are already inside a Depart folder or running standalone.
SCRIPT_DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
STANDALONE=0
if [ -f "$SCRIPT_DIR/../package.json" ] && [ -f "$SCRIPT_DIR/../bin/depart.mjs" ]; then
  APP_DIR="$(CDPATH= cd -- "$SCRIPT_DIR/.." && pwd)"
elif [ -f "./package.json" ] && [ -f "./bin/depart.mjs" ]; then
  APP_DIR="$(pwd)"
else
  APP_DIR="$INSTALL_DIR"
  STANDALONE=1
fi

if [ "$STANDALONE" -eq 1 ]; then
  if [ "$NON_INTERACTIVE" -eq 0 ] && [ "$DIR_EXPLICIT" -eq 0 ] && [ -t 0 ] && [ -t 1 ]; then
    printf 'Install folder [default: %s]: ' "$APP_DIR"
    IFS= read -r CHOSEN_DIR || CHOSEN_DIR=""
    CHOSEN_DIR="$(printf '%s' "$CHOSEN_DIR" | sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//' -e 's/^"//' -e 's/"$//' -e "s/^'//" -e "s/'\$//")"
    if [ -n "$CHOSEN_DIR" ]; then
      case "$CHOSEN_DIR" in
        "~") CHOSEN_DIR="$HOME" ;;
        "~/"*) CHOSEN_DIR="$HOME/${CHOSEN_DIR#\~/}" ;;
      esac
      APP_DIR="$CHOSEN_DIR"
    fi
  fi
  HOME_REAL="$(CDPATH= cd -- "$HOME" 2>/dev/null && pwd -P || printf '%s' "$HOME")"
  if [ "$APP_DIR" = "/" ] || [ "$APP_DIR" = "$HOME" ] || [ "$APP_DIR" = "$HOME_REAL" ]; then
    echo "Error: Refusing to install directly into '$APP_DIR'. Choose a dedicated subfolder (e.g. '$HOME/Documents/Depart')." >&2
    exit 1
  fi
  if [ -L "$APP_DIR" ] || { [ -e "$APP_DIR" ] && [ ! -d "$APP_DIR" ]; }; then
    echo "Error: Refusing to install into '$APP_DIR' because it is a file or symlink." >&2
    exit 1
  fi
  echo "1/5 Downloading Depart into $APP_DIR..."
  ensure_tmp
  ARCHIVE_PATH="$TMP_WORK/depart.tar.gz"
  ARCHIVE_URL="${DEPART_REPO_URL%/}/archive/${DEPART_REF}.tar.gz"
  download_file "$ARCHIVE_URL" "$ARCHIVE_PATH"

  # Validate archive paths before extraction (reject absolute paths and .. traversal)
  if tar -tzf "$ARCHIVE_PATH" | grep -Eq '(^/|^\.\./|/\.\./|/\.\.$)'; then
    echo "Error: Downloaded archive contains unsafe paths." >&2
    exit 1
  fi

  EXTRACT_ROOT="$TMP_WORK/extract"
  mkdir -p -- "$EXTRACT_ROOT"
  tar -xzf "$ARCHIVE_PATH" -C "$EXTRACT_ROOT"

  SRC_DIR=""
  for candidate in "$EXTRACT_ROOT"/*; do
    if [ -f "$candidate/package.json" ] && [ -f "$candidate/bin/depart.mjs" ]; then
      SRC_DIR="$candidate"
      break
    fi
  done
  if [ -z "$SRC_DIR" ]; then
    echo "Error: Downloaded archive did not contain a valid Depart project." >&2
    exit 1
  fi

  if [ ! -d "$APP_DIR" ]; then
    mkdir -p -- "$(dirname -- "$APP_DIR")"
    mv -- "$SRC_DIR" "$APP_DIR"
  else
    APP_REAL="$(CDPATH= cd -- "$APP_DIR" && pwd -P)"
    if [ "$APP_REAL" = "/" ] || [ "$APP_REAL" = "$HOME" ] || [ "$APP_REAL" = "$HOME_REAL" ]; then
      echo "Error: Refusing to install directly into '$APP_REAL'." >&2
      exit 1
    fi
    IS_DEPART_DIR=0
    if [ ! -L "$APP_DIR/package.json" ] && [ -f "$APP_DIR/package.json" ] && [ ! -L "$APP_DIR/bin/depart.mjs" ] && [ -f "$APP_DIR/bin/depart.mjs" ]; then
      if grep -Eq '(^|[[:space:]{,])"name"[[:space:]]*:[[:space:]]*"depart"([[:space:]},]|$)' -- "$APP_DIR/package.json"; then
        IS_DEPART_DIR=1
      fi
    fi
    IS_EMPTY_DIR=1
    IS_KEPT_DEPART_DIR=1
    for entry in "$APP_DIR"/* "$APP_DIR"/.[!.]* "$APP_DIR"/..?*; do
      [ -e "$entry" ] || [ -L "$entry" ] || continue
      IS_EMPTY_DIR=0
      base="$(basename -- "$entry")"
      base_lc="$(printf '%s' "$base" | tr '[:upper:]' '[:lower:]')"
      case "$base_lc" in
        models|data|data.noindex|backups|tts|.depart-tts.noindex|config.local.json|config.json|config.yaml|install.sh|install.ps1|install_depart.bat|uninstall.sh|uninstall.ps1|uninstall_depart.bat|uninstall_depart.command|uninstall_depart.sh|.git|.localized|.ds_store|thumbs.db|desktop.ini|._*) ;;
        *) IS_KEPT_DEPART_DIR=0; break ;;
      esac
    done
    if [ "$IS_DEPART_DIR" -eq 0 ] && [ "$IS_EMPTY_DIR" -eq 0 ] && [ "$IS_KEPT_DEPART_DIR" -eq 0 ]; then
      echo "Error: Refusing to overwrite non-empty directory '$APP_DIR' that does not look like an existing Depart install." >&2
      echo "       Choose an empty folder or a new subfolder (e.g. '$APP_DIR/Depart')." >&2
      exit 1
    fi
    if [ "$IS_DEPART_DIR" -eq 1 ]; then
      echo "    Updating existing install (preserving your stories, models, and config)..."
    elif [ "$IS_KEPT_DEPART_DIR" -eq 1 ] && [ "$IS_EMPTY_DIR" -eq 0 ]; then
      echo "    Installing into folder (preserving any existing models, stories, and config)..."
    fi
    for dir_name in bin docs examples scripts server shared tests web; do
      if [ -d "$SRC_DIR/$dir_name" ]; then
        rm -rf -- "$APP_DIR/$dir_name"
        cp -R -- "$SRC_DIR/$dir_name" "$APP_DIR/$dir_name"
      fi
    done
    for file_name in package.json package-lock.json config.example.json README.md SECURITY.md LICENSE THIRD_PARTY_LICENSES.md .gitignore; do
      if [ -f "$SRC_DIR/$file_name" ]; then
        rm -f -- "$APP_DIR/$file_name"
        cp -- "$SRC_DIR/$file_name" "$APP_DIR/$file_name"
      fi
    done
  fi
else
  echo "1/5 Using Depart folder: $APP_DIR"
fi
chmod +x "$APP_DIR/bin/depart.mjs" "$APP_DIR/scripts/install.sh" "$APP_DIR/scripts/uninstall.sh" "$APP_DIR/scripts/Start_Depart.command" "$APP_DIR/scripts/Start_Depart.sh" "$APP_DIR/scripts/Backup_Depart.command" "$APP_DIR/scripts/Backup_Depart.sh" 2>/dev/null || true

cd -- "$APP_DIR"
APP_DIR="$(pwd -P)"

# Locate Node.js 20+ or download portable SHA-256-verified Node.js 22 LTS into .runtime/node
NODE=""
for cand in "${DEPART_NODE:-}" "$APP_DIR/.runtime/node/bin/node" "$(command -v node 2>/dev/null || true)" "/opt/homebrew/bin/node" "/usr/local/bin/node"; do
  if node_is_ok "$cand"; then
    NODE="$cand"
    break
  fi
done

if [ -z "$NODE" ]; then
  echo "2/5 Installing local Node.js 22 LTS runtime (verified via SHA-256)..."
  OS_RAW="$(uname -s 2>/dev/null || echo unknown)"
  ARCH_RAW="$(uname -m 2>/dev/null || echo unknown)"
  case "$OS_RAW" in
    Darwin) NODE_OS="darwin" ;;
    Linux) NODE_OS="linux" ;;
    *)
      echo "Error: Unsupported OS ($OS_RAW) for automatic Node.js install. Please install Node.js 20+ from https://nodejs.org" >&2
      exit 1
      ;;
  esac
  case "$ARCH_RAW" in
    arm64|aarch64) NODE_ARCH="arm64" ;;
    x86_64|amd64) NODE_ARCH="x64" ;;
    *)
      echo "Error: Unsupported CPU architecture ($ARCH_RAW) for automatic Node.js install. Please install Node.js 20+ from https://nodejs.org" >&2
      exit 1
      ;;
  esac

  ensure_tmp
  SHASUMS_PATH="$TMP_WORK/SHASUMS256.txt"
  download_file "$NODE_DIST_BASE/SHASUMS256.txt" "$SHASUMS_PATH"
  MATCH_LINE="$(grep "node-v22\..*-${NODE_OS}-${NODE_ARCH}\.tar\.gz\$" "$SHASUMS_PATH" | head -n 1 || true)"
  if [ -z "$MATCH_LINE" ]; then
    echo "Error: Could not find Node.js 22 LTS binary for ${NODE_OS}-${NODE_ARCH}." >&2
    exit 1
  fi
  EXPECTED_SHA="$(printf '%s\n' "$MATCH_LINE" | awk '{print $1}')"
  NODE_TGZ="$(printf '%s\n' "$MATCH_LINE" | awk '{print $2}')"

  NODE_ARCHIVE="$TMP_WORK/$NODE_TGZ"
  download_file "$NODE_DIST_BASE/$NODE_TGZ" "$NODE_ARCHIVE"

  ACTUAL_SHA="$(sha256_file "$NODE_ARCHIVE")"
  if [ -z "$ACTUAL_SHA" ]; then
    echo "Error: No SHA-256 tool found to verify Node.js download." >&2
    exit 1
  fi
  if [ "$ACTUAL_SHA" != "$EXPECTED_SHA" ]; then
    echo "Error: Node.js SHA-256 verification failed! Expected $EXPECTED_SHA, got $ACTUAL_SHA." >&2
    exit 1
  fi

  NODE_STAGE="$TMP_WORK/node-stage"
  mkdir -p "$NODE_STAGE" "$APP_DIR/.runtime"
  tar -xzf "$NODE_ARCHIVE" -C "$NODE_STAGE"
  NODE_EXTRACTED=""
  for d in "$NODE_STAGE"/node-v*; do
    if [ -x "$d/bin/node" ]; then
      NODE_EXTRACTED="$d"
      break
    fi
  done
  if [ -z "$NODE_EXTRACTED" ]; then
    echo "Error: Extracted Node.js archive did not contain bin/node." >&2
    exit 1
  fi
  rm -rf "$APP_DIR/.runtime/node"
  mv "$NODE_EXTRACTED" "$APP_DIR/.runtime/node"
  NODE="$APP_DIR/.runtime/node/bin/node"
  PATH="$APP_DIR/.runtime/node/bin:$PATH"
  export PATH
  echo "    Installed local Node.js $("$NODE" -v) in $APP_DIR/.runtime/node"
else
  echo "2/5 Using Node.js $("$NODE" -v) ($NODE)"
  NODE_DIR="$(dirname -- "$NODE")"
  PATH="$NODE_DIR:$PATH"
  export PATH
fi

NPM="$(dirname -- "$NODE")/npm"
if [ ! -x "$NPM" ]; then
  NPM="$(command -v npm 2>/dev/null || true)"
fi
if [ -z "$NPM" ] || [ ! -x "$NPM" ]; then
  echo "Error: npm was not found alongside Node.js." >&2
  exit 1
fi

echo "3/5 Installing Depart dependencies..."
if [ -f "package-lock.json" ]; then
  "$NPM" ci --no-fund
else
  "$NPM" install --no-fund
fi
mkdir -p models

place_root_uninstaller() {
  OS_CUR="$(uname -s 2>/dev/null || echo POSIX)"
  if [ "$OS_CUR" = "Darwin" ]; then
    UNINST_PATH="$APP_DIR/Uninstall_Depart.command"
  else
    UNINST_PATH="$APP_DIR/Uninstall_Depart.sh"
  fi
  if [ -L "$UNINST_PATH" ]; then
    rm -f "$UNINST_PATH"
  fi
  cat > "$UNINST_PATH" << 'EOF'
#!/usr/bin/env sh
# Depart — Uninstaller launcher placed in your Depart folder upon install.
set -eu
APP_DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd -P)"
if [ ! -f "$APP_DIR/scripts/uninstall.sh" ]; then
  echo "Error: Could not find $APP_DIR/scripts/uninstall.sh" >&2
  exit 1
fi
TMP_BASE="${TMPDIR:-/tmp}"
TMP_UNINSTALL="$(mktemp "${TMP_BASE%/}/depart-uninstall.XXXXXX")"
trap 'rm -f "$TMP_UNINSTALL"' EXIT INT TERM
cp "$APP_DIR/scripts/uninstall.sh" "$TMP_UNINSTALL"
chmod 700 "$TMP_UNINSTALL"
cd "$HOME" 2>/dev/null || cd /tmp
sh "$TMP_UNINSTALL" --dir "$APP_DIR" "$@"
EOF
  chmod +x "$UNINST_PATH"
  echo "Placed uninstaller: $UNINST_PATH"
}
place_root_uninstaller

IS_TTY=0
if [ -t 0 ] && [ -t 1 ]; then IS_TTY=1; fi

if [ -z "$SETUP_MODE" ]; then
  if [ "$NON_INTERACTIVE" -eq 0 ] && [ "$IS_TTY" -eq 1 ] && [ "$START_MODE" != "no" ]; then
    echo ""
    echo "How would you like to finish setup?"
    echo "  [1] Guided browser installation (Recommended — visual step-by-step setup in your browser)"
    echo "  [2] Quick terminal installation (configure and download AI models right here)"
    printf 'Choose [1/2, default 1]: '
    IFS= read -r MODE_CHOICE || MODE_CHOICE=""
    case "$(printf '%s' "$MODE_CHOICE" | tr '[:upper:]' '[:lower:]' | sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//')" in
      2|t|terminal) SETUP_MODE="terminal" ;;
      *) SETUP_MODE="browser" ;;
    esac
  else
    SETUP_MODE="terminal"
  fi
fi

if [ "$SETUP_MODE" = "browser" ]; then
  echo "4/5 Preparing Depart for guided browser setup..."
  "$NODE" bin/depart.mjs setup --yes --no-download
else
  echo "4/5 Running Depart terminal setup..."
  set -- bin/depart.mjs setup
  if [ "$NON_INTERACTIVE" -eq 1 ] || [ "$IS_TTY" -eq 0 ]; then
    set -- "$@" --yes
  fi
  if [ "$RECONFIGURE" -eq 1 ]; then
    set -- "$@" --reconfigure
  fi
  if [ "$NO_DOWNLOAD" -eq 1 ]; then
    set -- "$@" --no-download
  fi
  "$NODE" "$@"
fi

create_desktop_shortcut() {
  OS_CUR="$(uname -s 2>/dev/null || echo POSIX)"
  if [ "$OS_CUR" = "Darwin" ]; then
    [ -d "$HOME/Desktop" ] || return 0
    BUNDLE="$HOME/Desktop/Depart.app"
    mkdir -p "$BUNDLE/Contents/MacOS" "$BUNDLE/Contents/Resources"
    printf '%s\n' "$APP_DIR" > "$BUNDLE/Contents/Resources/depart-app-dir.txt"
    cat > "$BUNDLE/Contents/Info.plist" << 'EOF'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleName</key>
  <string>Depart</string>
  <key>CFBundleDisplayName</key>
  <string>Depart</string>
  <key>CFBundleIdentifier</key>
  <string>com.cantosai.depart.launcher</string>
  <key>CFBundleVersion</key>
  <string>0.1.3</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>CFBundleExecutable</key>
  <string>Depart</string>
  <key>CFBundleIconFile</key>
  <string>Depart</string>
  <key>LSUIElement</key>
  <true/>
</dict>
</plist>
EOF
    cat > "$BUNDLE/Contents/MacOS/Depart" << 'EOF'
#!/bin/sh
RES_DIR="$(CDPATH= cd -- "$(dirname -- "$0")/../Resources" && pwd)"
TARGET_DIR="$(cat "$RES_DIR/depart-app-dir.txt" 2>/dev/null || true)"
if [ -n "$TARGET_DIR" ] && [ -x "$TARGET_DIR/scripts/Start_Depart.command" ]; then
  open -a Terminal "$TARGET_DIR/scripts/Start_Depart.command"
fi
EOF
    chmod +x "$BUNDLE/Contents/MacOS/Depart"
    if [ -f "$APP_DIR/web/icons/icon-512.png" ] && command -v sips >/dev/null 2>&1 && command -v iconutil >/dev/null 2>&1; then
      ensure_tmp
      ICONSET="$TMP_WORK/Depart.iconset"
      mkdir -p "$ICONSET"
      for sz in 16 32 64 128 256 512; do
        sips -z "$sz" "$sz" "$APP_DIR/web/icons/icon-512.png" --out "$ICONSET/icon_${sz}x${sz}.png" >/dev/null 2>&1 || true
      done
      cp "$ICONSET/icon_32x32.png" "$ICONSET/icon_16x16@2x.png" 2>/dev/null || true
      cp "$ICONSET/icon_64x64.png" "$ICONSET/icon_32x32@2x.png" 2>/dev/null || true
      cp "$ICONSET/icon_256x256.png" "$ICONSET/icon_128x128@2x.png" 2>/dev/null || true
      cp "$ICONSET/icon_512x512.png" "$ICONSET/icon_256x256@2x.png" 2>/dev/null || true
      iconutil -c icns "$ICONSET" -o "$BUNDLE/Contents/Resources/Depart.icns" >/dev/null 2>&1 || true
    fi
    touch "$BUNDLE" 2>/dev/null || true
    echo "Created Desktop shortcut: $BUNDLE"
  elif [ "$OS_CUR" = "Linux" ]; then
    CR_CHAR="$(printf '\r')"
    case "$APP_DIR" in
      *"
"*|*"$CR_CHAR"*) return 0 ;;
    esac
    # Freedesktop Desktop Entry two-pass escaping: Exec string unescaping + quote unescaping
    EXEC_ESC="$(printf '%s' "$APP_DIR/scripts/Start_Depart.sh" | sed -e 's/\\/\\\\\\\\/g' -e 's/"/\\\\"/g' -e 's/`/\\\\`/g' -e 's/\$/\\\\$/g' -e 's/%/%%/g')"
    PATH_ESC="$(printf '%s' "$APP_DIR" | sed -e 's/\\/\\\\/g')"
    ICON_ESC="$(printf '%s' "$APP_DIR/web/icons/icon-512.png" | sed -e 's/\\/\\\\/g')"
    write_entry() {
      dest="$1"
      mkdir -p -- "$(dirname -- "$dest")"
      [ -L "$dest" ] && rm -f -- "$dest"
      cat > "$dest" << EOF
[Desktop Entry]
Type=Application
Name=Depart
Comment=Start Depart Interactive Fiction Studio
Exec="$EXEC_ESC"
Path=$PATH_ESC
Icon=$ICON_ESC
Terminal=true
Categories=Game;Utility;
EOF
      chmod +x "$dest" 2>/dev/null || true
    }
    if [ -d "$HOME/Desktop" ]; then
      write_entry "$HOME/Desktop/Depart.desktop"
      if command -v gio >/dev/null 2>&1; then
        gio set "$HOME/Desktop/Depart.desktop" metadata::trusted true >/dev/null 2>&1 || true
      fi
      echo "Created Desktop shortcut: $HOME/Desktop/Depart.desktop"
    fi
    write_entry "$HOME/.local/share/applications/depart.desktop"
  fi
}

if [ "$SETUP_MODE" != "browser" ]; then
  echo "5/5 Running environment check..."
  "$NODE" bin/depart.mjs doctor || true
fi

if [ "$NO_SHORTCUT" -eq 0 ] && [ "$NON_INTERACTIVE" -eq 0 ] && [ "$IS_TTY" -eq 1 ]; then
  create_desktop_shortcut || true
fi

SHOULD_START=0
if [ "$SETUP_MODE" = "browser" ] || [ "$START_MODE" = "yes" ]; then
  SHOULD_START=1
elif [ "$START_MODE" = "auto" ] && [ "$NON_INTERACTIVE" -eq 0 ] && [ "$IS_TTY" -eq 1 ]; then
  SHOULD_START=1
fi

if [ "$SHOULD_START" -eq 1 ]; then
  echo ""
  if [ "$SETUP_MODE" = "browser" ]; then
    echo "5/5 Opening Guided Setup in your browser..."
    exec "$NODE" bin/depart.mjs start --restart --open --setup
  else
    echo "Launching Depart in your browser..."
    exec "$NODE" bin/depart.mjs start --restart --open
  fi
fi
