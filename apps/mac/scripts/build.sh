#!/usr/bin/env bash
# Builds apps/mac/dist/LineKeeperUp.app (Release). Signs with a Developer ID when
# LKUP_MAC_SIGNING_IDENTITY is set, ad hoc otherwise (the server binaries inside are signed first, then
# the app). Pass --dmg to also produce dist/LineKeeperUp-<version>.dmg (scripts/dmg.sh).
#
#   bun run --filter @lkup/mac build            # == scripts/build.sh
#   scripts/build.sh --dmg
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
MAC="$(cd "$HERE/.." && pwd)"
REPO="$(cd "$MAC/../.." && pwd)"
VERSION="$(tr -d '[:space:]' < "$REPO/VERSION")"
DIST="$MAC/dist"
DERIVED="$MAC/build"
WANT_DMG=0
for arg in "$@"; do
  case "$arg" in
    --dmg) WANT_DMG=1 ;;
    *) echo "unknown argument: $arg" >&2; exit 2 ;;
  esac
done

# Xcode, not the Command Line Tools: xcodebuild needs the full toolchain.
if [[ -z "${DEVELOPER_DIR:-}" && -d /Applications/Xcode.app/Contents/Developer ]]; then
  export DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer
fi

if ! ls "$MAC/server"/lkup-server-bun-darwin-* >/dev/null 2>&1; then
  echo "== bundling server binaries"
  "$HERE/bundle-server.sh"
fi
# A leftover apps/mac/server/ from an older build would ship an old server inside a new app, and the app
# installs what it carries: on 2026-09-26 a local build put server 0.4.0 under a 0.6.1 installation.
BUNDLED="$(tr -d '[:space:]' < "$MAC/server/VERSION" 2>/dev/null || true)"
if [[ -n "$BUNDLED" && "$BUNDLED" != "$VERSION" && -z "${LKUP_MAC_ALLOW_STALE_SERVER:-}" ]]; then
  echo "apps/mac/server holds server v$BUNDLED, the repository is v$VERSION." >&2
  echo "Rebuild it: bun run build:web && bun run build:server -- --target bun-darwin-arm64 --target bun-darwin-x64 && scripts/bundle-server.sh" >&2
  echo "(or set LKUP_MAC_ALLOW_STALE_SERVER=1 to build with the old one on purpose)" >&2
  exit 1
fi

IDENTITY="${LKUP_MAC_SIGNING_IDENTITY:--}"
echo "== xcodebuild Release (v$VERSION, identity: $IDENTITY)"
rm -rf "$DIST/LineKeeperUp.app"
mkdir -p "$DIST"
xcodebuild \
  -project "$MAC/LineKeeperUp.xcodeproj" \
  -scheme LineKeeperUp \
  -configuration Release \
  -derivedDataPath "$DERIVED" \
  -destination 'generic/platform=macOS' \
  MARKETING_VERSION="$VERSION" \
  CURRENT_PROJECT_VERSION="${LKUP_MAC_BUILD_NUMBER:-1}" \
  CODE_SIGN_IDENTITY="-" \
  CODE_SIGNING_ALLOWED=YES \
  build ${XCODEBUILD_QUIET:+-quiet}
APP_BUILT="$DERIVED/Build/Products/Release/LineKeeperUp.app"
[[ -d "$APP_BUILT" ]] || { echo "build produced no app at $APP_BUILT" >&2; exit 1; }
cp -R "$APP_BUILT" "$DIST/LineKeeperUp.app"
APP="$DIST/LineKeeperUp.app"

echo "== signing"
if [[ "$IDENTITY" == "-" ]]; then
  # Ad hoc: the server binaries keep the ad-hoc signature from bundle-server.sh; sign the app itself.
  codesign --force --sign - --options runtime --entitlements "$MAC/LineKeeperUp/LineKeeperUp.entitlements" "$APP"
  echo "ad-hoc signed (Finder: right-click → Open on first launch)"
else
  # Developer ID: inside out — every server binary with its hardened-runtime exceptions, then the app.
  for bin in "$APP"/Contents/Resources/server/lkup-server-bun-darwin-*; do
    [[ -f "$bin" ]] || continue
    codesign --force --timestamp --options runtime --sign "$IDENTITY" \
      --entitlements "$HERE/server.entitlements" "$bin"
  done
  codesign --force --timestamp --options runtime --sign "$IDENTITY" \
    --entitlements "$MAC/LineKeeperUp/LineKeeperUp.entitlements" "$APP"
  codesign --verify --deep --strict --verbose=2 "$APP"
fi
# Captured, not piped into head: a Developer ID signature prints more lines than an ad-hoc one, head
# would close the pipe early and, with pipefail, the script would stop before the dmg (exit 141).
SIGNATURE="$(codesign --display --verbose=1 "$APP" 2>&1)"
printf '%s\n' "$SIGNATURE" | sed -n 1,3p
echo "app: $APP"

if [[ $WANT_DMG -eq 1 ]]; then
  "$HERE/dmg.sh" "$APP"
fi
