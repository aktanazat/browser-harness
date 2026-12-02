#!/bin/bash
# Builds Harness Browser.app, the agents' own browser (webkit/host), into
# the folder given (default: webkit/), and prints the app's path.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
out="${1:-$here}"
app="$out/Harness Browser.app"
rm -rf "$app"
mkdir -p "$app/Contents/MacOS" "$app/Contents/Resources"
cp "$here/host/Info.plist" "$app/Contents/Info.plist"
swiftc -O -swift-version 5 -target "$(uname -m)-apple-macos14.0" "$here"/host/*.swift -o "$app/Contents/MacOS/Harness Browser"
codesign --force --sign - "$app" >/dev/null 2>&1
echo "$app"
