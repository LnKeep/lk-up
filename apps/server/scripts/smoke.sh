#!/usr/bin/env bash
# Smoke test for a compiled server binary (plan 5.9): start it with a temporary data dir and a fixed
# first invite, poll /api/health over HTTPS (TLS verification off: local CA), assert the contract
# fields and that `version` equals the repo VERSION file, check that pairing answers, and when `bun`
# is on the PATH run scripts/smoke-sync.ts (pair with real keys, push one op, pull, WebSocket).
# Then stop it. Exit code is non-zero on any failure.
#
# Usage: smoke.sh <path-to-binary>     env: LKUP_PORT (default 8420), EXPECTED_VERSION (default: VERSION)
set -euo pipefail

BIN="${1:?usage: smoke.sh <path-to-binary>}"
PORT="${LKUP_PORT:-8420}"
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
EXPECTED="${EXPECTED_VERSION:-$(tr -d '[:space:]' < "$HERE/../../../VERSION")}"
DATA="$(mktemp -d "${TMPDIR:-/tmp}/lkup-smoke.XXXXXX")"
LOG="$DATA/smoke.log"
PID=""

fail() {
  echo "smoke FAILED: $*" >&2
  if [[ -f "$LOG" ]]; then
    echo "--- server output ---" >&2
    cat "$LOG" >&2
  fi
  exit 1
}

cleanup() {
  if [[ -n "$PID" ]] && kill -0 "$PID" 2>/dev/null; then
    kill "$PID" 2>/dev/null || true
    wait "$PID" 2>/dev/null || true
  fi
  rm -rf "$DATA"
}
trap cleanup EXIT

[[ -f "$BIN" ]] || fail "binary not found: $BIN"
chmod +x "$BIN" 2>/dev/null || true

# Bun's cross-compiled Mach-O carries an invalid signature and Apple Silicon kills unsigned binaries;
# re-sign ad hoc when the signature does not verify (no-op on Linux).
if [[ "$(uname -s)" == "Darwin" ]] && command -v codesign >/dev/null 2>&1; then
  if ! codesign --verify "$BIN" >/dev/null 2>&1; then
    codesign --remove-signature "$BIN" >/dev/null 2>&1 || true
    codesign --sign - --force "$BIN" >/dev/null 2>&1 || fail "codesign failed"
    echo "re-signed $BIN ad hoc"
  fi
fi

# The binary is the `lkup` CLI with `serve` wired in (contracts §14): `--version` reports the
# embedded VERSION without starting anything.
REPORTED="$("$BIN" --version | tr -d '[:space:]')" || fail "$BIN --version exited non-zero"
[[ "$REPORTED" == "$EXPECTED" ]] || fail "--version printed \"$REPORTED\", expected \"$EXPECTED\""
echo "--version OK: $REPORTED"

echo "starting $BIN on port $PORT (data dir $DATA)"
INVITE="AAAA-BBBB"
LKUP_DATA_DIR="$DATA" LKUP_PORT="$PORT" LKUP_HOST="127.0.0.1" LKUP_FIRST_INVITE="$INVITE" "$BIN" >"$LOG" 2>&1 &
PID=$!

BODY=""
for _ in $(seq 1 60); do
  if ! kill -0 "$PID" 2>/dev/null; then
    fail "server exited early"
  fi
  if BODY="$(curl -ksf --max-time 5 "https://127.0.0.1:$PORT/api/health" 2>/dev/null)"; then
    break
  fi
  sleep 0.5
done
[[ -n "$BODY" ]] || fail "no response from https://127.0.0.1:$PORT/api/health within 30 s"

for field in version schema_v instance_id epoch fingerprint mode seq_high journal_exported_seq journal_exported_at log_floor_seq min_client_version; do
  grep -Eq "\"$field\"[[:space:]]*:" <<<"$BODY" || fail "field \"$field\" missing in: $BODY"
done
grep -Eq "\"version\"[[:space:]]*:[[:space:]]*\"$EXPECTED\"" <<<"$BODY" \
  || fail "version mismatch: expected \"$EXPECTED\" in: $BODY"
grep -Eq "\"fingerprint\"[[:space:]]*:[[:space:]]*\"sha256:[A-Za-z0-9+/]+=*\"" <<<"$BODY" \
  || fail "fingerprint is not sha256:<base64> in: $BODY"
# min_client_version is the last key (contracts §7).
grep -Eq "\"min_client_version\"[[:space:]]*:[[:space:]]*\"[0-9]+\.[0-9]+\.[0-9]+[^\"]*\"[[:space:]]*}[[:space:]]*$" <<<"$BODY" \
  || fail "min_client_version is not the last key in: $BODY"
# An old client is refused before any session check (426 client_too_old).
OLD="$(curl -ks --max-time 5 -o /dev/null -w '%{http_code}' -H 'X-Lkup-Client: 0.0.1' "https://127.0.0.1:$PORT/api/session")"
[[ "$OLD" == "426" ]] || fail "expected 426 for an old client on /api/session, got $OLD"

# `status` is the same binary querying the running server (exit 0, the health readout).
STATUS="$("$BIN" status --url "https://127.0.0.1:$PORT")" || fail "$BIN status exited non-zero: $STATUS"
grep -Eq "^version[[:space:]]+$EXPECTED\$" <<<"$STATUS" || fail "status did not report version $EXPECTED: $STATUS"
grep -Eq "^fingerprint[[:space:]]+sha256:" <<<"$STATUS" || fail "status did not report the fingerprint: $STATUS"
echo "status OK"

grep -q "first admin invite: $INVITE" "$LOG" || fail "the first invite was not logged"
[[ "$(tr -d '[:space:]' < "$DATA/first-invite.txt")" == "$INVITE" ]] || fail "first-invite.txt does not hold the code"

# Pairing answers: a wrong code is refused (a real pairing needs an Ed25519 key, see smoke-sync.ts).
PAIR="$(curl -ks --max-time 5 -H 'Content-Type: application/json' \
  -d '{"code":"ZZZZ-ZZZZ","node":{"node_id":"01ARZ3NDEKTSV4RRFFQ69G5FAV","public_key":"AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=","kind":"phone"}}' \
  "https://127.0.0.1:$PORT/api/pair")"
grep -q '"invite_invalid"' <<<"$PAIR" || fail "unexpected /api/pair answer: $PAIR"

if command -v bun >/dev/null 2>&1; then
  bun "$HERE/smoke-sync.ts" "https://127.0.0.1:$PORT" "$INVITE" || fail "smoke-sync.ts failed"
  [[ ! -f "$DATA/first-invite.txt" ]] || fail "first-invite.txt survived the pairing"
else
  echo "bun not found: skipping the sync smoke"
fi

echo "smoke OK: $BODY"
