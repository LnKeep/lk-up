#!/usr/bin/env bash
# Integration check on a Mac (plan 5.3): the built app runs its headless smoke — start the bundled server
# on a temporary data dir, pair as a station with the first invite, create a person, issue an invite,
# list people, snapshot, journal — then exits. Builds dist/LineKeeperUp.app first when it is missing.
#
#   scripts/smoke.sh [path/to/LineKeeperUp.app]      env: LKUP_PORT (default 8433)
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
MAC="$(cd "$HERE/.." && pwd)"
REPO="$(cd "$MAC/../.." && pwd)"
APP="${1:-$MAC/dist/LineKeeperUp.app}"
PORT="${LKUP_PORT:-8433}"
if [[ ! -d "$APP" ]]; then
  echo "== no app at $APP; building"
  "$HERE/build.sh"
fi
BIN="$APP/Contents/MacOS/LineKeeperUp"
[[ -x "$BIN" ]] || { echo "no executable at $BIN" >&2; exit 1; }
DATA="$(mktemp -d "${TMPDIR:-/tmp}/lkup-mac-smoke.XXXXXX")"
trap 'rm -rf "$DATA"' EXIT
echo "== smoke on port $PORT, data dir $DATA"
"$BIN" --smoke --data-dir "$DATA" --port "$PORT" --expect-version "$(tr -d '[:space:]' < "$REPO/VERSION")"
