#!/usr/bin/env bash
# LineKeeper Up — the Linux install smoke (contracts §197), for a disposable machine with systemd: the
# ubuntu-latest runner of .github/workflows/linux-installer.yml. It installs a service, trusts a root
# certificate and edits the firewall: never run it on a PC that matters.
#
#   sudo installers/linux/install-smoke.sh --server <lkup-server deb> [--assistant <lkup-assistant deb>]
#                                           [--expected-version <v>] [--logs <dir>]
#
# Steps (each is an assertion; the first failure stops the run with its reason):
#   1. install: the service is active and enabled; /api/health answers the expected version; `curl` WITHOUT
#      -k accepts https://127.0.0.1:8420 (the CA is in the system store); /usr/local/share/ca-certificates
#      holds the anchor; first-invite.txt holds a code and is lkup:lkup 0640 at most; the Firefox policy
#      lists the anchor; the data directory is 0750 lkup:lkup; the journal has the server's lines;
#      `lkup setup --check` runs (as `lkup` from the PATH: /usr/bin/lkup) and reports the eight states; killing
#      the server brings it back.
#   2. upgrade: the same deb again (apt treats it as a reinstall): same instance id, same CA, the data and
#      the unused invite kept, the service active.
#   3. remove: service, binary and anchor gone; config.json, lkup.db, keys, the invite and a marker kept.
#   4. reinstall: the kept data is used (same instance id), the CA trusted again.
#   5. purge: the data directory is still there.
#   With --assistant: the deb installs, /usr/bin/lkup-assistant exists, the desktop entry and icon are there.
set -euo pipefail

SERVER_DEB=""
ASSISTANT_DEB=""
EXPECTED=""
LOGS="${TMPDIR:-/tmp}/lkup-install-smoke"
while [[ $# -gt 0 ]]; do
    case "$1" in
        --server) SERVER_DEB="$2"; shift 2 ;;
        --assistant) ASSISTANT_DEB="$2"; shift 2 ;;
        --expected-version) EXPECTED="$2"; shift 2 ;;
        --logs) LOGS="$2"; shift 2 ;;
        *) echo "unknown argument: $1" >&2; exit 2 ;;
    esac
done
[[ -n "$SERVER_DEB" && -f "$SERVER_DEB" ]] || { echo "--server <deb> is required" >&2; exit 2; }
# apt takes a relative path without ./ for a package name.
SERVER_DEB="$(realpath "$SERVER_DEB")"
[[ -z "$ASSISTANT_DEB" ]] || ASSISTANT_DEB="$(realpath "$ASSISTANT_DEB")"
[[ $EUID -eq 0 ]] || { echo "run as root (sudo)" >&2; exit 2; }
[[ -d /run/systemd/system ]] || { echo "systemd is not running: this smoke needs a real machine" >&2; exit 2; }
mkdir -p "$LOGS"
DATA=/var/lib/lkup
PORT=8420
HEALTH="https://127.0.0.1:$PORT/api/health"
ANCHOR=/usr/local/share/ca-certificates/lkup-ca.crt
POLICY=/etc/firefox/policies/policies.json
STEP=""

fail() {
    echo "install smoke FAILED at [$STEP]: $*" >&2
    journalctl -u lkup -n 80 --no-pager > "$LOGS/journal-at-failure.log" 2>/dev/null || true
    echo "--- journalctl -u lkup (tail) ---" >&2
    tail -n 40 "$LOGS/journal-at-failure.log" >&2 || true
    exit 1
}
step() { STEP="$1"; echo "=== $1"; }
health_json() { curl -ksf --max-time 5 "$HEALTH"; }
field() { python3 -c 'import json,sys; print(json.load(sys.stdin)[sys.argv[1]])' "$1"; }
wait_health() {
    local _try
    for _try in $(seq 1 90); do
        if health_json >/dev/null 2>&1; then return 0; fi
        sleep 1
    done
    return 1
}

# ── 1. install ────────────────────────────────────────────────────────────────
step "1 install"
export DEBIAN_FRONTEND=noninteractive
apt-get -qq update >/dev/null
# libnss3-tools: the Chrome store step of the install (a Recommends); ufw to see the rule step run.
apt-get -qq install -y libnss3-tools ufw python3 curl >/dev/null
apt-get -qq install -y "$SERVER_DEB" 2>&1 | tee "$LOGS/install-1.log"
systemctl is-active --quiet lkup || fail "the service is not active"
systemctl is-enabled --quiet lkup || fail "the service is not enabled"
wait_health || fail "no /api/health within 90 s"
BODY="$(health_json)"
VERSION="$(field version <<<"$BODY")"
INSTANCE="$(field instance_id <<<"$BODY")"
FP="$(field fingerprint <<<"$BODY")"
echo "health: version $VERSION, instance $INSTANCE, CA $FP"
if [[ -n "$EXPECTED" ]]; then
    [[ "$VERSION" == "$EXPECTED" ]] || fail "version $VERSION, expected $EXPECTED"
