#!/usr/bin/env bash
# Unit tests of the model (Swift Testing) via SwiftPM; no Xcode project build needed.
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
if [[ -z "${DEVELOPER_DIR:-}" && -d /Applications/Xcode.app/Contents/Developer ]]; then
  export DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer
fi
swift test --package-path "$HERE/../LKUpKit" "$@"
