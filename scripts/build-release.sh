#!/usr/bin/env bash
set -euo pipefail

if [[ "$(uname -s)-$(uname -m)" != Darwin-arm64 ]]; then
  echo "Release builds require an Apple Silicon Mac." >&2
  exit 1
fi

mkdir -p dist

checksum() {
  (cd dist && shasum -a 256 "$1" > "$1.sha256")
}

compile() {
  bun build --compile --no-compile-autoload-dotenv --no-compile-autoload-bunfig \
    --minify --target=bun-darwin-arm64 "src/cli/$1.ts" --outfile "dist/$2"
  checksum "$2"
}

desktop() {
  local app=desktop/build/stable-macos-arm64/pan.app zip=pan-desktop-darwin-arm64.zip version
  local metadata="$app/Contents/Resources/version.json" hash
  local manifest=desktop/artifacts/stable-macos-arm64-update.json
  local archive=desktop/artifacts/stable-macos-arm64-pan.app.tar.zst
  rm -f "$manifest" "$archive"
  # Electrobun finalizes version.json after postWrap, then signs before archiving.
  ELECTROBUN_DEVELOPER_ID=- bun run --cwd desktop build:stable
  version="$(bun -p 'require("./src/shared/version.ts").DESKTOP_VERSION')"
  for file in "$manifest" "$archive"; do
    [[ -s "$file" ]] || { echo "Missing Electrobun artifact: $file" >&2; exit 1; }
  done
  [[ "$(plutil -extract version raw -o - "$manifest")" == "$version" ]] ||
    { echo "Expected desktop version $version in $manifest" >&2; exit 1; }
  hash="$(plutil -extract hash raw -o - "$manifest")"
  [[ -n "$hash" && "$(plutil -extract hash raw -o - "$metadata")" == "$hash" ]] ||
    { echo "Invalid desktop update hash in $manifest" >&2; exit 1; }
  [[ "$(plutil -extract CFBundleVersion raw -o - "$app/Contents/Info.plist")" == "$version" ]]
  [[ "$(plutil -extract version raw -o - "$metadata")" == "$version" ]]
  [[ "$(plutil -extract channel raw -o - "$metadata")" == stable ]]
  [[ "$(plutil -extract updateAuthority raw -o - "$metadata")" == direct ]]
  [[ "$(cat "$app/Contents/Resources/pan-protocol")" == "$(bun -p 'require("./src/shared/version.ts").HOST_PROTOCOL')" ]]
  [[ "$(lipo -archs "$app/Contents/MacOS/launcher")" == arm64 ]]
  codesign --verify --strict "$app/Contents/Resources/libpan-mouse.dylib"
  codesign --verify --deep --strict "$app"
  ditto -c -k --keepParent --norsrc "$app" "dist/$zip"
  checksum "$zip"
  cp "$manifest" "$archive" dist/
}

case "${1:-all}" in
  core) compile cli pan-darwin-arm64 ;;
  tui) compile terminal pan-tui-darwin-arm64 ;;
  desktop) desktop ;;
  all)
    compile cli pan-darwin-arm64
    compile terminal pan-tui-darwin-arm64
    desktop
    ;;
  *) echo "expected core, tui, desktop or all" >&2; exit 1 ;;
esac
