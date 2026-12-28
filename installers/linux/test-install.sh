#!/usr/bin/env bash
# LineKeeper Up — checks of the Linux installer that need neither root nor systemd (contracts §197):
# the `lkup` command on the PATH. The first run on the Linux PC found that the .deb had put the binary at
# /opt/lkup/lkup only, so `sudo lkup setup` (INSTALL.md, the install's own summary) was "command not found".
#   1. build-packages.sh puts /usr/bin/lkup -> /opt/lkup/lkup into the .deb (a fake binary stands in).
#   2. install.sh's link (lkup_link_cli / lkup_unlink_cli of install-lib.sh) makes the link, replaces a stale
#      one, and removes only a symlink to our binary: a file or another link at that path is left alone.
# The real install, upgrade, remove and reinstall are installers/linux/install-smoke.sh (a disposable machine).
#
#   bash installers/linux/test-install.sh
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
command -v dpkg-deb >/dev/null || { echo "dpkg-deb is needed (apt install dpkg)" >&2; exit 2; }
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
FAILED=0
fail() { echo "FAIL: $*" >&2; FAILED=1; }
ok() { echo "ok: $*"; }

# ── 1. the .deb ───────────────────────────────────────────────────────────────
mkdir -p "$WORK/dist"
printf '#!/bin/sh\necho 0.0.0\n' > "$WORK/dist/lkup-server-bun-linux-x64"
chmod 0755 "$WORK/dist/lkup-server-bun-linux-x64"
bash "$ROOT/installers/linux/build-packages.sh" --version 0.0.0 --dist "$WORK/dist" --out "$WORK/out" --arch x64 >/dev/null
DEB="$WORK/out/lkup-server_0.0.0_amd64.deb"
[[ -f "$DEB" ]] || { echo "FAIL: build-packages.sh made no $DEB" >&2; exit 1; }
LISTING="$(dpkg-deb -c "$DEB")"
if grep -qE '^l[rwx-]{9} root/root +0 .* \./usr/bin/lkup -> /opt/lkup/lkup$' <<<"$LISTING"; then
    ok "the deb holds the symlink /usr/bin/lkup -> /opt/lkup/lkup"
else
    fail "the deb has no root-owned symlink ./usr/bin/lkup -> /opt/lkup/lkup:"$'\n'"$LISTING"
fi
if grep -qE ' \./opt/lkup/lkup$' <<<"$LISTING"; then ok "the deb holds /opt/lkup/lkup"; else fail "the deb has no /opt/lkup/lkup"; fi

# ── 2. install.sh's link ──────────────────────────────────────────────────────
run_lib() { # run_lib <function>: the library's function against paths under $WORK
    LKUP_INSTALL_QUIET=1 LKUP_BIN="$WORK/opt/lkup/lkup" LKUP_CLI_LINK="$WORK/usr/local/bin/lkup" \
        bash -c 'source "$1"; "$2"' _ "$ROOT/installers/linux/install-lib.sh" "$1" >/dev/null
}
mkdir -p "$WORK/opt/lkup"
printf '#!/bin/sh\necho 0.0.0\n' > "$WORK/opt/lkup/lkup"
chmod 0755 "$WORK/opt/lkup/lkup"
LINK="$WORK/usr/local/bin/lkup"

run_lib lkup_link_cli
if [[ -L "$LINK" && "$(readlink "$LINK")" == "$WORK/opt/lkup/lkup" && "$("$LINK")" == 0.0.0 ]]; then
    ok "lkup_link_cli makes a working link (and the missing directory)"
else
    fail "lkup_link_cli: $(ls -l "$LINK" 2>&1)"
fi

ln -sfn /nowhere "$LINK"
run_lib lkup_link_cli
if [[ "$(readlink "$LINK")" == "$WORK/opt/lkup/lkup" ]]; then ok "lkup_link_cli replaces a stale link"; else fail "a stale link stayed: $(readlink "$LINK")"; fi

run_lib lkup_unlink_cli
if [[ ! -e "$LINK" && ! -L "$LINK" ]]; then ok "lkup_unlink_cli removes our link"; else fail "our link is still there"; fi

printf 'somebody else'"'"'s file\n' > "$LINK"
run_lib lkup_unlink_cli
if [[ -f "$LINK" && "$(cat "$LINK")" == "somebody else's file" ]]; then
    ok "lkup_unlink_cli leaves a regular file alone"
else
    fail "a foreign file was removed or changed"
fi

rm -f "$LINK"
ln -s /usr/bin/true "$LINK"
run_lib lkup_unlink_cli
if [[ -L "$LINK" && "$(readlink "$LINK")" == /usr/bin/true ]]; then ok "lkup_unlink_cli leaves another link alone"; else fail "a foreign link was removed"; fi

if [[ $FAILED -eq 0 ]]; then echo "installer checks OK"; else echo "installer checks FAILED" >&2; exit 1; fi
