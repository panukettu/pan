#!/usr/bin/env bash
set -euo pipefail

tag="${1:?expected a release tag}"
[[ "$tag" =~ ^v[0-9]+\.[0-9]+\.[0-9]+(-core|-desktop|-tui)?$ ]] || exit 1
[[ "$(bun -p 'require("./src/shared/version.ts").VERSION')" == "$(plutil -extract version raw -o - package.json)" ]]
manifest=stable-macos-arm64-update.json
archive=stable-macos-arm64-pan.app.tar.zst
mkdir -p dist/publish
rm -f "dist/publish/$manifest" "dist/publish/$archive" "dist/$manifest" "dist/$archive"
for file in pan-darwin-arm64 pan-tui-darwin-arm64 pan-desktop-darwin-arm64.zip; do
  rm -f "dist/publish/$file" "dist/publish/$file.sha256"
done
cp versions.json install.sh dist/publish/
built=false

stage() {
  local component="$1" asset="$2" source
  shift 2
  source="$(plutil -extract "$component" raw -o - versions.json)"
  if [[ "$source" == "$tag" ]]; then
    bun run build:release "$component"
    ln "dist/$asset" "dist/$asset.sha256" dist/publish/
    built=true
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

stage core pan-darwin-arm64
stage tui pan-tui-darwin-arm64
stage desktop pan-desktop-darwin-arm64.zip --pattern "$manifest" --pattern "$archive"
chmod +x dist/pan-darwin-arm64 dist/pan-tui-darwin-arm64
"$built" || { echo "Tag $tag is absent from versions.json" >&2; exit 1; }
