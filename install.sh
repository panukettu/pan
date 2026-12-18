#!/usr/bin/env bash
set -euo pipefail

if [[ "$(uname -s)" != "Darwin" || "$(uname -m)" != "arm64" ]]; then
  echo "pan currently provides Apple Silicon (darwin-arm64) builds only." >&2
  exit 1
fi

DESKTOP=false
case "$*" in
  "") ;;
  --desktop|--desktop-only) DESKTOP=true ;;
  *) echo "usage: install.sh [--desktop]" >&2; exit 1 ;;
esac

REPO="${PAN_REPO:-panukettu/pan}"
VERSION="${PAN_VERSION:-latest}"
DEST="${PAN_INSTALL_DIR:-${PAN_HOME:-$HOME/.pan}/bin}"
ASSET="pan-darwin-arm64"
ZIP="pan-desktop-darwin-arm64.zip"
APP="$HOME/Applications/pan.app"

if [[ "${1:-}" == --desktop-only && "$VERSION" == latest ]]; then
  echo "Use pan --desktop or set PAN_VERSION to a release tag." >&2
  exit 1
fi

if [[ "$VERSION" == "latest" ]]; then
  BASE="https://github.com/${REPO}/releases/latest/download"
else
  BASE="https://github.com/${REPO}/releases/download/${VERSION}"
fi

download() {
  local asset="$1" url="$2"
  curl -fsSL "$url" -o "$TMP/$asset"
  if curl -fsSL "${url}.sha256" -o "$TMP/$asset.sha256" 2>/dev/null; then
    if [[ "$(cd "$TMP" && shasum -a 256 "$asset")" != "$(cat "$TMP/$asset.sha256")" ]]; then
      echo "Checksum mismatch for $asset." >&2
      exit 1
    fi
  elif "$DESKTOP"; then
    echo "Missing checksum for $asset." >&2
    exit 1
  fi
}

bundle_id() {
  plutil -extract CFBundleIdentifier raw -o - "$1/Contents/Info.plist"
}

check_destination() {
  if [[ -L "$APP" || ( -e "$APP" && "$(bundle_id "$APP")" != dev.pk.pan ) ]]; then
    echo "Refusing to replace unrelated $APP." >&2
    exit 1
  fi
}

valid_desktop() {
  local app="$1" version="$2"
  [[ -x "$app/Contents/MacOS/launcher" ]] &&
    [[ "$(bundle_id "$app")" == dev.pk.pan ]] &&
    [[ "$(plutil -extract CFBundleVersion raw -o - "$app/Contents/Info.plist")" == "$version" ]] &&
    [[ "$(plutil -extract channel raw -o - "$app/Contents/Resources/version.json")" == stable ]] &&
    codesign --verify --deep --strict "$app"
}

install_desktop() {
  echo "Downloading pan desktop ($1)..."
  download "$ZIP" "${PAN_DESKTOP_URL:-$BASE/$ZIP}"
  ditto -x -k "$TMP/$ZIP" "$TMP"
  if ! valid_desktop "$TMP/pan.app" "$1"; then
    echo "Expected a valid pan desktop $1 bundle." >&2
    exit 1
  fi
  if [[ -e "$APP" ]]; then
    mv "$APP" "$TMP/previous.app"
  fi
  mv "$TMP/pan.app" "$APP"
}

if "$DESKTOP"; then
  check_destination
  if [[ "$1" == --desktop-only ]] && valid_desktop "$APP" "${VERSION#v}" 2>/dev/null; then
    exit 0
  fi
  mkdir -p "$HOME/Applications"
  TMP="$(mktemp -d "$HOME/Applications/.pan.XXXXXXXX")"
else
  TMP="$(mktemp -d)"
fi

cleanup() {
  if [[ -d "$TMP/previous.app" && ! -e "$APP" ]]; then
    mv "$TMP/previous.app" "$APP" || return
  fi
  rm -rf "$TMP"
}
trap cleanup EXIT

if [[ "${1:-}" == --desktop-only ]]; then
  install_desktop "${VERSION#v}"
  exit 0
fi

echo "Downloading pan ($VERSION)..."
download "$ASSET" "${PAN_BIN_URL:-$BASE/$ASSET}"
chmod +x "$TMP/$ASSET"
xattr -d com.apple.quarantine "$TMP/$ASSET" 2>/dev/null || true
CLI_VERSION="$(PAN_HOME="$TMP/home" "$TMP/$ASSET" version | sed -n '1p')"
mkdir -p "$DEST"
if [[ -d "$DEST/pan" ]]; then
  echo "Cannot replace directory $DEST/pan." >&2
  exit 1
fi
if "$DESKTOP"; then
  install_desktop "${CLI_VERSION#pan }"
fi

# Commit the CLI last. On failure, return the staged app so cleanup restores the previous one.
if ! mv -f "$TMP/$ASSET" "$DEST/pan"; then
  if "$DESKTOP"; then
    mv "$APP" "$TMP/pan.app"
  fi
  exit 1
fi
echo "Installed $CLI_VERSION to $DEST/pan"
if "$DESKTOP"; then
  echo "Installed $APP. Launch with 'pan --desktop'."
fi
echo "A running host keeps the old version until 'pan kill'."

case ":$PATH:" in
  *":$DEST:"*) ;;
  *)
    echo
    echo "Add pan to your PATH (e.g. in ~/.zshrc):"
    echo "  export PATH=\"$DEST:\$PATH\""
    ;;
esac
