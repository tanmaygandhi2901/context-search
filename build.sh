#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")" && pwd)"
DIST="$ROOT/dist"
FILES=(
  manifest.json
  background/service-worker.js
  content/content.js
  content/content.css
  popup/popup.html
  popup/popup.js
  popup/popup.css
  options/options.html
  options/options.js
  options/options.css
  lib/providers.js
  icons/icon16.png
  icons/icon48.png
  icons/icon128.png
)

rm -rf "$DIST"
mkdir -p "$DIST"

# ── Chrome / Edge build ─────────────────────────────────────────────
echo "Building Chrome/Edge package..."
CHROME_DIR="$DIST/chrome"
mkdir -p "$CHROME_DIR"

for f in "${FILES[@]}"; do
  mkdir -p "$CHROME_DIR/$(dirname "$f")"
  cp "$ROOT/$f" "$CHROME_DIR/$f"
done

(cd "$CHROME_DIR" && zip -r "$DIST/context-search-chrome.zip" . -x ".*") > /dev/null
echo "  -> dist/context-search-chrome.zip"

# ── Firefox build ────────────────────────────────────────────────────
echo "Building Firefox package..."
FIREFOX_DIR="$DIST/firefox"
mkdir -p "$FIREFOX_DIR"

for f in "${FILES[@]}"; do
  mkdir -p "$FIREFOX_DIR/$(dirname "$f")"
  cp "$ROOT/$f" "$FIREFOX_DIR/$f"
done

# Swap manifest
cp "$ROOT/manifest.firefox.json" "$FIREFOX_DIR/manifest.json"

(cd "$FIREFOX_DIR" && zip -r "$DIST/context-search-firefox.zip" . -x ".*") > /dev/null
echo "  -> dist/context-search-firefox.zip"

echo "Done! Packages are in dist/"
