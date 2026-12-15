#!/bin/sh
# Xcode "Embed server binaries" phase: copy apps/mac/server/* (filled by scripts/bundle-server.sh) into
# Contents/Resources/server/, and the background item's plist (apps/mac/LaunchAgents/) into
# Contents/Library/LaunchAgents/, where SMAppService looks for it. Missing binaries are a warning, not
# an error: CI builds the app without them and the app shows "no server binary" on the welcome screen.
set -eu
AGENTS_SRC="$SRCROOT/LaunchAgents"
AGENTS_DST="$TARGET_BUILD_DIR/$CONTENTS_FOLDER_PATH/Library/LaunchAgents"
rm -rf "$AGENTS_DST"
mkdir -p "$AGENTS_DST"
cp "$AGENTS_SRC"/*.plist "$AGENTS_DST/"
echo "background item: $(ls "$AGENTS_DST" | tr '\n' ' ')"
SRC="$SRCROOT/server"
DST="$TARGET_BUILD_DIR/$UNLOCALIZED_RESOURCES_FOLDER_PATH/server"
rm -rf "$DST"
mkdir -p "$DST"
if [ -d "$SRC" ] && ls "$SRC"/lkup-server-bun-darwin-* >/dev/null 2>&1; then
  cp "$SRC"/lkup-server-bun-darwin-* "$DST/"
  [ -f "$SRC/VERSION" ] && cp "$SRC/VERSION" "$DST/VERSION"
  chmod 755 "$DST"/lkup-server-bun-darwin-*
  echo "embedded: $(ls "$DST" | tr '\n' ' ')"
else
  echo "warning: no server binaries in $SRC (run scripts/bundle-server.sh after 'bun run build')"
fi
