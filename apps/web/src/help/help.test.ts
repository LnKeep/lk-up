// Contracts §93: every routed page has its help in English and Spanish, the route → help map
// follows the router's own ranking, and the small Markdown and the search behave.

import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { hasHelpFile, helpIndex, helpKeys, helpPage, parseHelpFile, searchHelp } from "./help.ts";
import { parseBlocks } from "./markdown.tsx";
import { HELP_ROUTES, helpKeyFor, NOT_PAGES } from "./routes.ts";

const ROUTER = readFileSync(resolve(import.meta.dirname, "../router.tsx"), "utf8");

/** Every route pattern of `router.tsx`: `path: "…"` entries and the index route (""). */
function routerPaths(): string[] {
  const paths = [...ROUTER.matchAll(/\bpath:\s*"([^"]*)"/g)].map((m) => m[1] ?? "");
  const out = paths
    // the root shell route itself is a frame, not a page
    .filter((p) => p !== "/")
    .map((p) => p.replace(/^\//, ""));
  if (/\bindex:\s*true\b/.test(ROUTER)) out.push("");
  return out;
}

/** A concrete URL for a pattern (`assets/:id/edit` → `/assets/X1/edit`). */
function sample(pattern: string): string {
  if (pattern === "*") return "/no-such-page/at-all";
  return `/${pattern.replace(/:[a-zA-Z]+/g, "X1")}`;
}

describe("help on every page (contracts §93)", () => {
  it("the router is read: it has the pages we know", () => {
    const paths = routerPaths();
    expect(paths).toContain("");
    expect(paths).toContain("work-orders/:id");
    expect(paths).toContain("report");
    expect(paths).toContain("*");
  });

  it("every routed page names its help, and the name resolves from a real URL", () => {
    const missing: string[] = [];
    for (const pattern of routerPaths()) {
      if (NOT_PAGES.has(pattern)) continue;
      const key = HELP_ROUTES[pattern];
      if (!key) {
        missing.push(pattern);
        continue;
      }
      expect(helpKeyFor(sample(pattern)), pattern).toBe(key);
    }
    expect(missing, "routes without an entry in src/help/routes.ts").toEqual([]);
  });

  it("every help key has an English and a Spanish file with a title", () => {
    const keys = new Set(Object.values(HELP_ROUTES));
    const missing: string[] = [];
    for (const key of keys) {
      for (const locale of ["en", "es"] as const) {
        if (!hasHelpFile(key, locale)) missing.push(`src/help/${key}.${locale}.md`);
        else expect(helpPage(key, locale)?.title, `${key}.${locale}`).not.toBe(key);
      }
    }
    expect(missing).toEqual([]);
  });

  it("no help file is orphaned or misnamed", () => {
    const routed = new Set(Object.values(HELP_ROUTES));
    expect(helpKeys().filter((k) => !routed.has(k))).toEqual([]);
    const files = readdirSync(import.meta.dirname).filter((f) => f.endsWith(".md"));
    expect(files.filter((f) => !/^[a-z0-9-]+\.(en|es)\.md$/.test(f))).toEqual([]);
  });

  it("every file keeps to the help shape: front matter, a video slot, sections the sheet renders", () => {
    for (const key of helpKeys()) {
      for (const locale of ["en", "es"]) {
        const page = helpPage(key, locale);
        expect(page, `${key}.${locale}`).not.toBeNull();
        if (!page) continue;
        expect(page.body.length, `${key}.${locale} body`).toBeGreaterThan(40);
        // only the Markdown the sheet renders: no tables, images or raw HTML
        expect(page.body, `${key}.${locale}`).not.toMatch(/^\s*\||!\[|<[a-z]/m);
      }
    }
  });

  it("static segments win over :id, exactly as in the router", () => {
    expect(helpKeyFor("/")).toBe("home");
    expect(helpKeyFor("/assets/new")).toBe("asset-form");
    expect(helpKeyFor("/assets/01JABC")).toBe("asset");
    expect(helpKeyFor("/assets/01JABC/edit")).toBe("asset-form");
    expect(helpKeyFor("/documents/restricted/01JABC")).toBe("restricted-document");
    expect(helpKeyFor("/parts/labels")).toBe("labels");
    expect(helpKeyFor("/settings/people/import")).toBe("settings-people-import");
    expect(helpKeyFor("/settings/people/01JABC")).toBe("settings-person");
    expect(helpKeyFor("/report")).toBe("report");
    // Contracts §165.6: an operator's remark has its own page, the remark itself is a request's.
    expect(helpKeyFor("/remarks/new")).toBe("remark-new");
    expect(helpKeyFor("/requests/01JABC")).toBe("request");
    // Contracts §170.4: the operator's check has its own page.
    expect(helpKeyFor("/inspections/new")).toBe("inspection-new");
    // Contracts §170.5: one check has its own page.
    expect(helpKeyFor("/inspections/01JABC")).toBe("inspection");
    expect(helpKeyFor("/nothing/here")).toBe("not-found");
  });
});

describe("help files and search", () => {
  it("reads the front matter and leaves an empty video slot empty", () => {
    const parsed = parseHelpFile("---\ntitle: Work orders\nvideo:\n---\nBody line.\n");
    expect(parsed.fields).toEqual({ title: "Work orders", video: "" });
    expect(parsed.body).toBe("Body line.");
    expect(parseHelpFile("No front matter.").body).toBe("No front matter.");
    const withVideo = parseHelpFile("---\ntitle: X\nvideo: https://example.com/v.mp4\n---\nB");
    expect(withVideo.fields.video).toBe("https://example.com/v.mp4");
  });

  it("the help ships with empty video slots for now (no hosting decided)", () => {
    for (const key of helpKeys()) expect(helpPage(key, "en")?.video, key).toBeNull();
  });

  it("parses headings, paragraphs, lists with wrapped items and keeps lists apart", () => {
    const blocks = parseBlocks(
      "Intro line\ncontinues.\n\n## What you can do\n\n- one\n  wrapped\n- two\n1. first\n\n**Tip:** do it.",
    );
    expect(blocks).toEqual([
      { kind: "paragraph", text: "Intro line continues." },
      { kind: "heading", level: 2, text: "What you can do" },
      { kind: "list", ordered: false, items: ["one wrapped", "two"] },
      { kind: "list", ordered: true, items: ["first"] },
      { kind: "paragraph", text: "**Tip:** do it." },
    ]);
  });

  it("All help lists every page once, by title, in the language", () => {
    const en = helpIndex("en");
    expect(en.map((p) => p.key).sort()).toEqual(helpKeys());
    const titles = en.map((p) => p.title);
    expect(titles).toEqual([...titles].sort((a, b) => a.localeCompare(b, "en")));
    // two entries of «All help» never read the same
    for (const locale of ["en", "es"]) {
      const names = helpIndex(locale).map((p) => p.title);
      expect(
        names.filter((n, i) => names.indexOf(n) !== i),
        locale,
      ).toEqual([]);
    }
    expect(helpIndex("es").every((p) => p.locale === "es")).toBe(true);
  });

  it("search needs every word, ignores case and accents, and ranks title matches first", () => {
    const hits = searchHelp("CALENDAR", "en");
    expect(hits[0]?.page.key).toBe("calendar");
    expect(searchHelp("calendario", "es")[0]?.page.key).toBe("calendar");
    // «día» written without the accent still finds the Spanish calendar page
    expect(searchHelp("dia por dia", "es").map((h) => h.page.key)).toContain("calendar");
    expect(searchHelp("zzqx-nothing", "en")).toEqual([]);
    expect(searchHelp("   ", "en")).toEqual([]);
    expect(hits[0]?.snippet.length).toBeGreaterThan(0);
  });
});
