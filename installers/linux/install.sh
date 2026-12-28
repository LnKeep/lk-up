#!/bin/bash
# LineKeeper Up — systemd installer for Linux (contracts §197; plan 5.3). The tarball's installer: the
# same steps as the .deb's maintainer scripts (installers/linux/deb), for distributions without apt.
#
# Usage:
#   sudo ./install.sh --from <file-or-dir>   install, or update, from a local build (the tarball's binary)
#   sudo ./install.sh                        download the latest release (see the note on the URL below)
#   sudo ./install.sh --uninstall            stop and remove the service and the binary; keep the data
#   options: --no-trust (skip the certificate stores), --no-firewall (skip ufw/firewalld)
#
# What it does: detects the architecture, installs one binary as /opt/lkup/lkup, creates the system
# user lkup and /var/lib/lkup, installs and starts the systemd unit, waits for the server, adds the
# plant's certificate authority to the system store, Firefox's policy and the caller's Chrome database,
# opens TCP 8420 in ufw or firewalld, and prints the first administrator invite once. Run again with a
# newer binary it updates in place: the data, the certificate authority and the trust stay.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
# shellcheck source=installers/linux/install-lib.sh
source "${SCRIPT_DIR}/install-lib.sh"

SERVICE_UNIT="/etc/systemd/system/${LKUP_SERVICE}.service"
# Where a release would put the binaries. No release carries them yet: use --from with the binary of
# the tarball, or set LKUP_DOWNLOAD_URL.
DEFAULT_DOWNLOAD_BASE="https://github.com/LnKeep/lk-up/releases/latest/download"

FROM=""
UNINSTALL=0
DO_TRUST=1
DO_FIREWALL=1

usage() {
    cat <<EOF
LineKeeper Up — systemd installer

Usage:
  sudo $0 [--from <file-or-dir>] [--no-trust] [--no-firewall]
  sudo $0 --uninstall

  --from <path>   Install from a local binary (a file), or a directory that contains one named
                  'lkup', 'lkup-linux-<arch>' or 'lkup-server-bun-linux-<arch>'. Without it, the
                  installer downloads the latest release for this architecture.
  --no-trust      Do not add the certificate authority to this PC's stores (the /trust page does it).
  --no-firewall   Do not open TCP ${LKUP_PORT} in ufw or firewalld.
  --uninstall     Stop and remove the service, the binary, the trust anchor and the firewall rule.
                  The data directory (${LKUP_DATA_DIR}) and the '${LKUP_USER}' user are left in place.
  -h, --help      Show this help.
EOF
}

while [[ $# -gt 0 ]]; do
    case "$1" in
        --from)
            FROM="${2:-}"
            [[ -n "$FROM" ]] || { lkup_error "--from requires a path"; exit 2; }
            shift 2
            ;;
        --uninstall) UNINSTALL=1; shift ;;
        --no-trust) DO_TRUST=0; shift ;;
        --no-firewall) DO_FIREWALL=0; shift ;;
        -h|--help) usage; exit 0 ;;
        *) lkup_error "Unknown argument: $1 (see --help)"; exit 2 ;;
    esac
done

[[ $EUID -eq 0 ]] || { lkup_error "Run with sudo: sudo $0"; exit 2; }

if [[ "$UNINSTALL" -eq 1 ]]; then
    lkup_info "Uninstalling LineKeeper Up..."
    if lkup_has_systemd; then
        systemctl disable --now "$LKUP_SERVICE" 2>/dev/null || true
    fi
    if [[ -x "$LKUP_BIN" ]]; then
        lkup_untrust
    fi
    lkup_firewall_delete
    rm -f "$SERVICE_UNIT"
    lkup_has_systemd && systemctl daemon-reload
    lkup_unlink_cli
    rm -f "$LKUP_BIN" "${LKUP_INSTALL_DIR}/install-lib.sh"
    rmdir "$LKUP_INSTALL_DIR" 2>/dev/null || true
    lkup_success "Service, binary, trust anchor and firewall rule removed."
    lkup_warn "Data directory kept: ${LKUP_DATA_DIR}"
    lkup_warn "System user kept: ${LKUP_USER}"
    echo "  To remove them too (irreversible — the plant's database, attachments and keys):"
    echo "    sudo rm -rf ${LKUP_DATA_DIR} && sudo userdel ${LKUP_USER}"
    echo "  Chrome's own store of each person: lkup trust uninstall --user (before the binary is gone)."
    exit 0
fi

# ── 1. Architecture ───────────────────────────────────────────────────────────
lkup_info "1/7 Architecture..."
ARCH="$(uname -m)"
case "$ARCH" in
    x86_64)  ARCH_TAG="linux-x64" ;;
    aarch64) ARCH_TAG="linux-arm64" ;;
    *)       lkup_error "Unsupported architecture: ${ARCH} (need x86_64 or aarch64)"; exit 1 ;;
