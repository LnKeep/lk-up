#!/usr/bin/env python3
"""Carry translations over after a merge of the lingui catalogs.

When two branches both add strings, `messages.po` conflicts. The recipe (docs/STATUS.md, Gotchas):
take main's side of both catalogs, run `bun run --cwd apps/web i18n:extract` (it adds the other
branch's ids with empty translations), then run this with the other branch's catalog as SOURCE:

    python3 tools/po-carry.py <branch es/messages.po> apps/web/src/locales/es/messages.po

Every live entry of TARGET whose msgstr is empty gets the msgstr of the SOURCE entry with the same
(msgctxt, msgid). Obsolete (#~) entries are left alone. Run `i18n:extract` once more afterwards to
normalise the file. Plural and select messages are single ICU strings in lingui catalogs, so they
carry over like any other.
"""

import sys


def entries(path):
    out, cur = [], []
    for line in open(path, encoding="utf-8").read().split("\n"):
        if line.strip() == "":
            if cur:
                out.append(cur)
                cur = []
        else:
            cur.append(line)
    if cur:
        out.append(cur)
    return out


def field(lines, key):
    parts, collecting, found = [], False, None
    for raw in lines:
        line = raw[3:] if raw.startswith("#~ ") else raw
        if line.startswith(key + " "):
            collecting, parts = True, [line[len(key) + 1 :]]
        elif collecting and line.startswith('"'):
            parts.append(line)
        elif collecting:
            found, collecting = parts, False
    if collecting:
        found = parts
    if found is None:
        return None
    return "".join(eval(p) for p in found)  # PO strings are C-escaped like Python literals


def key_of(lines):
    return (field(lines, "msgctxt"), field(lines, "msgid"))


def obsolete(lines):
    return any(line.startswith("#~ msgid") for line in lines)


def quote(text):
    return '"' + text.replace("\\", "\\\\").replace('"', '\\"').replace("\n", "\\n") + '"'


def main(source_path, target_path):
    source = {}
    for e in entries(source_path):
        k, v = key_of(e), field(e, "msgstr")
        if k[1] and v and not obsolete(e):
            source.setdefault(k, v)

    filled, missing, out = 0, [], []
    for e in entries(target_path):
        k, v = key_of(e), field(e, "msgstr")
        if k[1] and not obsolete(e) and not v:
            if k in source:
                new, skip = [], False
                for line in e:
                    if line.startswith("msgstr "):
                        new.append("msgstr " + quote(source[k]))
                        skip = True
                    elif skip and line.startswith('"'):
                        continue
                    else:
                        skip = False
                        new.append(line)
                e = new
                filled += 1
            else:
                missing.append(k[1])
        out.append(e)
    with open(target_path, "w", encoding="utf-8") as f:
        f.write("\n\n".join("\n".join(e) for e in out) + "\n")
    print(f"filled {filled}, still empty {len(missing)}")
    for m in missing[:40]:
        print("  empty:", m)


if __name__ == "__main__":
    if len(sys.argv) != 3:
        sys.exit(__doc__)
    main(sys.argv[1], sys.argv[2])
