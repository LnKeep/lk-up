#!/usr/bin/env bash
# tools/demo-vps.sh — put a LineKeeper Up demo server on a fresh Ubuntu VPS, for App Review and the
# site (docs/APP_STORE_SUBMISSION.md §5). Fictional data only: the plant servers of customers are
# never exposed to the internet (docs/REMOTE_ACCESS.md); this one is, on purpose, and holds the
# demo plant.
#
#   tools/demo-vps.sh <host-or-ip> <public-name> <data-dir>
#
#   host-or-ip   root@<ip> works on a fresh VPS (SSH key already on it)
#   public-name  the DNS name the reviewer types, e.g. demo.linekeeper.net (an A record → the VPS)
#   data-dir     a data directory prepared here (LKUP_DEMO=1 start, admin password set): it is
#                copied to /var/lib/lkup; the leaf certificate is reissued there for the new names,
#                the CA (what phones pin) stays
#
# What it does on the VPS: ufw (22, 443), installers/linux/install.sh --from the linux-x64 server
# binary of this checkout (user lkup, /opt/lkup, systemd unit), a drop-in that sets port 443 (with
# CAP_NET_BIND_SERVICE), 0.0.0.0 and LKUP_EXTRA_SANS=<public-name>, then starts the service and
# checks /api/health locally and through the public name. Re-running it updates the binary and the
# drop-in and leaves the data in place (pass "-" as data-dir to skip the copy).
set -euo pipefail
[[ $# -eq 3 ]] || { sed -n '2,20p' "$0"; exit 2; }
HOST="$1"; NAME="$2"; DATA="$3"
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
BIN="$ROOT/apps/server/dist/lkup-server-bun-linux-x64"
[[ -x "$BIN" ]] || { echo "no $BIN — build it: bun run build:web && bun apps/server/scripts/build.ts --target bun-linux-x64" >&2; exit 1; }
SSH=(ssh -o StrictHostKeyChecking=accept-new "$HOST")

echo "→ copying the server binary and the installer"
"${SSH[@]}" "mkdir -p /root/lkup-install"
scp -q "$BIN" "$ROOT/installers/linux/install.sh" "$ROOT/installers/linux/lkup.service" "$HOST:/root/lkup-install/"

echo "→ firewall, installer, drop-in"
"${SSH[@]}" bash -s "$NAME" <<'REMOTE'
set -euo pipefail
NAME="$1"
export DEBIAN_FRONTEND=noninteractive
apt-get -qq update && apt-get -qq install -y ufw rsync >/dev/null
ufw --force reset >/dev/null; ufw default deny incoming >/dev/null; ufw default allow outgoing >/dev/null
ufw allow 22/tcp >/dev/null; ufw allow 443/tcp >/dev/null; ufw --force enable >/dev/null
cd /root/lkup-install && chmod +x install.sh && ./install.sh --from ./lkup-server-bun-linux-x64
mkdir -p /etc/systemd/system/lkup.service.d
cat > /etc/systemd/system/lkup.service.d/demo.conf <<EOF
[Service]
Environment=LKUP_PORT=443
Environment=LKUP_HOST=0.0.0.0
Environment=LKUP_EXTRA_SANS=${NAME}
AmbientCapabilities=CAP_NET_BIND_SERVICE
EOF
systemctl daemon-reload
systemctl stop lkup || true
REMOTE

if [[ "$DATA" != "-" ]]; then
  [[ -f "$DATA/lkup.db" || -n "$(ls -A "$DATA" 2>/dev/null)" ]] || { echo "data-dir $DATA is empty" >&2; exit 1; }
  echo "→ copying the prepared data directory"
  rsync -a --delete -e "ssh -o StrictHostKeyChecking=accept-new" "$DATA/" "$HOST:/var/lib/lkup/"
  "${SSH[@]}" "chown -R lkup:lkup /var/lib/lkup && chmod 700 /var/lib/lkup"
fi

echo "→ starting"
"${SSH[@]}" bash -s <<'REMOTE'
set -euo pipefail
systemctl enable --now lkup >/dev/null
sleep 6
systemctl --no-pager --lines=12 status lkup || true
echo "--- health (local):"; curl -sk https://127.0.0.1/api/health | head -c 300; echo
REMOTE
echo "--- health (public name):"
curl -sk --max-time 15 "https://$NAME/api/health" | head -c 300 || echo "not reachable yet (DNS?)"
echo
echo "fingerprint shown by the app on first connect = the CA in /api/health above (sha256:…)"
