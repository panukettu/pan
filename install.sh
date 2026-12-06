#!/usr/bin/env bash
set -euo pipefail

if [[ "$(uname -s)" != "Darwin" || "$(uname -m)" != "arm64" ]]; then
  echo "pan currently provides Apple Silicon (darwin-arm64) builds only." >&2
  exit 1
fi

REPO="${PAN_REPO:-panukettu/pan}"
VERSION="${PAN_VERSION:-latest}"
DEST="${PAN_INSTALL_DIR:-${PAN_HOME:-$HOME/.pan}/bin}"
ASSET="pan-darwin-arm64"

if [[ -n "${PAN_BIN_URL:-}" ]]; then
  URL="$PAN_BIN_URL"
elif [[ "$VERSION" == "latest" ]]; then
  URL="https://github.com/${REPO}/releases/latest/download/${ASSET}"
else
  URL="https://github.com/${REPO}/releases/download/${VERSION}/${ASSET}"
fi

TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

echo "Downloading pan (${VERSION})..."
curl -fsSL "$URL" -o "$TMP/$ASSET"

if curl -fsSL "${URL}.sha256" -o "$TMP/$ASSET.sha256" 2>/dev/null; then
  (cd "$TMP" && shasum -a 256 -c "$ASSET.sha256" >/dev/null) || {
    echo "Checksum mismatch for $ASSET." >&2
    exit 1
  }
fi

chmod +x "$TMP/$ASSET"
xattr -d com.apple.quarantine "$TMP/$ASSET" 2>/dev/null || true
mkdir -p "$DEST"
# Rename into place: a running pan keeps its old inode, the next start gets the new binary.
mv -f "$TMP/$ASSET" "$DEST/pan"

echo "Installed $("$DEST/pan" version 2>/dev/null | head -n1) to $DEST/pan"
echo "A running host keeps the old version until 'pan kill'."

case ":$PATH:" in
  *":$DEST:"*) ;;
  *)
    echo
    echo "Add pan to your PATH (e.g. in ~/.zshrc):"
    echo "  export PATH=\"$DEST:\$PATH\""
    ;;
esac
