#!/usr/bin/env bash
# Gives the server inside a helper app its own ICU library, so the binary imports nothing from the
# system's /usr/lib/libicucore.A.dylib (contracts §191; App Review guideline 2.5.1: Apple counts the ICU
# functions outside the SDK's headers as non-public, and Bun's JavaScriptCore imports about 170 of them).
#
#   scripts/own-icu.sh <helper .app>
#
# What it does to <helper>/Contents/MacOS/<executable>:
#   1. lists the names it imports from libicucore;
#   2. links <helper>/Contents/Frameworks/liblkup-icu.dylib from ICU's static libraries, exporting exactly
#      those functions under new names (the first letter `u` becomes `L`: ubrk_open -> Lbrk_open);
#   3. points the executable at that library and renames its imports the same way (rename-imports.ts);
#   4. checks that nothing is imported from libicucore any more and that the server still answers `version`.
# The caller signs the library and the helper afterwards (this script leaves an ad hoc signature).
#
# Environment:
#   LKUP_ICU_LIB [$(brew --prefix icu4c@78)/lib]: a folder with libicuuc.a, libicui18n.a, libicudata.a,
#     arm64, built with ICU's usual versioned names (u_charType_78). LICENSE next to lib/ is copied in.
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
HELPER="${1:?usage: own-icu.sh <helper .app>}"
EXE="$HELPER/Contents/MacOS/$(/usr/libexec/PlistBuddy -c 'Print :CFBundleExecutable' "$HELPER/Contents/Info.plist")"
[[ -f "$EXE" ]] || { echo "own-icu: no executable at $EXE" >&2; exit 1; }

ICU_LIB="${LKUP_ICU_LIB:-}"
if [[ -z "$ICU_LIB" ]]; then
  command -v brew >/dev/null || { echo "own-icu: set LKUP_ICU_LIB (no Homebrew to find icu4c@78)" >&2; exit 1; }
  ICU_LIB="$(brew --prefix icu4c@78)/lib"
fi
for lib in libicuuc.a libicui18n.a libicudata.a; do
  [[ -f "$ICU_LIB/$lib" ]] || { echo "own-icu: $ICU_LIB/$lib is missing (brew install icu4c@78)" >&2; exit 1; }
done

WORK="$(mktemp -d)"; trap 'rm -rf "$WORK"' EXIT
SYSTEM_ICU=/usr/lib/libicucore.A.dylib
OWN_NAME=liblkup-icu.dylib

# 1. What the server imports from the system library.
nm -m -u "$EXE" | awk '/\(from libicucore\)/ { print $(NF-2) }' | sed 's/^_//' | sort -u > "$WORK/names"
COUNT="$(wc -l < "$WORK/names" | tr -d ' ')"
[[ "$COUNT" -gt 0 ]] || { echo "own-icu: $EXE imports nothing from libicucore (already done, or a different Bun?)" >&2; exit 1; }
if grep -qv '^u' "$WORK/names"; then
  echo "own-icu: an imported ICU name does not start with u:" >&2; grep -v '^u' "$WORK/names" >&2; exit 1
fi

# 2. The library: ICU's own functions under the new names, nothing else exported.
SUFFIX="$(nm -g "$ICU_LIB/libicuuc.a" 2>/dev/null | awk '$2 == "T" && $3 ~ /^_u_charType_[0-9]+$/ { sub(/^_u_charType/, "", $3); found = $3 } END { print found }')"
[[ -n "$SUFFIX" ]] || { echo "own-icu: cannot read ICU's version suffix from $ICU_LIB/libicuuc.a" >&2; exit 1; }
nm -g "$ICU_LIB/libicuuc.a" "$ICU_LIB/libicui18n.a" 2>/dev/null | awk '$2 == "T" { print $3 }' | sort -u > "$WORK/have"
: > "$WORK/aliases"; : > "$WORK/exports"; : > "$WORK/pairs"
while read -r name; do
  new="L${name#u}"
  grep -qx "_${name}${SUFFIX}" "$WORK/have" || { echo "own-icu: ICU$SUFFIX has no $name" >&2; exit 1; }
  echo "_${name}${SUFFIX} _${new}" >> "$WORK/aliases"
  echo "_${new}" >> "$WORK/exports"
  echo "${name} ${new}" >> "$WORK/pairs"
done < "$WORK/names"

mkdir -p "$HELPER/Contents/Frameworks"
OWN="$HELPER/Contents/Frameworks/$OWN_NAME"
# The static libraries may be built for a newer macOS than the app's minimum: they only need libc and
# the oldest part of libc++ (mutex, call_once, the C++ ABI), checked below.
xcrun clang++ -arch arm64 -mmacosx-version-min=14.0 -dynamiclib -o "$OWN" \
  -Wl,-force_load,"$ICU_LIB/libicuuc.a" -Wl,-force_load,"$ICU_LIB/libicui18n.a" "$ICU_LIB/libicudata.a" \
  -Wl,-alias_list,"$WORK/aliases" -Wl,-exported_symbols_list,"$WORK/exports" \
  -install_name "@executable_path/../Frameworks/$OWN_NAME" -Wl,-dead_strip -Wl,-w
if otool -L "$OWN" | tail -n +3 | grep -qvE '/usr/lib/(libc\+\+\.1|libSystem\.B)\.dylib'; then
  echo "own-icu: the library links something besides libc++ and libSystem:" >&2; otool -L "$OWN" >&2; exit 1
fi
if [[ -f "$ICU_LIB/../LICENSE" ]]; then
  mkdir -p "$HELPER/Contents/Resources"
  cp "$ICU_LIB/../LICENSE" "$HELPER/Contents/Resources/ICU-LICENSE.txt"
fi

# 3. The server: the library's path, then the names.
codesign --remove-signature "$EXE"
install_name_tool -change "$SYSTEM_ICU" "@executable_path/../Frameworks/$OWN_NAME" "$EXE"
bun "$HERE/rename-imports.ts" "$EXE" "$WORK/pairs"

# 4. Proof.
LEFT="$(nm -m -u "$EXE" | grep -c '(from libicucore)' || true)"
MOVED="$(nm -m -u "$EXE" | grep -c '(from liblkup-icu)' || true)"
OLD_NAMES="$(nm -u "$EXE" | grep -cE '^_u[a-z0-9]*_' || true)"
if [[ "$LEFT" != 0 || "$MOVED" != "$COUNT" || "$OLD_NAMES" != 0 ]] || otool -L "$EXE" | grep -q "$SYSTEM_ICU"; then
  echo "own-icu: after the change: $LEFT imports from libicucore, $MOVED of $COUNT from $OWN_NAME, $OLD_NAMES old names" >&2
  exit 1
fi
codesign --force --sign - "$OWN" 2>/dev/null
codesign --force --sign - "$EXE" 2>/dev/null
"$EXE" version >/dev/null || { echo "own-icu: the server does not start with its own ICU" >&2; exit 1; }
echo "own-icu: $COUNT ICU functions now come from $OWN_NAME (ICU${SUFFIX#_}, $(($(stat -f %z "$OWN") / 1048576)) MB)"
