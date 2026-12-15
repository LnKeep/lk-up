// Contracts §188.4: the app has three widths — a phone below 600, a tablet 600–899 that gets the
// phone's content, wider, a desktop from 900 — and one wide exception from 1280. CSS custom
// properties cannot drive `@media`, so the widths are a convention, and this file holds it: every
// width in every stylesheet of `apps/web/src` and `packages/ui/src`, and every width the code asks
// `matchMedia` about through `lib/narrow.ts`, is one of them. A later task that needs another width
// changes this test, with its reason, in its own section.

import { readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { NARROW_MAX_WIDTH, PHONE_MAX_WIDTH, WIDE_MIN_WIDTH } from "./narrow.ts";

const WEB_SRC = resolve(import.meta.dirname, "..");
const UI_SRC = resolve(import.meta.dirname, "../../../../packages/ui/src");
const ROOT = resolve(import.meta.dirname, "../../../..");

/** A phone is at most this wide; the tablet starts one pixel after. */
const MAX_WIDTHS = [599, 899, 1279] as const;
/** The tablet, the desktop and the wide screen start here. */
const MIN_WIDTHS = [600, 900, 1280] as const;
/** The 320 px phone's rail (the brand's gap, the language switch, the rail's gaps) and nothing else. */
const RAIL_MAX_WIDTH = 359;

/** Every file under `dir` whose name ends with one of `endings`, without `node_modules` and `dist`. */
function filesUnder(dir: string, endings: readonly string[]): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { recursive: true, encoding: "utf8" })) {
    if (/(^|[\\/])(node_modules|dist)([\\/]|$)/.test(entry)) continue;
    if (endings.some((e) => entry.endsWith(e))) out.push(join(dir, entry));
  }
  return out.sort();
}

/** The text with its comments blanked and every line break kept, so that line numbers hold. */
function withoutComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, " "));
}

function lineOf(source: string, index: number): number {
  let line = 1;
  for (let i = 0; i < index; i++) if (source.charCodeAt(i) === 10) line++;
  return line;
}

function nearest(wanted: number, allowed: readonly number[]): number {
  return allowed.reduce((best, w) => (Math.abs(w - wanted) < Math.abs(best - wanted) ? w : best));
}

/**
 * What is wrong with the width features of the `@media` preludes of one stylesheet, as
 * `file:line: …` lines. A `max-width` is 599, 899 or 1279 (or 359, the rail's); a `min-width` is
 * 600, 900 or 1280 — the pair of a width is its neighbour, so no pixel is in two ranges. Anything
 * else — another number, `em`, `min-width: 359px`, the range syntax — fails with the nearest width.
 */
