#!/usr/bin/env bash
set -euo pipefail

tag="${1:?expected a release tag}"
[[ "$tag" =~ ^v[0-9]+\.[0-9]+\.[0-9]+(-core|-desktop)?$ ]] || exit 1
[[ "$(bun -p 'require("./src/shared/version.ts").VERSION')" == "$(plutil -extract version raw -o - package.json)" ]] || exit 1
manifest=stable-macos-arm64-update.json
archive=stable-macos-arm64-pan.app.tar.zst
core_source="$(plutil -extract core raw -o - versions.json)"
desktop_source="$(plutil -extract desktop raw -o - versions.json)"
if [[ "$core_source" != "$tag" && "$desktop_source" != "$tag" ]]; then
  echo "Tag $tag is absent from versions.json" >&2
  exit 1
fi
rm -rf dist/publish
mkdir -p dist/publish
rm -f "dist/$manifest" "dist/$archive"
cp versions.json install.sh dist/publish/

stage() {
  local component="$1" asset="$2" source="$3"
  shift 3
  if [[ "$source" == "$tag" ]]; then
    bun run build:release "$component"
    ln "dist/$asset" "dist/$asset.sha256" dist/publish/
  else
    gh release download "$source" --dir dist --pattern "$asset" --pattern "$asset.sha256" "$@" --clobber
    (cd dist && [[ "$(shasum -a 256 "$asset")" == "$(cat "$asset.sha256")" ]])
    if [[ "$component" == desktop && ! -e "dist/$manifest" && ! -e "dist/$archive" ]]; then
      echo "Warning: desktop release $source has no Electrobun updater assets" >&2
      return
    fi
  fi
  if [[ "$component" == desktop ]]; then
    ln "dist/$manifest" "dist/$archive" dist/publish/
  fi
}

stage core pan-darwin-arm64.gz "$core_source" &
core_pid=$!
stage desktop pan-desktop-darwin-arm64.zip "$desktop_source" --pattern "$manifest" --pattern "$archive" &
desktop_pid=$!
fail=0
wait "$core_pid" || fail=1
wait "$desktop_pid" || fail=1
(( fail == 0 )) || exit 1
gzip -dc dist/pan-darwin-arm64.gz > dist/pan-darwin-arm64
chmod +x dist/pan-darwin-arm64
