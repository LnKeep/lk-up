// Contracts §182.8: no page draws its own «← Parent» link. The way back is the shell's: «‹ Parent»
// in the phone's rail, the crumbs in the desktop's header (`shell/parents.ts`, `useCrumbs`). A page
// that needs a different parent than the map's says so with `useCrumbs`; it does not link.

import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const SRC = resolve(import.meta.dirname, "..");

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sources(path);
    return /\.tsx$/.test(name) && !/\.test\.tsx$/.test(name) ? [path] : [];
  });
}

/** «← All results» on Search is a filter, not a way up. */
const KEPT = new Map([["pages/SearchPage.tsx", 1]]);

describe("no hand-made back links (contracts §182.8)", () => {
  const files = [...sources(join(SRC, "pages")), ...sources(join(SRC, "components"))];

  it("there are pages to read", () => {
    expect(files.length).toBeGreaterThan(100);
  });

  it("none draws an arrow link or the old back-link markup", () => {
    const found: string[] = [];
    for (const file of files) {
      const text = readFileSync(file, "utf8");
      const name = relative(SRC, file);
      if (/settings__back|SettingsBack/.test(text)) found.push(`${name}: the old back-link markup`);
      const arrows = text.split("\n").filter((line) => line.includes("←")).length;
      if (arrows !== (KEPT.get(name) ?? 0)) found.push(`${name}: ${arrows} lines with «←»`);
    }
    expect(found).toEqual([]);
  });
});
