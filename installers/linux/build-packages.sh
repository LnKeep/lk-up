#!/usr/bin/env bash
# LineKeeper Up — the Linux packages (contracts §197): lkup-server_<v>_<amd64|arm64>.deb (dpkg-deb, no
# Rust) and lkup-linux-<arch>.tar.gz (the binary, install.sh, the library, the unit, a README) from the
# server binaries `bun build --compile` produced. Runs on any Linux with dpkg-deb (dpkg is enough; no
# root, no fakeroot: the archive's owners are set by tar and dpkg-deb --root-owner-group).
#
#   installers/linux/build-packages.sh [--version <v>] [--dist <dir>] [--out <dir>] [--arch x64|arm64]...
#
# --dist   where the binaries are (apps/server/dist by default): lkup-server-bun-linux-<arch>
# --out    where the packages go (installers/out/linux by default)
# --arch   one or both; by default every binary found in --dist
# The assistant's deb is Tauri's own: `bun run --filter @lkup/linux tauri build --bundles deb`.
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
LINUX_DIR="$ROOT/installers/linux"
VERSION="$(tr -d '[:space:]' < "$ROOT/VERSION")"
DIST="$ROOT/apps/server/dist"
OUT="$ROOT/installers/out/linux"
ARCHES=()

while [[ $# -gt 0 ]]; do
    case "$1" in
        --version) VERSION="$2"; shift 2 ;;
        --dist) DIST="$2"; shift 2 ;;
        --out) OUT="$2"; shift 2 ;;
        --arch) ARCHES+=("$2"); shift 2 ;;
        -h|--help) sed -n '2,13p' "$0"; exit 0 ;;
        *) echo "unknown argument: $1" >&2; exit 2 ;;
    esac
done
[[ "$VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$ ]] || { echo "invalid version: $VERSION" >&2; exit 2; }
command -v dpkg-deb >/dev/null || { echo "dpkg-deb is needed (apt install dpkg)" >&2; exit 1; }
if [[ ${#ARCHES[@]} -eq 0 ]]; then
    for a in x64 arm64; do [[ -f "$DIST/lkup-server-bun-linux-$a" ]] && ARCHES+=("$a"); done
fi
[[ ${#ARCHES[@]} -gt 0 ]] || { echo "no lkup-server-bun-linux-{x64,arm64} in $DIST" >&2; exit 1; }
mkdir -p "$OUT"

deb_arch() { case "$1" in x64) echo amd64 ;; arm64) echo arm64 ;; *) echo "bad arch $1" >&2; exit 2 ;; esac; }

for arch in "${ARCHES[@]}"; do
    bin="$DIST/lkup-server-bun-linux-$arch"
    [[ -f "$bin" ]] || { echo "missing $bin" >&2; exit 1; }
    debarch="$(deb_arch "$arch")"
    work="$(mktemp -d)"
    trap 'rm -rf "$work"' EXIT

    # ── the .deb ──────────────────────────────────────────────────────────────
    pkg="$work/lkup-server"
    install -D -m 0755 "$bin" "$pkg/opt/lkup/lkup"
    # `lkup` on the PATH (`sudo lkup setup`, `lkup trust install --user`): dpkg owns the link, so a remove takes it away.
    mkdir -p "$pkg/usr/bin"
    ln -s /opt/lkup/lkup "$pkg/usr/bin/lkup"
    install -D -m 0644 "$LINUX_DIR/install-lib.sh" "$pkg/opt/lkup/install-lib.sh"
    install -D -m 0644 "$LINUX_DIR/lkup.service" "$pkg/usr/lib/systemd/system/lkup.service"
    install -D -m 0644 "$ROOT/CHANGELOG.md" "$pkg/usr/share/doc/lkup-server/CHANGELOG.md"
    install -D -m 0644 "$LINUX_DIR/README.txt" "$pkg/usr/share/doc/lkup-server/README"
    # Apache-2.0, as in the LICENSE of the public repository; Debian and Ubuntu ship the full text.
    cat > "$pkg/usr/share/doc/lkup-server/copyright" <<EOF
LineKeeper Up $VERSION
Copyright 2026 LineKeeper LLC

Licensed under the Apache License, Version 2.0. On Debian and Ubuntu the full text is in
/usr/share/common-licenses/Apache-2.0.
Source: https://github.com/LnKeep/lk-up
EOF
    mkdir -p "$pkg/DEBIAN"
    size_kb="$(du -sk --apparent-size "$pkg" | cut -f1)"
    sed -e "s/@VERSION@/$VERSION/" -e "s/@ARCH@/$debarch/" -e "s/@SIZE@/$size_kb/" \
        "$LINUX_DIR/deb/control.in" > "$pkg/DEBIAN/control"
    for script in postinst prerm postrm; do
        install -m 0755 "$LINUX_DIR/deb/$script" "$pkg/DEBIAN/$script"
    done
    deb="$OUT/lkup-server_${VERSION}_${debarch}.deb"
    dpkg-deb --root-owner-group --build "$pkg" "$deb" >/dev/null
    echo "built $deb"

    # ── the tarball ───────────────────────────────────────────────────────────
    tarname="lkup-linux-$arch"
    tdir="$work/$tarname"
    mkdir -p "$tdir"
    install -m 0755 "$bin" "$tdir/lkup"
    install -m 0755 "$LINUX_DIR/install.sh" "$tdir/install.sh"
    install -m 0644 "$LINUX_DIR/install-lib.sh" "$tdir/install-lib.sh"
    install -m 0644 "$LINUX_DIR/lkup.service" "$tdir/lkup.service"
    install -m 0644 "$LINUX_DIR/README.txt" "$tdir/README.txt"
    tar -C "$work" --owner=0 --group=0 --numeric-owner -czf "$OUT/$tarname.tar.gz" "$tarname"
    echo "built $OUT/$tarname.tar.gz"
    rm -rf "$work"
    trap - EXIT
done
(cd "$OUT" && sha256sum lkup-server_*.deb lkup-linux-*.tar.gz > SHA256SUMS)
echo "checksums in $OUT/SHA256SUMS"
