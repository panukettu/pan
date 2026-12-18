#!/usr/bin/env bash
set -euo pipefail

fail() { echo "$*" >&2; exit 1; }

[[ "$(uname -s)-$(uname -m)" == Darwin-arm64 ]] || fail "pan requires an Apple Silicon Mac."

REPO="${PAN_REPO:-panukettu/pan}"
VERSION="${PAN_VERSION:-latest}"
DEST="${PAN_INSTALL_DIR:-${PAN_HOME:-$HOME/.pan}/bin}"
APP="$HOME/Applications/pan.app"
BASE="https://github.com/$REPO/releases"
CLI=pan-darwin-arm64
TERM_BIN=pan-tui-darwin-arm64
ZIP=pan-desktop-darwin-arm64.zip
core=false
tui=false
desktop=false

bundle_id() {
  plutil -extract CFBundleIdentifier raw -o - "$1/Contents/Info.plist"
}

valid_desktop() {
  local app="$1" version protocol
  version="$(plutil -extract CFBundleVersion raw -o - "$app/Contents/Info.plist")" || return 1
  protocol="$(cat "$app/Contents/Resources/pan-protocol")" || return 1
  [[ "$protocol" =~ ^[0-9]+$ && "$protocol" == "${PAN_LOCAL_PROTOCOL:-$protocol}" ]] &&
    [[ -x "$app/Contents/MacOS/launcher" && "$(bundle_id "$app")" == dev.pk.pan ]] &&
    [[ -n "$version" && "$version" == "${2:-$version}" ]] &&
    [[ "$(plutil -extract version raw -o - "$app/Contents/Resources/version.json")" == "$version" ]] &&
    [[ "$(plutil -extract channel raw -o - "$app/Contents/Resources/version.json")" == stable ]] &&
    codesign --verify --deep --strict "$app"
}

case "$*" in
  "") core=true; tui=true ;;
  --desktop) core=true; tui=true; desktop=true ;;
  --core-only) core=true ;;
  --tui-only) tui=true ;;
  --desktop-only) desktop=true ;;
  --ensure-tui)
    [[ ! -x "$DEST/pan-tui" ]] || exit 0
    tui=true ;;
  --ensure-desktop)
    if [[ ! -L "$APP" ]] && valid_desktop "$APP" 2>/dev/null; then exit 0; fi
    desktop=true ;;
  --update)
    core=true
    if [[ -e "$DEST/pan-tui" ]]; then tui=true; fi
    if [[ -d "$APP" && ! -L "$APP" ]] && [[ "$(bundle_id "$APP" 2>/dev/null)" == dev.pk.pan ]]; then
      desktop=true
    fi ;;
  *) fail "usage: install.sh [--core-only|--desktop|--tui-only|--desktop-only]" ;;
esac

if "$desktop"; then
  if [[ -L "$APP" || ( -e "$APP" && "$(bundle_id "$APP")" != dev.pk.pan ) ]]; then
    fail "Refusing to replace unrelated $APP."
  fi
fi

TMP="$(mktemp -d)"
BIN_STAGE=""
APP_STAGE=""
committed=false
restore_tui=false
restore_app=false

undo_tui() {
  if [[ -f "$BIN_STAGE/previous" ]]; then
    mv -f "$BIN_STAGE/previous" "$DEST/pan-tui"
  else
    rm -f "$DEST/pan-tui"
  fi
}

undo_desktop() {
  if [[ -e "$APP" && ! -e "$APP_STAGE/pan.app" ]]; then
    mv "$APP" "$APP_STAGE/pan.app" || return 1
  fi
  if [[ -d "$APP_STAGE/previous.app" ]]; then
    mv "$APP_STAGE/previous.app" "$APP"
  fi
}

