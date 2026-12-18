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
  bun run --cwd desktop build:stable
  version="$(bun -p 'require("./src/shared/version.ts").DESKTOP_VERSION')"
  [[ "$(plutil -extract CFBundleVersion raw -o - "$app/Contents/Info.plist")" == "$version" ]]
  [[ "$(plutil -extract channel raw -o - "$app/Contents/Resources/version.json")" == stable ]]
  [[ "$(lipo -archs "$app/Contents/MacOS/launcher")" == arm64 ]]
  bun -p 'require("./src/shared/version.ts").HOST_PROTOCOL' > "$app/Contents/Resources/pan-protocol"
  codesign --force --deep --sign - "$app"
  codesign --verify --deep --strict "$app"
  ditto -c -k --keepParent --norsrc "$app" "dist/$zip"
  checksum "$zip"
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
