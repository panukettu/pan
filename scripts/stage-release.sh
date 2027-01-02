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
  local component="$1" source="$2" asset patterns=()
  shift 2
  if [[ "$source" == "$tag" ]]; then
    bun run build:release "$component"
    for asset in "$@"; do ln "dist/$asset" "dist/$asset.sha256" dist/publish/; done
  else
    for asset in "$@"; do patterns+=(--pattern "$asset" --pattern "$asset.sha256"); done
    if [[ "$component" == desktop ]]; then
      patterns+=(--pattern "$manifest" --pattern "$archive")
    fi
    gh release download "$source" --dir dist "${patterns[@]}" --clobber
    for asset in "$@"; do (cd dist && shasum -a 256 -c "$asset.sha256"); done
    if [[ "$component" == desktop && ! -e "dist/$manifest" && ! -e "dist/$archive" ]]; then
      echo "Warning: desktop release $source has no Electrobun updater assets" >&2
      return
    fi
  fi
  if [[ "$component" == desktop ]]; then
    ln "dist/$manifest" "dist/$archive" dist/publish/
  fi
}

stage core "$core_source" pan-darwin-arm64.gz pan-linux-x64.gz &
core_pid=$!
stage desktop "$desktop_source" pan-desktop-darwin-arm64.zip &
desktop_pid=$!
fail=0
wait "$core_pid" || fail=1
wait "$desktop_pid" || fail=1
(( fail == 0 )) || exit 1
gzip -dc dist/pan-darwin-arm64.gz > dist/pan-darwin-arm64
chmod +x dist/pan-darwin-arm64
