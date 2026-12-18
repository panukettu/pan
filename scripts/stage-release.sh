#!/usr/bin/env bash
set -euo pipefail

tag="${1:?expected a release tag}"
[[ "$tag" =~ ^(desktop-|tui-)?v[0-9]+\.[0-9]+\.[0-9]+$ ]] || exit 1
[[ "$(plutil -extract core raw -o - versions.json)" == "v$(plutil -extract version raw -o - package.json)" ]]
mkdir -p dist
mkdir -p dist/publish
for file in pan-darwin-arm64 pan-tui-darwin-arm64 pan-desktop-darwin-arm64.zip; do
  rm -f "dist/publish/$file" "dist/publish/$file.sha256"
done
cp versions.json install.sh dist/publish/
built=false

stage() {
  local component="$1" asset="$2" source
  source="$(plutil -extract "$component" raw -o - versions.json)"
  local value="$source"
  if [[ "$component" != core ]]; then value="${source#"$component"-}"; fi
  [[ "$value" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]] || exit 1
  if [[ "$source" == "$tag" ]]; then
    bun run build:release "$component"
    ln "dist/$asset" "dist/$asset.sha256" dist/publish/
    built=true
  else
    gh release download "$source" --dir dist --pattern "$asset" --pattern "$asset.sha256" --clobber
    (cd dist && [[ "$(shasum -a 256 "$asset")" == "$(cat "$asset.sha256")" ]])
  fi
}

stage core pan-darwin-arm64
stage tui pan-tui-darwin-arm64
stage desktop pan-desktop-darwin-arm64.zip
chmod +x dist/pan-darwin-arm64 dist/pan-tui-darwin-arm64
"$built" || { echo "Tag $tag is absent from versions.json" >&2; exit 1; }
