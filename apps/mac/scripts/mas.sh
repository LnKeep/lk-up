#!/usr/bin/env bash
# Builds the Mac App Store flavor of LineKeeper Up (docs/MAC_APP_STORE_SUBMISSION.md §9): the same app,
# sandboxed, with the server as the executable of a helper app (the sandbox runs a bare binary only
# inside a bundle with an Info.plist), the data in an App Group container, Apple silicon only.
#
#   scripts/mas.sh test    # Developer ID signature, own bundle identifiers: runs on this Mac next to
#                          # an installed app, never touching its label, data or keychain item
#   scripts/mas.sh store   # Apple Distribution + Mac App Store profiles, a signed installer package
#   scripts/mas.sh store --upload    # ... and App Store Connect (altool, the API key in ~/.lkup)
#
# Environment (defaults in brackets):
#   MAS_TEST_WRITE_DIR: (test only) a folder the app may write to, for autopilot output
#   MAS_TEST_SUFFIX [test]: the identifiers of a test build, a second suffix = a second isolated install
#   MAS_VERSION [apps/mac "1.0" store marketing version]  MAS_BUILD [1] must go up on every upload
#   MAS_SERVER_BINARY [apps/server/dist/lkup-server-bun-darwin-arm64], must match the repo VERSION
#   MAS_TEAM [VZ69PZ34B9]   MAS_PROFILES [~/.lkup/profiles] (app.provisionprofile, helper.provisionprofile)
#   MAS_APP_IDENTITY / MAS_INSTALLER_IDENTITY / MAS_TEST_IDENTITY: certificate names (defaults below)
#   MAS_API_KEY / MAS_API_ISSUER: altool credentials for --upload
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
MAC="$(cd "$HERE/.." && pwd)"
REPO="$(cd "$MAC/../.." && pwd)"
MODE="${1:-}"; shift || true
UPLOAD=0
for arg in "$@"; do
  case "$arg" in
    --upload) UPLOAD=1 ;;
    *) echo "unknown argument: $arg" >&2; exit 2 ;;
  esac
done
case "$MODE" in test|store) ;; *) echo "usage: mas.sh test|store [--upload]" >&2; exit 2 ;; esac

if [[ -z "${DEVELOPER_DIR:-}" && -d /Applications/Xcode.app/Contents/Developer ]]; then
  export DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer
fi

TEAM="${MAS_TEAM:-VZ69PZ34B9}"
REPO_VERSION="$(tr -d '[:space:]' < "$REPO/VERSION")"
VERSION="${MAS_VERSION:-1.0}"
BUILD="${MAS_BUILD:-1}"
SERVER_BIN="${MAS_SERVER_BINARY:-$REPO/apps/server/dist/lkup-server-bun-darwin-arm64}"
OUT="$MAC/dist/mas-$MODE"
DERIVED="$MAC/build/mas-$MODE"

if [[ "$MODE" == store ]]; then
  BUNDLE_ID="net.linekeeper.up.mac"
  GROUP="$TEAM.net.linekeeper.up"
  SIGN_IDENTITY="${MAS_APP_IDENTITY:-Apple Distribution: Oleksandr Makarov ($TEAM)}"
  INSTALLER_IDENTITY="${MAS_INSTALLER_IDENTITY:-3rd Party Mac Developer Installer: Oleksandr Makarov ($TEAM)}"
  PROFILES="${MAS_PROFILES:-$HOME/.lkup/profiles}"
else
  # A test build never shares a bundle identifier, launchd label or group container with the real app.
  SUFFIX="${MAS_TEST_SUFFIX:-test}"
  BUNDLE_ID="net.linekeeper.up.mac.$SUFFIX"
  GROUP="$TEAM.net.linekeeper.up.$SUFFIX"
  SIGN_IDENTITY="${MAS_TEST_IDENTITY:-Developer ID Application: Oleksandr Makarov ($TEAM)}"
fi
HELPER_ID="$BUNDLE_ID.server"

[[ -f "$SERVER_BIN" ]] || { echo "no server binary at $SERVER_BIN (bun run build:web && bun run build:server -- --target bun-darwin-arm64)" >&2; exit 1; }
SERVER_VERSION="$("$SERVER_BIN" version 2>/dev/null | tr -d '[:space:]' || true)"
if [[ -n "$SERVER_VERSION" && "$SERVER_VERSION" != "$REPO_VERSION" && -z "${MAS_ALLOW_STALE_SERVER:-}" ]]; then
  echo "the server binary is v$SERVER_VERSION, the repository is v$REPO_VERSION: rebuild it, or set MAS_ALLOW_STALE_SERVER=1" >&2
  exit 1
