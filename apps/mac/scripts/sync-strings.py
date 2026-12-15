#!/usr/bin/env python3
"""Merges the keys the Swift compiler extracted (SWIFT_EMIT_LOC_STRINGS → *.stringsdata under build/) into
LineKeeperUp/Resources/Localizable.xcstrings: new keys are added (Spanish left empty, state "new"), keys
that vanished from the code are dropped, existing translations are kept. Xcode does this sync itself
when it builds in the IDE; xcodebuild does not, hence this script.

    scripts/sync-strings.py [build dir]      default: apps/mac/build
Exit code 1 when a key has no Spanish translation, so CI notices.
"""
import glob
import json
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
MAC = os.path.dirname(HERE)
CATALOG = os.path.join(MAC, "LineKeeperUp", "Resources", "Localizable.xcstrings")
BUILD = sys.argv[1] if len(sys.argv) > 1 else os.path.join(MAC, "build")
LANGUAGES = ["es"]

# Debug and Release each leave their own .stringsdata; take the configuration built last so a stale
# build does not resurrect keys that left the code.
by_config = {}
for path in glob.glob(os.path.join(BUILD, "**", "Objects-normal", "*", "*.stringsdata"), recursive=True):
    if "LKUpKit" in path:
        continue
    config = os.path.dirname(os.path.dirname(os.path.dirname(path)))
    by_config.setdefault(config, []).append(path)
newest = max(by_config, key=lambda c: max(os.path.getmtime(p) for p in by_config[c]), default=None)
keys = set()
for path in by_config.get(newest, []):
    with open(path) as f:
        data = json.load(f)
    for entries in (data.get("tables") or {}).values():
        for entry in entries:
            keys.add(entry["key"])
if not keys:
    sys.exit(f"no .stringsdata under {BUILD}; build the app first (xcodebuild ... build)")

catalog = json.load(open(CATALOG)) if os.path.exists(CATALOG) else {"sourceLanguage": "en", "strings": {}, "version": "1.0"}
strings = catalog.setdefault("strings", {})
added = [k for k in keys if k not in strings]
removed = [k for k in strings if k not in keys]
for k in removed:
    del strings[k]
for k in added:
    strings[k] = {}
missing = []
for k in sorted(strings):
    entry = strings[k]
    if entry.get("shouldTranslate") is False:
        continue
    locs = entry.setdefault("localizations", {})
    for lang in LANGUAGES:
        unit = locs.get(lang, {}).get("stringUnit", {})
        if unit.get("state") != "translated" or not unit.get("value"):
            missing.append((lang, k))
            locs[lang] = {"stringUnit": {"state": "new", "value": unit.get("value", "")}}
    if not locs:
        del entry["localizations"]

with open(CATALOG, "w") as f:
    json.dump(catalog, f, ensure_ascii=False, indent=2, sort_keys=True)
    f.write("\n")
print(f"{len(keys)} keys in code; added {len(added)}, removed {len(removed)}")
for k in added:
    print(f"  + {k!r}")
for k in removed:
    print(f"  - {k!r}")
if missing:
    print(f"{len(missing)} untranslated:")
    for lang, k in missing:
        print(f"  [{lang}] {k!r}")
    sys.exit(1)
