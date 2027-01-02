#!/usr/bin/env bash
set -euo pipefail

BUNDLE_SRC="${1:?usage: install-release.sh <path-to-machinectl.mjs> [node-bin]}"
NODE_BIN="${2:-$(command -v node)}"
BASE_DIR="${MACHINECTL_INSTALL_DIR:-$HOME/.local/share/machinectl}"
RELEASES_DIR="$BASE_DIR/releases"

mkdir -p "$RELEASES_DIR"
if command -v shasum >/dev/null 2>&1; then
  HASH="$(shasum -a 256 "$BUNDLE_SRC" | awk '{print substr($1,1,12)}')"
else
  HASH="$(sha256sum "$BUNDLE_SRC" | awk '{print substr($1,1,12)}')"
fi

TARGET_DIR="$RELEASES_DIR/$HASH"
STAGE_DIR="$RELEASES_DIR/.stage-$HASH-$$"
rm -rf "$STAGE_DIR"
mkdir -p "$STAGE_DIR"
cp "$BUNDLE_SRC" "$STAGE_DIR/machinectl.mjs"
chmod 755 "$STAGE_DIR/machinectl.mjs"

"$NODE_BIN" "$STAGE_DIR/machinectl.mjs" --self-check >/dev/null

rm -rf "$TARGET_DIR"
mv "$STAGE_DIR" "$TARGET_DIR"
ln -sfn "$TARGET_DIR" "$BASE_DIR/current"

echo "installed $BASE_DIR/current/machinectl.mjs ($HASH)"
