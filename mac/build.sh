#!/bin/bash
# Builds HeadBridge.app from the Swift package. Needs Xcode or the Xcode command line tools.
set -euo pipefail
cd "$(dirname "$0")"

swift build -c release
BIN_DIR="$(swift build -c release --show-bin-path)"

APP="build/HeadBridge.app"
rm -rf "$APP"
mkdir -p "$APP/Contents/MacOS"
cp "$BIN_DIR/HeadBridge" "$APP/Contents/MacOS/HeadBridge"
cp Info.plist "$APP/Contents/Info.plist"

# Ad-hoc sign so macOS will show the Motion permission prompt.
codesign --force --sign - "$APP"

echo ""
echo "Built $(pwd)/$APP"
echo "Open it with:  open \"$(pwd)/$APP\""
