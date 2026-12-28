# shellcheck shell=bash
# LineKeeper Up — the install steps shared by install.sh (the tarball) and the .deb's maintainer
# scripts (contracts §197). Sourced, never run: every function takes what it needs as arguments or
# from the LKUP_* variables below and prints what it did. Nothing here reads the data directory's
# secrets except the first invite, which the install prints once (the server wrote it 0640 lkup:lkup).
#
# Variables a caller may set before sourcing (the defaults are the layout of §52 / §197):
#   LKUP_INSTALL_DIR  /opt/lkup          LKUP_BIN   $LKUP_INSTALL_DIR/lkup
#   LKUP_DATA_DIR     /var/lib/lkup      LKUP_USER  lkup
#   LKUP_SERVICE      lkup               LKUP_PORT  8420
#   LKUP_INSTALL_QUIET  1 = no colours (apt's output)

LKUP_INSTALL_DIR="${LKUP_INSTALL_DIR:-/opt/lkup}"
LKUP_BIN="${LKUP_BIN:-${LKUP_INSTALL_DIR}/lkup}"
LKUP_DATA_DIR="${LKUP_DATA_DIR:-/var/lib/lkup}"
LKUP_USER="${LKUP_USER:-lkup}"
LKUP_SERVICE="${LKUP_SERVICE:-lkup}"
LKUP_PORT="${LKUP_PORT:-8420}"
# The `lkup` command on the PATH, for `sudo lkup setup` and the commands the install prints. The deb ships
# /usr/bin/lkup itself (build-packages.sh); install.sh makes this link for the tarball.
LKUP_CLI_LINK="${LKUP_CLI_LINK:-/usr/local/bin/lkup}"
# Where `lkup trust install` puts the CA on Debian/Ubuntu and on Fedora/RHEL (tools/cli, trust.ts).
LKUP_ANCHOR_DEBIAN="/usr/local/share/ca-certificates/lkup-ca.crt"
LKUP_ANCHOR_RHEL="/etc/pki/ca-trust/source/anchors/lkup-ca.crt"

if [[ "${LKUP_INSTALL_QUIET:-0}" == 1 || ! -t 1 ]]; then
    _R=""; _G=""; _Y=""; _B=""; _N=""
else
    _R='\033[0;31m'; _G='\033[0;32m'; _Y='\033[1;33m'; _B='\033[0;34m'; _N='\033[0m'
fi
lkup_info()    { echo -e "${_B}→${_N} $*"; }
lkup_success() { echo -e "${_G}✓${_N} $*"; }
lkup_warn()    { echo -e "${_Y}⚠${_N} $*"; }
lkup_error()   { echo -e "${_R}✗${_N} $*" >&2; }

# Is systemd the init of this machine (not a chroot, not a container without it)?
lkup_has_systemd() { [[ -d /run/systemd/system ]]; }

# The system user and group the service runs as; nothing to do when they exist.
lkup_create_user() {
    if id "$LKUP_USER" &>/dev/null; then
        lkup_success "  System user '${LKUP_USER}' already exists"
        return 0
    fi
    if command -v adduser >/dev/null 2>&1; then
        adduser --system --group --no-create-home --home "$LKUP_DATA_DIR" --shell /usr/sbin/nologin "$LKUP_USER" >/dev/null
    else
        useradd --system --no-create-home --shell /usr/sbin/nologin --user-group "$LKUP_USER"
    fi
    lkup_success "  Created system user/group '${LKUP_USER}'"
}

# Puts `lkup` on the PATH: a symlink to the installed binary (install.sh; the deb ships its own).
lkup_link_cli() {
    mkdir -p "$(dirname "$LKUP_CLI_LINK")"
    ln -sfn "$LKUP_BIN" "$LKUP_CLI_LINK"
    lkup_success "  Command: ${LKUP_CLI_LINK} -> ${LKUP_BIN}"
}

