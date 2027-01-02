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
  local target="$1"
  shift
  bun build --compile "$@" --trim --no-compile-autoload-dotenv --no-compile-autoload-bunfig \
    --minify --target="bun-$target" src/cli/cli.ts --outfile "dist/pan-$target"
  gzip -n -6 -c "dist/pan-$target" > "dist/pan-$target.gz"
  checksum "pan-$target.gz"
}

linux_opentui() {
  local deps
  deps="$(mktemp -d)"
  cp package.json bun.lock "$deps"
  bun install --cwd "$deps" --frozen-lockfile --production --os=linux --cpu=x64 --libc=glibc
  cp -R "$deps/node_modules/@opentui/core-linux-x64" node_modules/@opentui/
  rm -rf "$deps"
}

core() {
  compile darwin-arm64 --aot
  linux_opentui
  # Bun's --aot cannot cross-compile.
  compile linux-x64 --external @opentui/core-linux-x64-musl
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
  codesign --verify --strict "$app/Contents/Resources/libpan-native.dylib"
  codesign --verify --deep --strict "$app"
  ditto -c -k --keepParent --norsrc "$app" "dist/$zip"
  checksum "$zip"
  cp "$manifest" "$archive" dist/
}

case "${1:-all}" in
  core) core ;;
  desktop) desktop ;;
  all)
    core
    desktop
    ;;
  *) echo "expected core, desktop or all" >&2; exit 1 ;;
esac
