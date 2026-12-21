#!/usr/bin/env bash
# Wraps Electron into dist/Updraft.app so macOS asks for permissions under the name
# "Updraft" (not Terminal), and voice input gets the usage strings it needs.
set -euo pipefail
cd "$(dirname "$0")/.."
APP=dist/Updraft.app
rm -rf "$APP"
mkdir -p dist
cp -R node_modules/electron/dist/Electron.app "$APP"
RES="$APP/Contents/Resources"
rm -f "$RES/default_app.asar"
mkdir -p "$RES/app"
cp -R package.json src ui mcp "$RES/app/"
# Every runtime dependency, as npm resolves them (not a hand-written list): the app
# must run from anywhere, with no project node_modules above it to fall back on.
mkdir -p "$RES/app/node_modules"
node scripts/bundle-deps.cjs "$RES/app"
mkdir -p "$RES/app/build"
cp build/updraft-helper "$RES/app/build/"
PL="$APP/Contents/Info.plist"
set_key() { /usr/libexec/PlistBuddy -c "Set :$1 $2" "$PL" 2>/dev/null || /usr/libexec/PlistBuddy -c "Add :$1 string $2" "$PL"; }
set_key CFBundleName Updraft
set_key CFBundleDisplayName Updraft
set_key CFBundleIdentifier app.updraft.desktop
set_key NSMicrophoneUsageDescription "Updraft listens when you talk to Claude."
set_key NSSpeechRecognitionUsageDescription "Updraft turns what you say into instructions for Claude, on your Mac."
set_key NSBluetoothAlwaysUsageDescription "Updraft uses Bluetooth to connect to the Updraft app on your iPhone."
/usr/libexec/PlistBuddy -c "Delete :LSUIElement" "$PL" 2>/dev/null || true
/usr/libexec/PlistBuddy -c "Add :LSUIElement bool true" "$PL"
# Sign with the local "Updraft Local Signing" certificate when it exists, so macOS
# keeps Updraft's permissions across rebuilds. A temporary (ad-hoc) signature is the
# fallback, but then every rebuild looks like a new app and permissions reset.
SIGN_ID="-"
if security find-certificate -c "Updraft Local Signing" >/dev/null 2>&1; then SIGN_ID="Updraft Local Signing"; fi
codesign --force --sign "$SIGN_ID" --identifier app.updraft.helper "$RES/app/build/updraft-helper"
codesign --force --deep --sign "$SIGN_ID" "$APP" || { echo "warning: signing with $SIGN_ID failed, using ad-hoc"; codesign --force --deep --sign - "$APP"; }
echo "Signed with: $SIGN_ID"
echo "Built $APP"
