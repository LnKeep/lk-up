#!/usr/bin/env bash
# tools/lock.sh <label> <command…> — runs a heavy command under one Mac-wide mutex
# (/tmp/lkup-gate.lock, atomic mkdir) so parallel sessions and track agents never run two gates or
# two Playwright suites at once on the shared Mac (2026-09-28: load 60–165 on 8 cores broke e2e).
#
#   tools/lock.sh gate-nf bash tools/ci-local.sh            # a gate
#   tools/lock.sh nf-p12 ./node_modules/.bin/playwright test tests/pilot/p12-replace-motor.spec.ts
#
# Waits as long as needed and prints the queue every minute to stderr; a stale lock (its owner
# gone) is taken over. Exit code = the command's. With the lock taken it sweeps what dead test runs
# left in the temp dir (tools/run-tmp.sh).
set -uo pipefail
[[ $# -ge 2 ]] || { echo "usage: tools/lock.sh <label> <command…>" >&2; exit 2; }
LABEL="$1"; shift
LOCK=/tmp/lkup-gate.lock
while ! mkdir "$LOCK" 2>/dev/null; do
  owner=$(cat "$LOCK/pid" 2>/dev/null || echo 0)
  if [[ "$owner" != 0 ]] && ! kill -0 "$owner" 2>/dev/null; then rm -rf "$LOCK"; continue; fi
  echo "lock($LABEL): waiting for $(cat "$LOCK/wt" 2>/dev/null) (pid $owner) $(date +%H:%M:%S)" >&2
  sleep 60
done
echo $$ > "$LOCK/pid"; echo "$LABEL" > "$LOCK/wt"
trap 'rm -rf "$LOCK"' EXIT
# shellcheck source=tools/run-tmp.sh
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/run-tmp.sh" && lkup_tmp_sweep
echo "lock($LABEL) start $(date +%H:%M:%S) load $(uptime | sed 's/.*averages: //')" >&2
"$@"; rc=$?
echo "lock($LABEL) end $(date +%H:%M:%S) rc=$rc" >&2
exit $rc
