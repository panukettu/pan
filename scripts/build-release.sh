#!/usr/bin/env bash
set -euo pipefail

if [[ "$(uname -s)-$(uname -m)" != Darwin-arm64 ]]; then
  echo "Release builds require an Apple Silicon Mac." >&2
  exit 1
fi

bun run build
bun run --cwd desktop build:stable

app=desktop/build/stable-macos-arm64/pan.app
cli=pan-darwin-arm64
zip=pan-desktop-darwin-arm64.zip
version="$(bun -p 'require("./package.json").version')"
[[ "$(plutil -extract CFBundleVersion raw -o - "$app/Contents/Info.plist")" == "$version" ]]
[[ "$(plutil -extract channel raw -o - "$app/Contents/Resources/version.json")" == stable ]]
[[ "$(lipo -archs "$app/Contents/MacOS/launcher")" == arm64 ]]

codesign --force --deep --sign - "$app"
codesign --verify --deep --strict "$app"
ditto -c -k --keepParent --norsrc "$app" "dist/$zip"
cd dist
for file in "$cli" "$zip"; do
  shasum -a 256 "$file" > "$file.sha256"
done