fi
[[ "$(/opt/lkup/lkup --version | tr -d '[:space:]')" == "$VERSION" ]] || fail "lkup --version differs from health"
# `lkup` itself is on the PATH (the install and the docs say `sudo lkup setup`; the first Linux PC run found
# the package had put the binary at /opt/lkup/lkup only).
[[ "$(command -v lkup)" == /usr/bin/lkup ]] || fail "lkup is not on the PATH (command -v: '$(command -v lkup || true)')"
[[ "$(readlink -f /usr/bin/lkup)" == /opt/lkup/lkup ]] || fail "/usr/bin/lkup does not lead to /opt/lkup/lkup"
[[ "$(lkup --version | tr -d '[:space:]')" == "$VERSION" ]] || fail "lkup on the PATH reports another version"
# The plant CA is trusted system-wide: curl verifies the chain and the name 127.0.0.1 (in the SAN).
curl -sf --max-time 5 "$HEALTH" >/dev/null || fail "curl without -k refused the server: the CA is not trusted system-wide"
[[ -f "$ANCHOR" ]] || fail "no anchor at $ANCHOR"
grep -q 'BEGIN CERTIFICATE' "$ANCHOR" || fail "the anchor is not a PEM certificate"
python3 - "$POLICY" "$ANCHOR" <<'PY' || fail "the Firefox policy does not list the anchor"
import json, sys
policy = json.load(open(sys.argv[1]))
assert sys.argv[2] in policy["policies"]["Certificates"]["Install"], policy
PY
# The data directory and the invite: the service user's, nobody else's.
[[ "$(stat -c '%U:%G %a' "$DATA")" == "lkup:lkup 750" ]] || fail "data dir is $(stat -c '%U:%G %a' "$DATA")"
[[ -f "$DATA/first-invite.txt" ]] || fail "no first-invite.txt"
INVITE="$(tr -d '[:space:]' < "$DATA/first-invite.txt")"
[[ "$INVITE" =~ ^[A-Z2-7]{4}-[A-Z2-7]{4}$ ]] || fail "first-invite.txt holds '$INVITE'"
grep -q "First administrator invite" "$LOGS/install-1.log" || fail "the install did not print the invite"
grep -q "$INVITE" "$LOGS/install-1.log" || fail "the printed invite is not the file's"
MODE="$(stat -c '%a' "$DATA/first-invite.txt")"
[[ "$MODE" =~ ^6[04]0$ ]] || fail "first-invite.txt is mode $MODE (expected 0640 or 0600)"
[[ -f "$DATA/config.json" && -f "$DATA/lkup.db" && -f "$DATA/instance.key" && -f "$DATA/ca.key" ]] || fail "data directory incomplete"
journalctl -u lkup --no-pager > "$LOGS/journal-1.log"
grep -q "first admin invite" "$LOGS/journal-1.log" || fail "the journal has no server lines"
# ufw is installed but inactive on the runner: the rule step must say so and do nothing.
grep -q -E 'ufw: allowed|No active firewall' "$LOGS/install-1.log" || fail "the firewall step did not report"
# The eight-step checklist from the terminal, read-only: it pairs with the first invite as root.
lkup setup --check --data-dir "$DATA" > "$LOGS/setup-check.log" 2>&1 && true
grep -q "1. Server" "$LOGS/setup-check.log" || fail "lkup setup --check did not list the steps: $(cat "$LOGS/setup-check.log")"
grep -q -E "Server.*done" "$LOGS/setup-check.log" || fail "setup --check does not see the server running"
[[ ! -f "$DATA/first-invite.txt" ]] || fail "setup --check did not use the first invite"
# The service brings the server back after a kill.
PID="$(systemctl show -p MainPID --value lkup)"
kill -9 "$PID"
sleep 7
systemctl is-active --quiet lkup || fail "the service did not come back after a kill"
wait_health || fail "no health after the restart"
[[ "$(health_json | field instance_id)" == "$INSTANCE" ]] || fail "another instance after the restart"
echo "step 1 OK"

