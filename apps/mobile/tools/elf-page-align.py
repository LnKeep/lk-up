#!/usr/bin/env python3
"""Check the native libraries of an .aab or .apk for 16 KB page alignment (Google Play, apps targeting
Android 15+): every PT_LOAD segment of every 64-bit .so must have p_align >= 0x4000.

Usage: python3 apps/mobile/tools/elf-page-align.py <app-release.aab | app.apk>
Exit 1 when a 64-bit library (arm64-v8a, x86_64) is only 4 KB aligned; 32-bit ABIs are reported but do not fail.
No dependency beyond the standard library (no bundletool download needed).
"""
import struct
import sys
import zipfile

if len(sys.argv) != 2:
    sys.exit(__doc__)

bad = 0
with zipfile.ZipFile(sys.argv[1]) as z:
    names = sorted(n for n in z.namelist() if n.endswith(".so") and "/lib/" in "/" + n)
    if not names:
        print("no native libraries")
    for name in names:
        d = z.read(name)
        if d[:4] != b"\x7fELF":
            print("??  %s is not an ELF file" % name)
            continue
        is64 = d[4] == 2
        e = "<" if d[5] == 1 else ">"
        if is64:
            phoff = struct.unpack(e + "Q", d[0x20:0x28])[0]
            phentsize, phnum = struct.unpack(e + "HH", d[0x36:0x3A])
        else:
            phoff = struct.unpack(e + "I", d[0x1C:0x20])[0]
            phentsize, phnum = struct.unpack(e + "HH", d[0x2A:0x2E])
        aligns = []
        for i in range(phnum):
            o = phoff + i * phentsize
            ptype = struct.unpack(e + "I", d[o : o + 4])[0]
            if ptype != 1:  # PT_LOAD
                continue
            align = struct.unpack(e + "Q", d[o + 48 : o + 56])[0] if is64 else struct.unpack(e + "I", d[o + 28 : o + 32])[0]
            aligns.append(align)
        ok = all(a >= 0x4000 for a in aligns)
        abi64 = "/arm64-v8a/" in name or "/x86_64/" in name
        if not ok and abi64:
            bad += 1
        print("%s %s %s" % ("OK " if ok else ("BAD" if abi64 else "bad(32-bit, ignored)"), name, [hex(a) for a in aligns]))
print("16 KB page alignment: %s" % ("OK" if bad == 0 else "%d 64-bit librar%s only 4 KB aligned" % (bad, "y" if bad == 1 else "ies")))
sys.exit(1 if bad else 0)
