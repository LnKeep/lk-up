#!/usr/bin/env bash
# Local CI on the owner's Mac (2026-09-26): runs what .github/workflows/ci.yml and the macOS jobs of
# release.yml ran on GitHub, so a push no longer spends Actions minutes (a macOS minute is billed as ten;
# 88 runs on 25-27.09 cost ~1840 minutes, 1310 of them macOS). CI on GitHub is manual now
# (workflow_dispatch); the tag pipeline keeps the parts this Mac cannot do.
#
#   tools/ci-local.sh quick            # per task (owner 2026-10-04): what the diff touches, a few minutes
#   tools/ci-local.sh                  # the full gate, every stage: check, e2e, smoke, mac
#   tools/ci-local.sh check e2e        # only these stages, in this order
#   LKUP_ALL_TARGETS=1 tools/ci-local.sh   # the full gate with the server built for all five targets
#
# Stages
#   quick  install (frozen lockfile), lint, typecheck, unit tests of the files the diff against the base
#          (`main`, or LKUP_QUICK_BASE) touches, packages/schema and packages/sync whole when the diff touches
#          them (property tests, simulations), the changelog and feature status generators' --check.
#          No builds, no e2e, no load tests: those are owed checks (CLAUDE.md, Quality gates).
#   check  install (frozen lockfile), lint, typecheck, unit tests, the runtime-sensitive files again
#          under Bun (BUN_SET, contracts §131), the changelog and feature status
#          generators' --check, web build, server build (the two darwin targets and bun-windows-x64, a
#          cross-build that cannot be run on this Mac, owner 2026-10-05; all five with LKUP_ALL_TARGETS=1:
#          Linux waits for its stage)
#   e2e    Playwright: smoke tests, the sync stand and the eight pilot scenarios against the real server
#   smoke  the compiled server binary for this Mac (apps/server/scripts/smoke.sh), as the release smoke job
#   mac    LKUpKit and LKUpPushKit tests, app build (ad hoc signed), headless app smoke, string catalog in sync
#
# Not covered here (no Docker, no Windows on this Mac): the Docker image, the Linux and Windows binary
# smokes and the Windows installer; they run in GitHub Actions on a release tag or a manual run.
#
# It checks the working tree, not a commit: run it in a clean worktree before a push or a tag.
# Busy ports (another checkout's dev server) are skipped. Logs go to a temp dir printed at the start.
#
# Temp files (tools/run-tmp.sh; test leftovers filled the disk on 2026-10-04): the gate first sweeps
# what dead runs left in the temp dir, then points TMPDIR at a directory of its own for every step
# and removes it when it ends, green or red. Only the logs outlive it, until a gate a day later.
set -uo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"
# shellcheck source=tools/run-tmp.sh
source "$ROOT/tools/run-tmp.sh"

FULL_STAGES=(check e2e smoke mac)
ALL_STAGES=(quick "${FULL_STAGES[@]}")

# Contracts §131: the unit run is Node + better-sqlite3; the shipped server is Bun (bun:sqlite, its own
# fetch / TLS / multipart / WebCrypto). These files are where the runtime matters, and they run again
# under Bun in `check` (the same command on the Windows PC, docs/agents/MACHINES.md): the driver and
# restore, multipart types (§130), SSE and routes, TLS and certificates, the copy lock, the CLI backup,
# the route table, the signatures.
BUN_SET=(
  apps/server/src/db/sqlite-driver.test.ts
  apps/server/src/backup/lock.test.ts
  apps/server/src/backup/cli.test.ts
  apps/server/src/backup/copier.test.ts
  apps/server/src/pidfile.test.ts
  apps/server/src/sync/restore-path.test.ts
  apps/server/src/sync/restore-crash.test.ts
  apps/server/src/sync/restore-under-bun.test.ts
  apps/server/src/sync/runtime.test.ts
  apps/server/src/sync/file-type.test.ts
  apps/server/src/sync/report.test.ts
  apps/server/src/sync/multipart-under-bun.test.ts
  apps/server/src/sync/voice-note.test.ts
  apps/server/src/sync/restricted-documents.test.ts
  apps/server/src/sync/lk-device-files.test.ts
  apps/server/src/sync/contractor-links.test.ts
  apps/server/src/sync/routes.test.ts
  apps/server/src/certs.test.ts
  apps/server/src/sync/bun-fetch-ca.test.ts
  apps/server/src/sync/webhooks.test.ts
  apps/server/src/routes-golden.test.ts
  packages/sync/src/crypto.test.ts
  # added on the Windows PC (contracts §132), all green under Bun there: the idle timeout of Bun.serve, the
  # backup service, schedule and recovery keys, bootstrap and addresses, passwords, second factor, node
  # proof and WebAuthn, the data directories, PDF and exports (fonts, Cyrillic), e-mail, OIDC tokens
  apps/server/src/sync/sse-idle-under-bun.test.ts
  apps/server/src/backup/service.test.ts
  apps/server/src/backup/schedule.test.ts
  apps/server/src/backup/keys.test.ts
  apps/server/src/bootstrap.test.ts
  apps/server/src/addresses.test.ts
  apps/server/src/config.test.ts
  apps/server/src/trust-profile.test.ts
  apps/server/src/sync/password.test.ts
  apps/server/src/sync/second-factor-secret.test.ts
  apps/server/src/sync/node-proof.test.ts
  apps/server/src/sync/webauthn.test.ts
  apps/server/src/sync/wo-pdf.test.ts
  apps/server/src/sync/table-pdf.test.ts
  apps/server/src/sync/export.test.ts
  apps/server/src/sync/email.test.ts
  apps/server/src/sync/sso-oidc.test.ts
  # contracts §197: `lkup setup` against the real app (the pairing, the eight steps, a revoked station)
  apps/server/src/setup-cli.test.ts
  # the push relay (contracts §179, 7b) runs on Bun: node:http2 to APNs, WebCrypto JWTs, Hono
  apps/cloud/src/apns.test.ts
  apps/cloud/src/fcm.test.ts
  apps/cloud/src/relay.test.ts
)
STAGES=("$@")
[[ ${#STAGES[@]} -eq 0 ]] && STAGES=("${FULL_STAGES[@]}")
for s in "${STAGES[@]}"; do
  [[ " ${ALL_STAGES[*]} " == *" $s "* ]] || { echo "unknown stage: $s (stages: ${ALL_STAGES[*]})" >&2; exit 2; }
done

lkup_tmp_sweep
LOGS="$(mktemp -d "$LKUP_TMP_BASE/lkup-ci-local.XXXXXX")"
lkup_tmp_enter
trap lkup_tmp_leave EXIT
ARCH="$(uname -m)"
[[ "$ARCH" == "x86_64" ]] && ARCH=x64
[[ "$ARCH" == "aarch64" ]] && ARCH=arm64
# The binary of this machine (contracts §197: the gate runs on the Mac and on the Linux PC; `smoke` runs it).
case "$(uname -s)" in
  Darwin) HOST_OS=darwin ;;
  Linux) HOST_OS=linux ;;
  *) HOST_OS=darwin ;;