# ── 2. upgrade (reinstall of the same version) ───────────────────────────────
step "2 upgrade"
echo marker > "$DATA/smoke-marker.txt"
apt-get -qq install -y --reinstall "$SERVER_DEB" 2>&1 | tee "$LOGS/install-2.log"
systemctl is-active --quiet lkup || fail "not active after the upgrade"
wait_health || fail "no health after the upgrade"
[[ "$(health_json | field instance_id)" == "$INSTANCE" ]] || fail "the upgrade made a new instance"
[[ "$(health_json | field fingerprint)" == "$FP" ]] || fail "the upgrade changed the CA"
[[ -f "$DATA/smoke-marker.txt" ]] || fail "the data directory was touched by the upgrade"
curl -sf --max-time 5 "$HEALTH" >/dev/null || fail "trust lost after the upgrade"
[[ "$(grep -c "$ANCHOR" "$POLICY")" -eq 1 ]] || fail "the Firefox policy lists the anchor more than once"
echo "step 2 OK"

# ── 3. remove ─────────────────────────────────────────────────────────────────
step "3 remove"
apt-get -qq remove -y lkup-server 2>&1 | tee "$LOGS/remove.log"
systemctl is-active --quiet lkup && fail "the service still runs after the remove"
[[ ! -e /opt/lkup/lkup ]] || fail "the binary is still there"
[[ ! -e /usr/bin/lkup && ! -L /usr/bin/lkup ]] || fail "/usr/bin/lkup is still there after the remove"
[[ ! -e "$ANCHOR" ]] || fail "the anchor is still there after the remove"
curl -sf --max-time 3 "$HEALTH" >/dev/null 2>&1 && fail "something still answers on $PORT"
for f in config.json lkup.db instance.key ca.key ca.crt smoke-marker.txt; do
    [[ -f "$DATA/$f" ]] || fail "$f was deleted by the remove"
done
grep -q "Data directory kept" "$LOGS/remove.log" || fail "the remove did not say the data is kept"
python3 - "$POLICY" "$ANCHOR" <<'PY' || fail "the Firefox policy still lists the anchor"
import json, sys, os
if os.path.exists(sys.argv[1]):
    policy = json.load(open(sys.argv[1]))
    assert sys.argv[2] not in policy.get("policies", {}).get("Certificates", {}).get("Install", []), policy
PY
echo "step 3 OK"

# ── 4. reinstall over the kept data ───────────────────────────────────────────
step "4 reinstall"
apt-get -qq install -y "$SERVER_DEB" 2>&1 | tee "$LOGS/install-4.log"
wait_health || fail "no health after the reinstall"
[[ "$(health_json | field instance_id)" == "$INSTANCE" ]] || fail "the reinstall did not use the kept data"
curl -sf --max-time 5 "$HEALTH" >/dev/null || fail "the CA is not trusted again"
[[ "$(command -v lkup)" == /usr/bin/lkup ]] || fail "lkup is not on the PATH after the reinstall"
grep -q "No unused first invite" "$LOGS/install-4.log" || fail "a reinstall over used data must not invent an invite"
echo "step 4 OK"

# ── 5. the assistant ──────────────────────────────────────────────────────────
if [[ -n "$ASSISTANT_DEB" ]]; then
    step "5 assistant"
    apt-get -qq install -y "$ASSISTANT_DEB" 2>&1 | tee "$LOGS/install-assistant.log"
    [[ -x /usr/bin/lkup-assistant ]] || fail "no /usr/bin/lkup-assistant"
    # Tauri names the desktop file after productName.
    DESKTOP="$(compgen -G '/usr/share/applications/LineKeeper Up Assistant.desktop' | head -1 || true)"
    [[ -n "$DESKTOP" ]] || fail "no desktop entry"
    grep -q '^Name=LineKeeper Up Assistant' "$DESKTOP" || fail "desktop entry has another name: $(grep '^Name' "$DESKTOP")"
    ls /usr/share/icons/hicolor/*/apps/lkup-assistant.png >/dev/null 2>&1 || fail "no icon"
    dpkg -s lkup-assistant | grep -q '^Depends:.*lkup-server' || fail "the assistant does not depend on lkup-server"
    apt-get -qq remove -y lkup-assistant >/dev/null
    echo "step 5 OK"
fi

# ── 6. purge keeps the data ───────────────────────────────────────────────────
step "6 purge"
apt-get -qq purge -y lkup-server 2>&1 | tee "$LOGS/purge.log"
[[ -f "$DATA/lkup.db" ]] || fail "purge deleted the database"
grep -q "Data directory kept" "$LOGS/purge.log" || fail "the purge did not say the data is kept"
id lkup >/dev/null 2>&1 || fail "the purge removed the user"
echo "step 6 OK"
echo "install smoke OK (version $VERSION, instance $INSTANCE)"