# Removes that link, and only that: a symlink to our binary. A file or a link somebody else put at the
# same path is left alone.
lkup_unlink_cli() {
    if [[ -L "$LKUP_CLI_LINK" && "$(readlink "$LKUP_CLI_LINK")" == "$LKUP_BIN" ]]; then
        rm -f "$LKUP_CLI_LINK"
    fi
}

# The data directory: 0750, owned by the service user. An existing one is left as it is (an update),
# only the owner is set again in case a restore by root left files behind.
lkup_prepare_data_dir() {
    local existed=0
    [[ -d "$LKUP_DATA_DIR" ]] && existed=1
    mkdir -p "$LKUP_DATA_DIR"
    chown "${LKUP_USER}:${LKUP_USER}" "$LKUP_DATA_DIR"
    chmod 0750 "$LKUP_DATA_DIR"
    if [[ $existed -eq 1 ]]; then
        # Files a `sudo lkup backup` / `restore-keys` created are handed back by those commands; this
        # is the safety net for anything else (an rsync as root), the database included.
        chown -R "${LKUP_USER}:${LKUP_USER}" "$LKUP_DATA_DIR"
        lkup_success "  Data directory kept: ${LKUP_DATA_DIR} (an update: the plant's data stays)"
    else
        lkup_success "  Data directory ready: ${LKUP_DATA_DIR} (0750, ${LKUP_USER}:${LKUP_USER})"
    fi
}

# Waits up to $1 seconds (60 by default) for the server to answer /api/health and for ca.crt to exist.
# `lkup status` is the binary itself asking the server; it exits 0 only on a healthy answer.
# Returns 1 when it did not come up in time (the caller says what to look at).
lkup_wait_server() {
    local limit="${1:-60}" i
    for ((i = 0; i < limit; i++)); do
        if "$LKUP_BIN" status --url "https://127.0.0.1:${LKUP_PORT}" >/dev/null 2>&1 \
            && [[ -f "${LKUP_DATA_DIR}/ca.crt" ]]; then
            lkup_success "  Server answered on https://127.0.0.1:${LKUP_PORT} after ${i}s"
            return 0
        fi
        sleep 1
    done
    lkup_warn "  Server did not answer within ${limit}s — check: journalctl -u ${LKUP_SERVICE} -n 50"
    return 1
}

# The plant CA into the system trust store and the Firefox policy (`lkup trust install`, root), then
# into the NSS database of the person who ran sudo (Chrome, Chromium, Brave, Edge on Linux) when
# `certutil` (libnss3-tools) is installed. Never fatal: the /trust page is the fallback.
lkup_trust() {
    if ! "$LKUP_BIN" trust install --data-dir "$LKUP_DATA_DIR"; then
        lkup_warn "  The certificate authority was not added to the system store; browsers install it from the /trust page"
        return 0
    fi
    local person="${SUDO_USER:-}" anchor=""
    [[ -f "$LKUP_ANCHOR_DEBIAN" ]] && anchor="$LKUP_ANCHOR_DEBIAN"
    [[ -z "$anchor" && -f "$LKUP_ANCHOR_RHEL" ]] && anchor="$LKUP_ANCHOR_RHEL"
    if [[ -n "$person" && "$person" != "root" && -n "$anchor" ]] && command -v certutil >/dev/null 2>&1; then
        if runuser -u "$person" -- "$LKUP_BIN" trust install --user --from "$anchor"; then
            lkup_success "  Chrome and Chromium of ${person} trust the server (NSS database)"
        else
            lkup_warn "  Could not add the certificate to ${person}'s NSS database; see the /trust page"
        fi
    elif [[ -n "$person" && "$person" != "root" ]]; then
        lkup_info "  Chrome/Chromium: install libnss3-tools and run: lkup trust install --user --from ${anchor:-$LKUP_ANCHOR_DEBIAN}"
    fi
}

# Removes what lkup_trust added (an uninstall). The person's NSS database is left alone: the
# uninstaller runs as root and cannot tell whose it is beyond SUDO_USER; `lkup trust uninstall --user`
# is printed for them.
lkup_untrust() {
    "$LKUP_BIN" trust uninstall --data-dir "$LKUP_DATA_DIR" || lkup_warn "  The certificate authority could not be removed from the system store"
}

