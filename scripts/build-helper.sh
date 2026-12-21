#!/usr/bin/env bash
# Builds the native helper (mouse, keyboard, takeover detection, speech).
set -euo pipefail
cd "$(dirname "$0")/.."
mkdir -p build
if [[ build/updraft-helper -nt native/helper.swift && build/updraft-helper -nt native/Info.plist ]]; then
  exit 0
fi
echo "Building native helper…"
swiftc -O native/helper.swift -o build/updraft-helper \
  -framework AppKit -framework ApplicationServices -framework AVFoundation -framework Speech \
  -framework CoreBluetooth -framework Network -framework CoreImage \
  -Xlinker -sectcreate -Xlinker __TEXT -Xlinker __info_plist -Xlinker native/Info.plist
codesign --force --sign - --identifier app.updraft.helper build/updraft-helper 2>/dev/null || true
echo "Built build/updraft-helper"
