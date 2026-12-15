#!/bin/bash
# LineKeeper Up — systemd installer for Linux (plan 5.3).
#
# Usage:
#   sudo ./install.sh --from <file-or-dir>   install/update from a local build
#   sudo ./install.sh                        download the latest release (see note below)
#   sudo ./install.sh --uninstall            remove the service and binary, keep data
#
# This follows the same shape as lk-on/install.sh (LineKeeper device
# installer): detect the architecture, install a single binary and a
# systemd unit, create a dedicated system user, and never touch the data
# directory on an uninstall.
set -euo pipefail

R='\033[0;31m'; G='\033[0;32m'; Y='\033[1;33m'; B='\033[0;34m'; N='\033[0m'
info()    { echo -e "${B}→${N} $*"; }
success() { echo -e "${G}✓${N} $*"; }
warn()    { echo -e "${Y}⚠${N} $*"; }
error()   { echo -e "${R}✗${N} $*"; exit 1; }

INSTALL_DIR="/opt/lkup"
BIN_PATH="${INSTALL_DIR}/lkup"
DATA_DIR="/var/lib/lkup"
SERVICE_NAME="lkup"
SERVICE_UNIT="/etc/systemd/system/${SERVICE_NAME}.service"
SERVICE_USER="lkup"
# Placeholder: there is no public release channel yet (the repo is private —
# CLAUDE.md — and no "dist" repository exists, unlike
# lk-on/release_update.py's linekeeper-dist). CI (track A) fills this in
# once the release workflow exists; override with LKUP_DOWNLOAD_URL meanwhile.
DEFAULT_DOWNLOAD_BASE="https://github.com/zritel17/linekeeper-up-dist/releases/latest/download"

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"

FROM=""
UNINSTALL=0

usage() {
    cat <<EOF
LineKeeper Up — systemd installer

Usage:
  sudo $0 [--from <file-or-dir>]
  sudo $0 --uninstall

  --from <path>   Install from a local binary (a file), or a directory that
                  contains one named 'lkup', 'lkup-linux-<arch>' or
                  'lkup-server-bun-linux-<arch>'. Without it, the installer
                  downloads the latest release for this architecture.
  --uninstall     Stop and remove the service and the binary. The data
                  directory (${DATA_DIR}) and the '${SERVICE_USER}' system
                  user are left in place.
  -h, --help      Show this help.
EOF
}

while [[ $# -gt 0 ]]; do
    case "$1" in
        --from)
            FROM="${2:-}"
            [[ -n "$FROM" ]] || error "--from requires a path"
            shift 2
            ;;
        --uninstall)
            UNINSTALL=1
            shift
            ;;
        -h|--help)
            usage
            exit 0
            ;;
        *)
            error "Unknown argument: $1 (see --help)"
            ;;
    esac
done

[[ $EUID -eq 0 ]] || error "Run with sudo: sudo $0"

if [[ "$UNINSTALL" -eq 1 ]]; then
    info "Uninstalling LineKeeper Up..."
    systemctl disable --now "$SERVICE_NAME" 2>/dev/null || true
    rm -f "$SERVICE_UNIT"
    systemctl daemon-reload
    rm -f "$BIN_PATH"
    rmdir "$INSTALL_DIR" 2>/dev/null || true
    success "Service and binary removed."
    warn "Data directory kept: ${DATA_DIR}"
    warn "System user kept: ${SERVICE_USER}"
    echo "  To remove them too (irreversible):"
    echo "    sudo rm -rf ${DATA_DIR} && sudo userdel ${SERVICE_USER}"
    exit 0
fi

# ── 1. Architecture ───────────────────────────────────────────────────────────
info "1/5 Architecture..."
ARCH="$(uname -m)"
case "$ARCH" in
    x86_64)  ARCH_TAG="linux-x64" ;;
    aarch64) ARCH_TAG="linux-arm64" ;;
    *)       error "Unsupported architecture: ${ARCH} (need x86_64 or aarch64)" ;;
esac
success "  ${ARCH} -> ${ARCH_TAG}"

# ── 2. Resolve the binary ─────────────────────────────────────────────────────
info "2/5 Locating the lkup binary..."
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
            error "No lkup binary found in ${from} (looked for lkup, lkup-${arch_tag}, lkup-server-bun-${arch_tag})"
        fi
        error "--from path does not exist: ${from}"
    fi

    local url="${LKUP_DOWNLOAD_URL:-${DEFAULT_DOWNLOAD_BASE}/lkup-${arch_tag}}"
    info "  No --from given; downloading ${url}"
    TMP_DOWNLOAD="$(mktemp /tmp/lkup-download.XXXXXX)"
    curl -fsSL "$url" -o "$TMP_DOWNLOAD" || error "Download failed: ${url}"
    echo "$TMP_DOWNLOAD"
}

SRC_BIN="$(resolve_source "$FROM" "$ARCH_TAG")"
[[ -s "$SRC_BIN" ]] || error "Resolved binary is empty or missing: ${SRC_BIN}"
success "  Binary source: ${SRC_BIN}"

# ── 3. System user and directories ────────────────────────────────────────────
info "3/5 System user and directories..."
if ! id "$SERVICE_USER" &>/dev/null; then
    useradd --system --no-create-home --shell /usr/sbin/nologin --user-group "$SERVICE_USER"
    success "  Created system user/group '${SERVICE_USER}'"
else
    success "  System user '${SERVICE_USER}' already exists"
fi

mkdir -p "$INSTALL_DIR"
install -o root -g root -m 0755 "$SRC_BIN" "$BIN_PATH"
success "  Binary installed at ${BIN_PATH}"

mkdir -p "$DATA_DIR"
chown "${SERVICE_USER}:${SERVICE_USER}" "$DATA_DIR"
chmod 0750 "$DATA_DIR"
success "  Data directory ready: ${DATA_DIR} (0750, owned by ${SERVICE_USER}:${SERVICE_USER})"

# ── 4. systemd service ────────────────────────────────────────────────────────
info "4/5 systemd service..."
install -o root -g root -m 0644 "${SCRIPT_DIR}/lkup.service" "$SERVICE_UNIT"
systemctl daemon-reload
systemctl enable --now "$SERVICE_NAME"
success "  Service '${SERVICE_NAME}' enabled and started"

# ── 5. Wait for the server ────────────────────────────────────────────────────
info "5/5 Waiting for the server (up to 20s)..."
READY=0
for _ in $(seq 1 20); do
    if curl -sk -o /dev/null "https://127.0.0.1:8420/api/health" 2>/dev/null; then
        READY=1
        break
    fi
    sleep 1
done
if [[ "$READY" -eq 1 ]]; then
    success "  Server responded"
else
    warn "  Server did not respond in 20s — check: sudo journalctl -u ${SERVICE_NAME} -n 50"
fi

echo ""
echo "═══════════════════════════════════════════════════════"
echo -e "${G}  LineKeeper Up installed${N}"
echo "═══════════════════════════════════════════════════════"
echo ""
echo -e "  Health:    ${B}https://127.0.0.1:8420/api/health${N}"
echo "             (self-signed local CA — use curl -k, or trust it: see the /trust page)"
echo -e "  Data dir:  ${B}${DATA_DIR}${N}"
echo ""
echo "  Service management:"
echo "    sudo systemctl status ${SERVICE_NAME}"
echo "    sudo journalctl -u ${SERVICE_NAME} -f"
echo ""
echo "  Uninstall (keeps data): sudo $0 --uninstall"
echo ""
