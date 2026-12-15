#!/usr/bin/env bash
# Copies the two darwin server binaries and the repo VERSION into apps/mac/server/, where the Xcode
# "Embed server binaries" phase picks them up. Run `bun run build` (web + server) first, or pass a
# directory that holds lkup-server-bun-darwin-{arm64,x64} (a CI artifact download).
#
#   scripts/bundle-server.sh [<dir with binaries>]      default: ../server/dist
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
MAC="$(cd "$HERE/.." && pwd)"
REPO="$(cd "$MAC/../.." && pwd)"
SRC="${1:-$REPO/apps/server/dist}"
DST="$MAC/server"

found=0
mkdir -p "$DST"
rm -f "$DST"/lkup-server-bun-darwin-* "$DST/VERSION"
for arch in arm64 x64; do
  f="$SRC/lkup-server-bun-darwin-$arch"
  if [[ -f "$f" ]]; then
    cp "$f" "$DST/"
    chmod 755 "$DST/lkup-server-bun-darwin-$arch"
    # Bun's rewritten Mach-O signature does not validate; make sure the copy is at least ad-hoc signed.
    if ! codesign --verify "$DST/lkup-server-bun-darwin-$arch" >/dev/null 2>&1; then
      codesign --remove-signature "$DST/lkup-server-bun-darwin-$arch" >/dev/null 2>&1 || true
      codesign --sign - --force "$DST/lkup-server-bun-darwin-$arch"
    fi
    found=$((found + 1))
  else
    echo "warning: $f not found" >&2
  fi
done
[[ $found -gt 0 ]] || { echo "no darwin binaries in $SRC — run 'bun run build' first" >&2; exit 1; }
tr -d '[:space:]' < "$REPO/VERSION" > "$DST/VERSION"
echo "bundled $found binar$([[ $found -eq 1 ]] && echo y || echo ies) v$(cat "$DST/VERSION") into $DST"
