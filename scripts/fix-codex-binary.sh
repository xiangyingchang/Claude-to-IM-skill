#!/bin/bash
# Replace unsigned npm codex binary with the signed version from ChatGPT.app.
# macOS Gatekeeper quarantines unsigned binaries launched by background services.
# This runs automatically after every `npm install`.
set -euo pipefail

APP_CODEX="/Applications/ChatGPT.app/Contents/Resources/codex"

# Only run if the signed app binary exists
if [ ! -f "$APP_CODEX" ]; then
  echo "[fix-codex-binary] ChatGPT.app codex not found, skipping. Install ChatGPT/Codex desktop app to avoid Gatekeeper quarantines."
  exit 0
fi

VENDOR_DIR="node_modules/@openai/codex-darwin-x64/vendor/x86_64-apple-darwin/codex"

if [ ! -d "$VENDOR_DIR" ]; then
  # codex-darwin-x64 not installed (optional dependency)
  exit 0
fi

TARGET="$VENDOR_DIR/codex"

# Already a symlink to the app binary? Nothing to do.
if [ -L "$TARGET" ] && [ "$(readlink "$TARGET")" = "$APP_CODEX" ]; then
  exit 0
fi

# Replace with symlink
rm -f "$TARGET"
ln -s "$APP_CODEX" "$TARGET"
echo "[fix-codex-binary] Replaced npm codex with signed ChatGPT.app binary."

# Also handle fork/symlinked copies of the skill
for DIR in "$HOME/Claude-to-IM-skill-fork/node_modules/@openai/codex-darwin-x64/vendor/x86_64-apple-darwin/codex"; do
  if [ -d "$DIR" ]; then
    FT="$DIR/codex"
    rm -f "$FT"
    ln -s "$APP_CODEX" "$FT"
    echo "[fix-codex-binary] Also fixed: $DIR"
  fi
done