esac
HOST_TARGET="bun-$HOST_OS-$ARCH"
HOST_BINARY="apps/server/dist/lkup-server-$HOST_TARGET"
SERVER_BUILT=0
START=$SECONDS

dirty=""
[[ -n "$(git status --porcelain --untracked-files=no 2>/dev/null)" ]] && dirty=" + uncommitted changes"
echo "local CI: $(git rev-parse --short HEAD 2>/dev/null)$dirty, v$(tr -d '[:space:]' < VERSION), stages: ${STAGES[*]}"
echo "logs: $LOGS"

# step <name> <command...>: runs quietly into a log; on failure prints its tail and stops, as CI does.
step() {
  local name="$1"
  shift
  local log="$LOGS/$(printf '%s' "$name" | tr -c 'A-Za-z0-9._-' '_').log"
  local t0=$SECONDS
  printf '  %-34s ' "$name"
  if "$@" >"$log" 2>&1; then
    printf 'ok   %4ds\n' $((SECONDS - t0))
  else
    printf 'FAIL %4ds\n' $((SECONDS - t0))
    tail -n 60 "$log" | sed 's/^/  | /'
    echo "failed: $name (full log: $log)"
    exit 1
  fi
}

# free_port <preferred>: the first port from <preferred> up that nothing listens on (`lsof` on the Mac,
# `ss` on a Linux PC without it).
listening() {
  if command -v lsof >/dev/null 2>&1; then
    lsof -nP -iTCP:"$1" -sTCP:LISTEN >/dev/null 2>&1
  else
    ss -ltn 2>/dev/null | awk '{print $4}' | grep -Eq ":$1\$"
  fi
}
free_port() {
  local p="$1"
  while listening "$p"; do p=$((p + 1)); done
  echo "$p"
}

ensure_web() {
  [[ -f apps/web/dist/index.html ]] || step "build web" bun run build:web
}

# The per-task gate (owner 2026-10-04: this Mac is limited). Cheap and aimed at the diff; whatever it leaves
# out (full unit run, load tests, builds, e2e, smoke, mac) is owed to the next full gate.
stage_quick() {
  echo "quick"
  local base_ref="${LKUP_QUICK_BASE:-main}" base
  base="$(git merge-base HEAD "$base_ref" 2>/dev/null)" || { echo "no merge base with $base_ref" >&2; exit 2; }
  step "install" bun install --frozen-lockfile
  step "lint" bun run lint
  step "typecheck" bun run typecheck
  step "unit tests (diff vs ${base:0:8})" bunx vitest run --changed "$base" --exclude '**/*.load.test.ts'
  # A change in the sync engine or the permission matrix is judged by the whole package: its property
  # tests and simulations reach further than the import graph shows.
  if git diff --name-only "$base" -- packages/schema packages/sync | grep -q .; then
    step "unit tests: schema + sync, whole" bunx vitest run packages/schema/ packages/sync/ \
      --exclude '**/*.load.test.ts'
  fi
  step "changelog --check" bun tools/changelog.ts --check
  step "feature status --check" bun tools/feature-status.ts --check
  step "excel templates --check" bun tools/excel-templates.ts --check
}