fi
if ! grep -aq "LKUP_APP_GROUP" "$SERVER_BIN"; then
  echo "the server binary does not know LKUP_APP_GROUP (contracts §111): rebuild it from this branch" >&2
  exit 1
fi

echo "== xcodebuild Release (app v$VERSION build $BUILD, arm64, $MODE)"
rm -rf "$OUT"; mkdir -p "$OUT"
xcodebuild \
  -project "$MAC/LineKeeperUp.xcodeproj" \
  -scheme LineKeeperUp \
  -configuration Release \
  -derivedDataPath "$DERIVED" \
  -destination 'generic/platform=macOS' \
  ARCHS=arm64 ONLY_ACTIVE_ARCH=NO \
  MARKETING_VERSION="$VERSION" \
  CURRENT_PROJECT_VERSION="$BUILD" \
  CODE_SIGN_IDENTITY="-" \
  CODE_SIGNING_ALLOWED=YES \
  build -quiet
APP="$OUT/LineKeeperUp.app"
ditto "$DERIVED/Build/Products/Release/LineKeeperUp.app" "$APP"

echo "== assembling the bundle"
# The disk-image build's server copies and agents do not belong here.
rm -rf "$APP/Contents/Resources/server" "$APP/Contents/Library/LaunchAgents"
mkdir -p "$APP/Contents/Library/LaunchAgents"

HELPER="$APP/Contents/Library/Helpers/LKUpServer.app"
mkdir -p "$HELPER/Contents/MacOS" "$HELPER/Contents/Resources"
cp "$SERVER_BIN" "$HELPER/Contents/MacOS/LKUpServer"
chmod 755 "$HELPER/Contents/MacOS/LKUpServer"
printf '%s\n' "$REPO_VERSION" > "$HELPER/Contents/Resources/VERSION"
cat > "$HELPER/Contents/Info.plist" <<PL
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>$HELPER_ID</string>
<key>CFBundleName</key><string>LineKeeper Up Server</string>
<key>CFBundleExecutable</key><string>LKUpServer</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>CFBundleVersion</key><string>$BUILD</string>
<key>CFBundleShortVersionString</key><string>$VERSION</string>
<key>CFBundleInfoDictionaryVersion</key><string>6.0</string>
<key>LSMinimumSystemVersion</key><string>14.0</string>
<key>LSUIElement</key><true/>
</dict></plist>
PL

# The server gets its own ICU library and imports nothing from the system's libicucore (contracts §191,
# App Review guideline 2.5.1). MAS_SYSTEM_ICU=1 skips it, to compare.
if [[ -z "${MAS_SYSTEM_ICU:-}" ]]; then
  echo "== the server's own ICU"
  bash "$HERE/own-icu.sh" "$HELPER"
fi

# The server's background item: static, so the group is an environment variable and the port comes from
# <group container>/server.json (contracts §111).
cat > "$APP/Contents/Library/LaunchAgents/$HELPER_ID.plist" <<PL
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>$HELPER_ID</string>
<key>BundleProgram</key><string>Contents/Library/Helpers/LKUpServer.app/Contents/MacOS/LKUpServer</string>
<key>EnvironmentVariables</key><dict><key>LKUP_APP_GROUP</key><string>$GROUP</string></dict>
<key>RunAtLoad</key><true/>
<key>KeepAlive</key><true/>
<key>ProcessType</key><string>Standard</string>
</dict></plist>
PL
# The hourly backup copier: the app's own executable, so it runs in the app's sandbox with its bookmark.
sed "s/net\.linekeeper\.up\.mac\.backup/$BUNDLE_ID.backup/g" "$MAC/LaunchAgents/net.linekeeper.up.mac.backup.plist" \
  > "$APP/Contents/Library/LaunchAgents/$BUNDLE_ID.backup.plist"

P="$APP/Contents/Info.plist"
PB=/usr/libexec/PlistBuddy
"$PB" -c "Set :CFBundleIdentifier $BUNDLE_ID" "$P"
"$PB" -c "Set :LSApplicationCategoryType public.app-category.business" "$P"
"$PB" -c "Add :LKUpDistribution string appStore" "$P"
"$PB" -c "Add :LKUpAppGroup string $GROUP" "$P"
# Apple silicon only: the helper carries the arm64 server (Bun has no universal binary), and the app is
# built arm64 above, so App Store Connect offers it to Apple silicon Macs only.