esac
lkup_has_systemd || { lkup_error "systemd is not running here: this installer needs it (a container? use the Docker image)"; exit 1; }
lkup_success "  ${ARCH} -> ${ARCH_TAG}, systemd present"

# ── 2. Resolve the binary ─────────────────────────────────────────────────────
lkup_info "2/7 Locating the lkup binary..."
TMP_DOWNLOAD=""
cleanup() {
    if [[ -n "$TMP_DOWNLOAD" && -f "$TMP_DOWNLOAD" ]]; then
        rm -f "$TMP_DOWNLOAD"
    fi
}
trap cleanup EXIT

resolve_source() {
    local from="$1" arch_tag="$2" candidate
    if [[ -n "$from" ]]; then
        if [[ -f "$from" ]]; then
            echo "$from"
            return
        fi
        if [[ -d "$from" ]]; then
            for candidate in "lkup" "lkup-${arch_tag}" "lkup-server-bun-${arch_tag}"; do
                if [[ -f "${from}/${candidate}" ]]; then
                    echo "${from}/${candidate}"
                    return
                fi
            done
            lkup_error "No lkup binary found in ${from} (looked for lkup, lkup-${arch_tag}, lkup-server-bun-${arch_tag})"
            exit 1
        fi
        lkup_error "--from path does not exist: ${from}"
        exit 1
    fi
    local url="${LKUP_DOWNLOAD_URL:-${DEFAULT_DOWNLOAD_BASE}/lkup-${arch_tag}}"
    lkup_info "  No --from given; downloading ${url}"
    TMP_DOWNLOAD="$(mktemp /tmp/lkup-download.XXXXXX)"
    curl -fsSL "$url" -o "$TMP_DOWNLOAD" || { lkup_error "Download failed: ${url}. Use --from with a local binary (see --help)"; exit 1; }
    echo "$TMP_DOWNLOAD"
}

SRC_BIN="$(resolve_source "$FROM" "$ARCH_TAG")"
[[ -s "$SRC_BIN" ]] || { lkup_error "Resolved binary is empty or missing: ${SRC_BIN}"; exit 1; }
lkup_success "  Binary source: ${SRC_BIN}"

UPDATING=0
if [[ -x "$LKUP_BIN" ]]; then
    UPDATING=1
    lkup_info "  An installed server exists ($("$LKUP_BIN" --version 2>/dev/null || echo '?')): updating in place"
    systemctl stop "$LKUP_SERVICE" 2>/dev/null || true
fi

# ── 3. System user and directories ────────────────────────────────────────────
lkup_info "3/7 System user and directories..."
lkup_create_user
mkdir -p "$LKUP_INSTALL_DIR"
install -o root -g root -m 0755 "$SRC_BIN" "$LKUP_BIN"
install -o root -g root -m 0644 "${SCRIPT_DIR}/install-lib.sh" "${LKUP_INSTALL_DIR}/install-lib.sh"
lkup_success "  Binary installed at ${LKUP_BIN} ($("$LKUP_BIN" --version))"
lkup_link_cli
lkup_prepare_data_dir

# ── 4. systemd service ────────────────────────────────────────────────────────
lkup_info "4/7 systemd service..."
install -o root -g root -m 0644 "${SCRIPT_DIR}/lkup.service" "$SERVICE_UNIT"
systemctl daemon-reload
systemctl enable --now "$LKUP_SERVICE"
if [[ $UPDATING -eq 1 ]]; then
    lkup_success "  Service '${LKUP_SERVICE}' restarted with the new binary"
else
    lkup_success "  Service '${LKUP_SERVICE}' enabled and started"
fi

# ── 5. Wait for the server ────────────────────────────────────────────────────
lkup_info "5/7 Waiting for the server (up to 60s)..."
READY=0
lkup_wait_server 60 && READY=1

# ── 6. Trust ──────────────────────────────────────────────────────────────────
if [[ $DO_TRUST -eq 1 && $READY -eq 1 ]]; then
    lkup_info "6/7 Trusting the plant's certificate authority on this PC..."
    lkup_trust
else
    lkup_info "6/7 Certificate authority: skipped (browsers install it from the /trust page)"
fi

# ── 7. Firewall, names, the first invite ──────────────────────────────────────
lkup_info "7/7 Firewall and names..."
if [[ $DO_FIREWALL -eq 1 ]]; then
    lkup_firewall_allow
else
    lkup_info "  Firewall: skipped"
fi
lkup_mdns_hint

lkup_print_summary
echo "  Update:    sudo $0 --from <newer binary>        Uninstall (keeps data): sudo $0 --uninstall"
echo ""
# Exit 10, as the Windows installer: installed, but the server did not answer in time.
[[ $READY -eq 1 ]] || exit 10
