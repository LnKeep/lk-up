#!/usr/bin/env bun
// Renames imported symbols inside a thin 64-bit Mach-O executable, in place (contracts §191).
//
//   bun rename-imports.ts <binary> <names file>
//
// The names file has one `old new` pair per line, without the leading underscore; both names of a pair
// have the same length, so no offset in the file moves. A name is replaced only inside the two tables
// that hold import names: the chained fixups (LC_DYLD_CHAINED_FIXUPS) and the string table of
// LC_SYMTAB. Every name must be found exactly once in each table; anything else fails and leaves the
// file untouched. Run it on an unsigned binary (`codesign --remove-signature`) and sign afterwards.
import { readFileSync, writeFileSync } from "node:fs";

const MH_MAGIC_64 = 0xfeedfacf;
const LC_SYMTAB = 0x2;
const LC_DYLD_CHAINED_FIXUPS = 0x80000034;

function fail(message: string): never {
  console.error(`rename-imports: ${message}`);
  process.exit(1);
}

const [binaryPath, namesPath] = process.argv.slice(2);
if (!binaryPath || !namesPath) fail("usage: rename-imports.ts <binary> <names file>");

const pairs = readFileSync(namesPath, "utf8")
  .split("\n")
  .map((line) => line.trim())
  .filter(Boolean)
  .map((line) => {
    const [from, to] = line.split(/\s+/);
    if (!from || !to || from.length !== to.length || from === to) fail(`bad pair: ${line}`);
    return { from, to };
  });
if (pairs.length === 0) fail("no names");

const file = readFileSync(binaryPath);
const view = new DataView(file.buffer, file.byteOffset, file.byteLength);
if (view.getUint32(0, true) !== MH_MAGIC_64) fail("not a thin 64-bit little-endian Mach-O file");

const tables: { label: string; offset: number; size: number }[] = [];
let at = 32;
for (let i = 0, n = view.getUint32(16, true); i < n; i += 1) {
  const cmd = view.getUint32(at, true);
  const size = view.getUint32(at + 4, true);
  if (cmd === LC_DYLD_CHAINED_FIXUPS) {
    tables.push({
      label: "chained fixups",
      offset: view.getUint32(at + 8, true),
      size: view.getUint32(at + 12, true),
    });
  } else if (cmd === LC_SYMTAB) {
    tables.push({
      label: "string table",
      offset: view.getUint32(at + 16, true),
      size: view.getUint32(at + 20, true),
    });
  }
  at += size;
}
if (tables.length !== 2)
  fail(
    `expected chained fixups and a symbol table, found ${tables.map((t) => t.label).join(", ") || "neither"}`,
  );

const out = Buffer.from(file);
for (const table of tables) {
  const region = out.subarray(table.offset, table.offset + table.size);
  for (const { from, to } of pairs) {
    // A whole name: between two NUL bytes, with the linker's leading underscore.
    const needle = Buffer.from(`\0_${from}\0`, "latin1");
    const first = region.indexOf(needle);
    if (first < 0) fail(`${from} is not in the ${table.label}`);
    if (region.indexOf(needle, first + 1) >= 0)
      fail(`${from} is in the ${table.label} more than once`);
    region.write(`_${to}`, first + 1, "latin1");
  }
}
writeFileSync(binaryPath, out);
console.log(`rename-imports: ${pairs.length} names in ${tables.map((t) => t.label).join(" and ")}`);