echo "== entitlements and signing ($SIGN_IDENTITY)"
ENT="$OUT/entitlements"; mkdir -p "$ENT"
IDENT_APP=""; IDENT_HELPER=""
if [[ "$MODE" == store ]]; then
  IDENT_APP="<key>com.apple.application-identifier</key><string>$TEAM.$BUNDLE_ID</string><key>com.apple.developer.team-identifier</key><string>$TEAM</string>"
  IDENT_HELPER="<key>com.apple.application-identifier</key><string>$TEAM.$HELPER_ID</string><key>com.apple.developer.team-identifier</key><string>$TEAM</string>"
fi
# A test build only: a folder the sandbox lets the app write to, so the autopilot's screenshots and logs
# reach a shell (which cannot read the container). Never in a store build.
TEST_EXTRA=""
if [[ "$MODE" == test && -n "${MAS_TEST_WRITE_DIR:-}" ]]; then
  mkdir -p "$MAS_TEST_WRITE_DIR"
  TEST_EXTRA="<key>com.apple.security.temporary-exception.files.absolute-path.read-write</key><array><string>${MAS_TEST_WRITE_DIR%/}/</string></array>"
fi
cat > "$ENT/app.entitlements" <<PL
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
$IDENT_APP
<key>com.apple.security.app-sandbox</key><true/>
<key>com.apple.security.network.client</key><true/>
<key>com.apple.security.application-groups</key><array><string>$GROUP</string></array>
<key>com.apple.security.files.user-selected.read-write</key><true/>
<key>com.apple.security.files.bookmarks.app-scope</key><true/>
$TEST_EXTRA
</dict></plist>
PL
cat > "$ENT/helper.entitlements" <<PL
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
$IDENT_HELPER
<key>com.apple.security.app-sandbox</key><true/>
<key>com.apple.security.network.server</key><true/>
<key>com.apple.security.network.client</key><true/>
<key>com.apple.security.application-groups</key><array><string>$GROUP</string></array>
<key>com.apple.security.cs.allow-jit</key><true/>
<key>com.apple.security.cs.allow-unsigned-executable-memory</key><true/>
<key>com.apple.security.cs.disable-library-validation</key><true/>
</dict></plist>
PL
if [[ "$MODE" == store ]]; then
  cp "$PROFILES/helper.provisionprofile" "$HELPER/Contents/embedded.provisionprofile"
  cp "$PROFILES/app.provisionprofile" "$APP/Contents/embedded.provisionprofile"
fi
# Everything in the bundle must be readable by every user (ITMS-90255).
chmod -R u+rwX,go+rX "$APP"
if [[ -f "$HELPER/Contents/Frameworks/liblkup-icu.dylib" ]]; then
  codesign --force --timestamp --options runtime --sign "$SIGN_IDENTITY" "$HELPER/Contents/Frameworks/liblkup-icu.dylib"
fi
codesign --force --timestamp --options runtime --sign "$SIGN_IDENTITY" --entitlements "$ENT/helper.entitlements" "$HELPER"
codesign --force --timestamp --options runtime --sign "$SIGN_IDENTITY" --entitlements "$ENT/app.entitlements" "$APP"
codesign --verify --deep --strict --verbose=2 "$APP"
echo "app: $APP"

if [[ "$MODE" == test ]]; then
  echo "test build ready: run it with LKUP_MAC_AUTOPILOT=… (README, «Mac App Store build»)"
  exit 0
fi

echo "== installer package"
PKG="$OUT/LineKeeperUp-$VERSION-$BUILD.pkg"
productbuild --component "$APP" /Applications --sign "$INSTALLER_IDENTITY" "$PKG"
KEY="${MAS_API_KEY:-TVLDCZ5938}"
ISSUER="${MAS_API_ISSUER:-0e5406c3-3e1c-490d-bfc4-9ffc8f3a8bba}"
echo "== validating with App Store Connect"
mkdir -p "$HOME/.appstoreconnect/private_keys"
[[ -e "$HOME/.appstoreconnect/private_keys/AuthKey_$KEY.p8" ]] || ln -s "$HOME/.lkup/AuthKey_$KEY.p8" "$HOME/.appstoreconnect/private_keys/AuthKey_$KEY.p8"
xcrun altool --validate-app -f "$PKG" -t macos --apiKey "$KEY" --apiIssuer "$ISSUER"
if [[ $UPLOAD -eq 1 ]]; then
  echo "== uploading to App Store Connect"
  xcrun altool --upload-app -f "$PKG" -t macos --apiKey "$KEY" --apiIssuer "$ISSUER"
else
  echo "validated; add --upload to send $PKG"
fi
