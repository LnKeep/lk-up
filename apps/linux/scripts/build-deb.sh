#!/usr/bin/env bash
# The LineKeeper Up Assistant's .deb (contracts §197): `tauri build --bundles deb` with the version of
# the repo VERSION file (tauri.conf.json carries a placeholder; the one source of the version is
# VERSION, CLAUDE.md), then the file renamed to lkup-assistant_<version>_<arch>.deb beside the
# server's packages and its package renamed to `lkup-assistant` (Tauri takes the name from productName:
# `line-keeper-up-assistant`), the name the server package, the docs and `apt remove` use; a PC that has
# the old name gets it replaced. Needs Rust, the webkit2gtk 4.1 and appindicator development packages
# (.github/workflows/linux-installer.yml lists them) and `bun install`.
#
#   apps/linux/scripts/build-deb.sh [--out <dir>]      (default installers/out/linux)
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
ROOT="$(cd "$HERE/../.." && pwd)"
VERSION="$(tr -d '[:space:]' < "$ROOT/VERSION")"
OUT="$ROOT/installers/out/linux"
while [[ $# -gt 0 ]]; do
    case "$1" in
        --out) OUT="$2"; shift 2 ;;
        -h|--help) sed -n '2,9p' "$0"; exit 0 ;;
        *) echo "unknown argument: $1" >&2; exit 2 ;;
    esac
done
cd "$HERE"
bun run tauri build --bundles deb --config "{\"version\":\"$VERSION\"}"
built="$(ls -t src-tauri/target/release/bundle/deb/*.deb | head -1)"
[[ -f "$built" ]] || { echo "no .deb was built" >&2; exit 1; }
arch="$(dpkg-deb -f "$built" Architecture)"
mkdir -p "$OUT"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
dpkg-deb -R "$built" "$work/pkg"
old="$(dpkg-deb -f "$built" Package)"
sed -i -e 's/^Package: .*/Package: lkup-assistant/' \
    -e 's/^Maintainer: .*/Maintainer: LineKeeper Up <hello@linekeeper.net>/' "$work/pkg/DEBIAN/control"
if [[ "$old" != lkup-assistant ]]; then
    sed -i "/^Depends: /a Conflicts: $old\nReplaces: $old" "$work/pkg/DEBIAN/control"
fi
rm -f "$OUT/lkup-assistant_${VERSION}_${arch}.deb"
dpkg-deb --root-owner-group -b "$work/pkg" "$OUT/lkup-assistant_${VERSION}_${arch}.deb" >/dev/null
echo "built $OUT/lkup-assistant_${VERSION}_${arch}.deb (Package: $(dpkg-deb -f "$OUT/lkup-assistant_${VERSION}_${arch}.deb" Package))"