# TCP $LKUP_PORT inbound, as the Windows installer's firewall rule: through ufw when it is active,
# through firewalld when it runs; no firewall, nothing to do.
lkup_firewall_allow() {
    if command -v ufw >/dev/null 2>&1 && ufw status 2>/dev/null | grep -q '^Status: active'; then
        ufw allow "${LKUP_PORT}/tcp" comment 'LineKeeper Up' >/dev/null && lkup_success "  ufw: allowed ${LKUP_PORT}/tcp"
    elif command -v firewall-cmd >/dev/null 2>&1 && firewall-cmd --state >/dev/null 2>&1; then
        firewall-cmd --permanent --add-port="${LKUP_PORT}/tcp" >/dev/null && firewall-cmd --reload >/dev/null \
            && lkup_success "  firewalld: opened ${LKUP_PORT}/tcp"
    else
        lkup_info "  No active firewall found (ufw, firewalld): nothing to open"
    fi
}

lkup_firewall_delete() {
    if command -v ufw >/dev/null 2>&1 && ufw status 2>/dev/null | grep -q '^Status: active'; then
        ufw --force delete allow "${LKUP_PORT}/tcp" >/dev/null 2>&1 && lkup_success "  ufw: rule for ${LKUP_PORT}/tcp removed"
    elif command -v firewall-cmd >/dev/null 2>&1 && firewall-cmd --state >/dev/null 2>&1; then
        firewall-cmd --permanent --remove-port="${LKUP_PORT}/tcp" >/dev/null 2>&1 && firewall-cmd --reload >/dev/null 2>&1 \
            && lkup_success "  firewalld: port ${LKUP_PORT}/tcp closed"
    fi
}

# `<hostname>.local` is in the certificate (§51); whether phones can resolve it depends on avahi.
lkup_mdns_hint() {
    if lkup_has_systemd && systemctl is-active --quiet avahi-daemon 2>/dev/null; then
        lkup_success "  avahi-daemon runs: phones can reach https://$(hostname -s 2>/dev/null || hostname).local:${LKUP_PORT}/"
    else
        lkup_info "  avahi-daemon is not running: install it for the .local name (apt install avahi-daemon); the LAN address always works"
    fi
}

# The one-time first administrator invite, printed once; the file disappears when it is used.
lkup_print_first_invite() {
    local file="${LKUP_DATA_DIR}/first-invite.txt" code=""
    if [[ -f "$file" ]]; then
        code="$(tr -d '[:space:]' < "$file")"
    fi
    echo ""
    if [[ -n "$code" ]]; then
        echo "  First administrator invite:  ${code}"
        echo "  (one use; also in ${file} until it is used — root only)"
    else
        echo "  No unused first invite: the administrator already signed in."
    fi
}

lkup_print_summary() {
    local host
    host="$(hostname -s 2>/dev/null || hostname)"
    echo ""
    echo "═══════════════════════════════════════════════════════"
    echo -e "${_G}  LineKeeper Up installed${_N}"
    echo "═══════════════════════════════════════════════════════"
    lkup_print_first_invite
    echo ""
    echo "  Next:   sudo lkup setup                       (the eight-step setup in this terminal)"
    echo "          or the LineKeeper Up Assistant from the app menu (lkup-assistant package)"
    echo "          or open https://127.0.0.1:${LKUP_PORT}/sign-in and type the invite"
    echo "  Phones: https://${host}.local:${LKUP_PORT}/ or the LAN address; the plant QR is under Settings → Server"
    echo "  Health: https://127.0.0.1:${LKUP_PORT}/api/health      Data: ${LKUP_DATA_DIR}"
    echo "  Logs:   sudo journalctl -u ${LKUP_SERVICE} -f        Service: sudo systemctl status ${LKUP_SERVICE}"
    echo ""
}