function cssWidthProblems(css: string, file: string): string[] {
  const text = withoutComments(css);
  const problems: string[] = [];
  for (const media of text.matchAll(/@media\b([^{;]*)\{/g)) {
    const prelude = media[1] ?? "";
    const at = `${file}:${lineOf(text, media.index ?? 0)}`;
    let rest = prelude;
    for (const feature of prelude.matchAll(/\(\s*(min|max)-width\s*:\s*([^)]*)\)/g)) {
      rest = rest.replace(feature[0], " ");
      const kind = feature[1] === "min" ? "min" : "max";
      const value = (feature[2] ?? "").trim();
      const px = /^(\d+)px$/.exec(value);
      const allowed: readonly number[] =
        kind === "min" ? MIN_WIDTHS : [...MAX_WIDTHS, RAIL_MAX_WIDTH];
      if (!px) {
        problems.push(
          `${at}: ${kind}-width: ${value} is not in px; the widths are ${allowed.join(" / ")} px`,
        );
        continue;
      }
      const width = Number(px[1]);
      if (!allowed.includes(width)) {
        problems.push(
          `${at}: ${kind}-width: ${width}px is not one of the app's widths; the nearest is ${kind}-width: ${nearest(width, allowed)}px`,
        );
      }
    }
    if (/\bwidth\b/.test(rest)) {
      problems.push(
        `${at}: a width feature this test cannot read (${prelude.trim()}); write (min-width: Npx) or (max-width: Npx)`,
      );
    }
  }
  return problems;
}

/** The same for the code: `useNarrowerThan(<n>)` and the exported `*_MAX_WIDTH` / `*_MIN_WIDTH`. */
function codeWidthProblems(source: string, file: string): string[] {
  const text = withoutComments(source)
    .split("\n")
    .map((line) => line.replace(/(^|\s)\/\/.*$/, "$1"))
    .join("\n");
  const found: { line: number; problem: string }[] = [];
  const check = (index: number, what: string, width: number, allowed: readonly number[]) => {
    if (allowed.includes(width)) return;
    const line = lineOf(text, index);
    found.push({
      line,
      problem: `${file}:${line}: ${what} is ${width}; the nearest width of the app is ${nearest(width, allowed)}`,
    });
  };
  for (const m of text.matchAll(/\buseNarrowerThan\(\s*(\d+)\s*\)/g)) {
    check(m.index ?? 0, "useNarrowerThan(…)", Number(m[1]), [...MAX_WIDTHS]);
  }
  for (const m of text.matchAll(
    /\bexport\s+const\s+([A-Z][A-Z0-9_]*_MAX_WIDTH)\b[^=\n]*=\s*(\d+)/g,
  )) {
    check(m.index ?? 0, m[1] ?? "", Number(m[2]), [PHONE_MAX_WIDTH, NARROW_MAX_WIDTH]);
  }
  for (const m of text.matchAll(
    /\bexport\s+const\s+([A-Z][A-Z0-9_]*_MIN_WIDTH)\b[^=\n]*=\s*(\d+)/g,
  )) {
    check(m.index ?? 0, m[1] ?? "", Number(m[2]), [WIDE_MIN_WIDTH]);
  }
  return found.sort((a, b) => a.line - b.line).map((f) => f.problem);
}

const shown = (file: string) => relative(ROOT, file);

describe("the app's three widths (contracts §188.1, §188.4)", () => {
  it("the constants of lib/narrow.ts are the convention", () => {
    expect(PHONE_MAX_WIDTH).toBe(599);
    expect(NARROW_MAX_WIDTH).toBe(899);
    expect(WIDE_MIN_WIDTH).toBe(1280);
  });

  it("the scan finds the stylesheets and the code we know", () => {
    const css = filesUnder(WEB_SRC, [".css"])
      .concat(filesUnder(UI_SRC, [".css"]))
      .map(shown);
    expect(css).toContain("apps/web/src/app.css");
    expect(css).toContain("apps/web/src/components/list/list.css");
    expect(css).toContain("packages/ui/src/components/AppShell.css");
    expect(css.length).toBeGreaterThan(50);
    const code = filesUnder(WEB_SRC, [".ts", ".tsx"]).map(shown);
    expect(code).toContain("apps/web/src/lib/narrow.ts");
    expect(code).toContain("apps/web/src/components/list/FilterBar.tsx");
  });

  it("every width in every stylesheet is a phone, a tablet, a desktop or the wide screen", () => {
    const problems: string[] = [];
    for (const file of [...filesUnder(WEB_SRC, [".css"]), ...filesUnder(UI_SRC, [".css"])]) {
      problems.push(...cssWidthProblems(readFileSync(file, "utf8"), shown(file)));
    }
    expect(problems, "widths other than 599 / 600, 899 / 900, 1279 / 1280 or 359").toEqual([]);
  });

  it("every width the code asks about is one of them", () => {
    const problems: string[] = [];
    const files = filesUnder(WEB_SRC, [".ts", ".tsx"]).filter(
      (f) => !/\.test\.tsx?$/.test(f) && !f.includes(`${WEB_SRC}/__tests__/`),
    );
    for (const file of files) {
      problems.push(...codeWidthProblems(readFileSync(file, "utf8"), shown(file)));
    }
    expect(
      problems,
      "useNarrowerThan(599 | 899 | 1279), *_MAX_WIDTH 599 | 899, *_MIN_WIDTH 1280",
    ).toEqual([]);
  });
});

describe("the check itself", () => {
  it("passes the widths of the convention, alone and combined", () => {
    const css = `
      @media (max-width: 599px) { a { top: 0 } }
      @media (min-width: 600px) { a { top: 0 } }
      @media (max-width: 899px) { a { top: 0 } }
      @media (min-width: 900px) { a { top: 0 } }
      @media (max-width: 1279px) { a { top: 0 } }
      @media (min-width: 1280px) { a { top: 0 } }
      @media (max-width: 359px) { a { top: 0 } }
      @media (orientation: landscape) and (max-height: 500px) and (pointer: coarse) and (min-width: 900px) { a { top: 0 } }
      @media screen and (min-width: 600px) and (max-width: 899px) { a { top: 0 } }
      @media print { a { top: 0 } }
    `;
    expect(cssWidthProblems(css, "x.css")).toEqual([]);
  });

  it("names the file, the line and the nearest width of another number", () => {
    const css = "a { top: 0 }\n\n@media (max-width: 760px) {\n  a { top: 0 }\n}\n";
    expect(cssWidthProblems(css, "x.css")).toEqual([
      "x.css:3: max-width: 760px is not one of the app's widths; the nearest is max-width: 899px",
    ]);
    expect(cssWidthProblems("@media (min-width: 640px) {}", "y.css")[0]).toContain(
      "the nearest is min-width: 600px",
    );
  });

  it("fails a pair that overlaps, the rail's width as a minimum, em and the range syntax", () => {
    expect(cssWidthProblems("@media (max-width: 600px) {}", "x.css")).toHaveLength(1);
    expect(cssWidthProblems("@media (min-width: 599px) {}", "x.css")).toHaveLength(1);
    expect(cssWidthProblems("@media (min-width: 359px) {}", "x.css")).toHaveLength(1);
    expect(cssWidthProblems("@media (min-width: 40em) {}", "x.css")).toHaveLength(1);
    expect(cssWidthProblems("@media (width >= 600px) {}", "x.css")).toHaveLength(1);
    expect(cssWidthProblems("@media (400px <= width <= 700px) {}", "x.css")).toHaveLength(1);
  });

  it("ignores a comment and the queries that are no width", () => {
    const css =
      "/* an old @media (max-width: 760px) { } */\n@media (pointer: coarse) {}\n@media print {}";
    expect(cssWidthProblems(css, "x.css")).toEqual([]);
  });

  it("checks the code: useNarrowerThan and the exported constants", () => {
    const code = [
      "export const PHONE_MAX_WIDTH = 599;",
      "export const AGENDA_MAX_WIDTH = 699;",
      "export const WIDE_MIN_WIDTH: number = 1100;",
      "const LOCAL_MAX_WIDTH = 1279; // not exported: not checked",
      "// useNarrowerThan(700) in a comment",
      "const a = useNarrowerThan(899);",
      "const b = useNarrowerThan(1279);",
      "const c = useNarrowerThan(PAGE_MENU_FROM - 1);",
      "const d = useNarrowerThan(699);",
    ].join("\n");
    expect(codeWidthProblems(code, "x.ts")).toEqual([
      "x.ts:2: AGENDA_MAX_WIDTH is 699; the nearest width of the app is 599",
      "x.ts:3: WIDE_MIN_WIDTH is 1100; the nearest width of the app is 1280",
      "x.ts:9: useNarrowerThan(…) is 699; the nearest width of the app is 599",
    ]);
  });
});