cleanup() {
  # Once the last rename succeeds the entire set is installed, even on a signal.
  if "$core" && [[ -n "$BIN_STAGE" && ! -e "$BIN_STAGE/$CLI" ]]; then committed=true; fi
  if ! "$committed"; then
    if "$restore_tui" && ! undo_tui; then
      echo "Could not restore pan-tui. Retained backup in $BIN_STAGE." >&2
      BIN_STAGE=""
    fi
    if "$restore_app" && ! undo_desktop; then
      echo "Could not restore pan.app. Retained backup in $APP_STAGE." >&2
      APP_STAGE=""
    fi
  fi
  rm -rf "$TMP"
  if [[ -n "$BIN_STAGE" ]]; then rm -rf "$BIN_STAGE"; fi
  if [[ -n "$APP_STAGE" ]]; then rm -rf "$APP_STAGE"; fi
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
trap 'exit 129' HUP

manifest="$BASE/latest/download/versions.json"
if [[ "$VERSION" != latest ]]; then
  manifest="$BASE/download/$VERSION/versions.json"
fi
curl -fsSL "${PAN_MANIFEST_URL:-$manifest}" -o "$TMP/versions.json" ||
  fail "Cannot read the $VERSION component manifest. Choose a published release from after the split."

release_tag() {
  local component="$1" tag
  tag="$(plutil -extract "$component" raw -o - "$TMP/versions.json")"
  local value="$tag"
  if [[ "$component" != core ]]; then value="${tag#"$component"-}"; fi
  [[ "$value" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]] || fail "Invalid $component release tag."
  echo "$tag"
}

if [[ "${1:-}" == --update ]]; then
  core_tag="$(release_tag core)"
  if [[ "v${PAN_CURRENT_CORE:-}" == "$core_tag" ]]; then core=false; fi
  if "$tui"; then
    tui_tag="$(release_tag tui)"
    if [[ -x "$DEST/pan-tui" && ! -L "$DEST/pan-tui" ]] &&
      [[ "$("$DEST/pan-tui" --version)" == "pan-tui ${tui_tag##*v}" ]]; then tui=false; fi
  fi
  if "$desktop"; then
    desktop_tag="$(release_tag desktop)"
    if valid_desktop "$APP" "${desktop_tag##*v}" 2>/dev/null; then desktop=false; fi
  fi
  if ! "$core" && ! "$tui" && ! "$desktop"; then echo "pan is up to date."; exit 0; fi
fi

download() {
  local component="$1" asset="$2" stage="$3" override="$4" tag url
  tag="$(release_tag "$component")"
  expected="${tag##*v}"
  url="${override:-$BASE/download/$tag/$asset}"
  echo "Downloading pan $component ($tag)..."
  curl -fsSL "$url" -o "$stage/$asset"
  curl -fsSL "$url.sha256" -o "$TMP/$asset.sha256" || fail "Missing checksum for $asset."
  [[ "$(cd "$stage" && shasum -a 256 "$asset")" == "$(cat "$TMP/$asset.sha256")" ]] ||
    fail "Checksum mismatch for $asset."
}

stage_binary() {
  local binary="$1" asset="$2" flag="$3" version
  [[ ! -d "$DEST/$binary" && ! -L "$DEST/$binary" ]] || fail "Cannot replace $DEST/$binary."
  chmod +x "$BIN_STAGE/$asset"
  xattr -d com.apple.quarantine "$BIN_STAGE/$asset" 2>/dev/null || true
  version="$(PAN_HOME="$TMP/home" "$BIN_STAGE/$asset" "$flag" | sed -n '1p')"
  [[ "$version" == "$binary $expected" ]] || fail "Expected $binary $expected."
}

if "$core" || "$tui"; then
  mkdir -p "$DEST"
  BIN_STAGE="$(mktemp -d "$DEST/.pan.XXXXXXXX")"
fi
if "$core"; then
  download core "$CLI" "$BIN_STAGE" "${PAN_BIN_URL:-}"
  stage_binary pan "$CLI" version
fi
if "$tui"; then
  download tui "$TERM_BIN" "$BIN_STAGE" "${PAN_TUI_URL:-}"
  stage_binary pan-tui "$TERM_BIN" --version
fi
if "$desktop"; then
  mkdir -p "$HOME/Applications"
  APP_STAGE="$(mktemp -d "$HOME/Applications/.pan.XXXXXXXX")"
  download desktop "$ZIP" "$TMP" "${PAN_DESKTOP_URL:-}"
  ditto -x -k "$TMP/$ZIP" "$APP_STAGE"
  valid_desktop "$APP_STAGE/pan.app" "$expected" || fail "Expected a valid pan desktop $expected bundle."
  restore_app=true
  if [[ -e "$APP" ]]; then mv "$APP" "$APP_STAGE/previous.app"; fi
  mv "$APP_STAGE/pan.app" "$APP"
fi
if "$tui"; then
  if [[ -f "$DEST/pan-tui" ]]; then ln "$DEST/pan-tui" "$BIN_STAGE/previous"; fi
  restore_tui=true
  mv -f "$BIN_STAGE/$TERM_BIN" "$DEST/pan-tui"
fi
if "$core"; then mv -f "$BIN_STAGE/$CLI" "$DEST/pan"; fi
committed=true

if "$desktop"; then echo "Installed $APP."; fi
if "$tui"; then echo "Installed $DEST/pan-tui."; fi
if "$core"; then
  echo "Installed $DEST/pan. A running host keeps its version until restarted."
  case ":$PATH:" in
    *":$DEST:"*) ;;
    *) echo "Add to your shell profile: export PATH=\"$DEST:\$PATH\"" ;;
  esac
fi
