#!/usr/bin/env bash
# Wraps a built .app into dist/LineKeeperUp-<version>.dmg with an Applications symlink. With a
# Developer ID signature and LKUP_MAC_NOTARY_KEY_ID, LKUP_MAC_NOTARY_ISSUER_ID and
# LKUP_MAC_NOTARY_KEY_PATH (.p8) set, the app is notarized and stapled first (so a plant Mac without
# internet can open it), then the image is signed, notarized and stapled too; otherwise the image is
# named "-unsigned". Apple usually answers in minutes; the first submission of a team took 50.
#
#   scripts/dmg.sh dist/LineKeeperUp.app
set -euo pipefail
APP="${1:?usage: dmg.sh <path to LineKeeperUp.app>}"
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
MAC="$(cd "$HERE/.." && pwd)"
REPO="$(cd "$MAC/../.." && pwd)"
VERSION="$(tr -d '[:space:]' < "$REPO/VERSION")"
DIST="$MAC/dist"
STAGE="$(mktemp -d "${TMPDIR:-/tmp}/lkup-dmg.XXXXXX")"
trap 'rm -rf "$STAGE"' EXIT

# Captured first: grep -q closing the pipe while codesign still writes would fail the pipeline under
# pipefail and call a Developer ID build "unsigned".
SIGNATURE="$(codesign --display --verbose=2 "$APP" 2>&1 || true)"
SUFFIX=""
SIGNED=0
IDENTITY="${LKUP_MAC_SIGNING_IDENTITY:-}"
if grep -q "Authority=Developer ID Application" <<<"$SIGNATURE"; then
  SIGNED=1
  [[ -n "$IDENTITY" ]] || IDENTITY="$(sed -n 's/^Authority=\(Developer ID Application: .*\)$/\1/p' <<<"$SIGNATURE" | head -1)"
else
  SUFFIX="-unsigned"
fi
NOTARIZE=0
if [[ $SIGNED -eq 1 && -n "${LKUP_MAC_NOTARY_KEY_ID:-}" && -n "${LKUP_MAC_NOTARY_ISSUER_ID:-}" && -n "${LKUP_MAC_NOTARY_KEY_PATH:-}" ]]; then
  NOTARIZE=1
fi
DMG="$DIST/LineKeeperUp-$VERSION$SUFFIX.dmg"

# Submits one file, waits, and fails with Apple's log when the answer is not "Accepted".
notarize() {
  local file="$1" result id status
  echo "== notarizing $(basename "$file")"
  result="$(xcrun notarytool submit "$file" --key "$LKUP_MAC_NOTARY_KEY_PATH" --key-id "$LKUP_MAC_NOTARY_KEY_ID" \
    --issuer "$LKUP_MAC_NOTARY_ISSUER_ID" --wait --output-format json)"
  id="$(python3 -c 'import json,sys; print(json.load(sys.stdin).get("id",""))' <<<"$result")"
  status="$(python3 -c 'import json,sys; print(json.load(sys.stdin).get("status",""))' <<<"$result")"
  echo "   submission $id: $status"
  if [[ "$status" != "Accepted" ]]; then
    xcrun notarytool log "$id" --key "$LKUP_MAC_NOTARY_KEY_PATH" --key-id "$LKUP_MAC_NOTARY_KEY_ID" \
      --issuer "$LKUP_MAC_NOTARY_ISSUER_ID" || true
    echo "notarization of $(basename "$file") failed: $status" >&2
    exit 1
  fi
}

if [[ $NOTARIZE -eq 1 ]]; then
  # The app first, as a zip (what notarytool accepts), then the ticket is stapled into the bundle.
  ZIP="$STAGE/LineKeeperUp.zip"
  ditto -c -k --keepParent "$APP" "$ZIP"
  notarize "$ZIP"
  xcrun stapler staple "$APP"
fi

mkdir -p "$STAGE/image"
cp -R "$APP" "$STAGE/image/"
ln -s /Applications "$STAGE/image/Applications"
rm -f "$DMG"
hdiutil create -volname "LineKeeper Up $VERSION" -srcfolder "$STAGE/image" -ov -format UDZO "$DMG" >/dev/null
echo "dmg: $DMG"

if [[ $SIGNED -eq 1 ]]; then
  codesign --force --timestamp --sign "$IDENTITY" "$DMG"
  echo "dmg signed"
fi
if [[ $NOTARIZE -eq 1 ]]; then
  notarize "$DMG"
  xcrun stapler staple "$DMG"
  echo "notarized and stapled: app and dmg"
elif [[ $SIGNED -eq 1 ]]; then
  echo "signed but not notarized (LKUP_MAC_NOTARY_* not set)"
fi