stage_check() {
  echo "check"
  step "install" bun install --frozen-lockfile
  step "lint" bun run lint
  step "typecheck" bun run typecheck
  # The p95 budgets (contracts §75) are measured alone, one file at a time, after the parallel unit
  # run: inside it 290 files share the cores and a busy Mac pushed p95 over the budget while the
  # same code measured 0.7–1.0 s alone (2026-10-02). Same files, same budgets.
  step "unit tests" bun run test --exclude '**/*.load.test.ts'
  step "unit tests under Bun (contracts §131)" bun --bun x vitest run "${BUN_SET[@]}"
  # shellcheck disable=SC2046 — every tracked *.load.test.ts, so a new one is never skipped
  step "load tests (p95, one file at a time)" bunx vitest run --no-file-parallelism \
    $(git ls-files '*.load.test.ts')
  # Contracts §73: generated files against their sources, like the notify texts (whose check is
  # apps/server/src/sync/notify-texts.test.ts; these two also have apps/web/src/lib/release-notes.test.ts).
  step "changelog --check" bun tools/changelog.ts --check
  step "feature status --check" bun tools/feature-status.ts --check
  step "excel templates --check" bun tools/excel-templates.ts --check
  step "build web" bun run build:web
  # All five targets since the Linux stage opened (contracts §197): on the Mac the Windows and Linux ones
  # are cross-builds that are never run there; each PC runs its own (docs/agents/MACHINES.md).
  step "build server (5 targets)" bun run build:server
  SERVER_BUILT=1
}

stage_e2e() {
  echo "e2e"
  ensure_web
  step "playwright chromium" bun run --filter @lkup/e2e install-browsers
  local port sync_port pilot_port restore_port
  port="$(free_port 8420)"
  sync_port="$(free_port $((port + 1)))"
  # The pilot scenarios (contracts §34): their server, and scenario 5's own for its restores.
  pilot_port="$(free_port $((sync_port + 1)))"
  restore_port="$(free_port $((pilot_port + 1)))"
  # Contracts §95.1: the fresh-plant server (a new organization's modules, the core only).
  fresh_port="$(free_port $((restore_port + 1)))"
  step "e2e (:$port, sync :$sync_port, pilot :$pilot_port :$restore_port, fresh :$fresh_port)" env \
    LKUP_E2E_PORT="$port" LKUP_E2E_SYNC_PORT="$sync_port" \
    LKUP_E2E_PILOT_PORT="$pilot_port" LKUP_E2E_PILOT_RESTORE_PORT="$restore_port" \
    LKUP_E2E_FRESH_PORT="$fresh_port" bun run e2e
}

# The binaries of this machine's OS from this tree: from the check stage of this run, or built now
# (both darwin targets on the Mac, since the app bundles both; the one Linux target on a Linux PC).
ensure_darwin_server() {
  [[ $SERVER_BUILT -eq 1 ]] && return
  ensure_web
  if [[ "$HOST_OS" == darwin ]]; then
    step "build server (darwin)" bun run build:server -- --target bun-darwin-arm64 --target bun-darwin-x64
  else
    step "build server ($HOST_TARGET)" bun run build:server -- --target "$HOST_TARGET"
  fi
  SERVER_BUILT=1
}

stage_smoke() {
  echo "smoke"
  ensure_darwin_server
  local port
  port="$(free_port 8440)"
  step "server binary smoke (:$port)" env LKUP_PORT="$port" bash apps/server/scripts/smoke.sh "$HOST_BINARY"
}

stage_mac() {
  echo "mac"
  [[ "$HOST_OS" == darwin ]] || { echo "the mac stage needs macOS (Xcode); on Linux run: check e2e smoke" >&2; exit 2; }
  step "LKUpKit tests" bun run --filter @lkup/mac test
  step "LKUpPushKit tests" bun run --filter @lkup/mobile ios:test
  ensure_darwin_server
  # Always re-bundle: build.sh only compares VERSION, so an older binary of the same version would ship.
  step "bundle server" bash apps/mac/scripts/bundle-server.sh
  step "build app (ad hoc)" env -u LKUP_MAC_SIGNING_IDENTITY XCODEBUILD_QUIET=1 bash apps/mac/scripts/build.sh
  local port
  port="$(free_port 8450)"
  step "app smoke (:$port)" env LKUP_PORT="$port" bash apps/mac/scripts/smoke.sh apps/mac/dist/LineKeeperUp.app
  step "string catalog in sync" bash -c 'python3 apps/mac/scripts/sync-strings.py &&
    git diff --exit-code -- apps/mac/LineKeeperUp/Resources/Localizable.xcstrings'
}

for s in "${STAGES[@]}"; do
  "stage_$s"
done
if [[ "${STAGES[*]}" == quick ]]; then
  echo "local CI quick green in $((SECONDS - START))s (owed to the full gate: full unit run, load tests, builds, e2e, smoke, mac)"
else
  covered="Docker image, the other OSes' binary smokes, the Windows and Linux installers, cargo (apps/windows, apps/linux)"
  echo "local CI green in $((SECONDS - START))s (not covered: $covered)"
fi
