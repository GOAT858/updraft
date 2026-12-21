#!/usr/bin/env bash
# Builds Updraft, installs it to ~/Applications (Spotlight finds it there), and adds
# an `updraft` command to ~/.local/bin. Run again after changes to update it.
set -euo pipefail
cd "$(dirname "$0")/.."
bash scripts/build-helper.sh
bash scripts/make-app.sh
DEST="$HOME/Applications/Updraft.app"
mkdir -p "$HOME/Applications" "$HOME/.local/bin"
osascript -e 'quit app id "app.updraft.desktop"' >/dev/null 2>&1 || true
sleep 1
if [ -d "$DEST" ]; then rm -rf "$HOME/Applications/Updraft.app"; fi
ditto dist/Updraft.app "$DEST"
cat > "$HOME/.local/bin/updraft" <<'EOF'
#!/bin/sh
# Opens Updraft, or brings up its bar if it's already running.
exec open "$HOME/Applications/Updraft.app"
EOF
chmod +x "$HOME/.local/bin/updraft"
echo "Installed $DEST"
echo "Open it with: updraft   (or ⌘Space, then type Updraft)"
