import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { detectLocale, isLocale, LOCALES } from "./i18n.ts";

// The catalogs of the assistant (contracts §129, W6): the Spanish catalog carries every English
// message, none is left untranslated, and the placeholders and tags survive the translation. The
// web app has the same rule for its catalogs; the Vite plugin only checks that a catalog compiles.

interface Entry {
  msgid: string;
  msgstr: string;
}

/** The entries of a .po file as lingui writes it (no plural forms, no contexts), header excluded. */
function readCatalog(locale: string): Map<string, Entry> {
  const text = readFileSync(resolve(import.meta.dirname, "locales", locale, "messages.po"), "utf8");
  const entries = new Map<string, Entry>();
  let field: "msgid" | "msgstr" | null = null;
  let current: Entry | null = null;
  const unquote = (line: string): string => JSON.parse(line.slice(line.indexOf('"'))) as string;
  const flush = () => {
    if (current !== null && current.msgid !== "") entries.set(current.msgid, current);
    current = null;
    field = null;
  };
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (line === "") {
      flush();
    } else if (line.startsWith("#~")) {
      // An obsolete entry: lingui keeps it with the tilde; it is not shown and not checked.
      flush();
    } else if (line.startsWith("#")) {
      // a reference or a comment
    } else if (line.startsWith("msgid ")) {
      current = { msgid: unquote(line), msgstr: "" };
      field = "msgid";
    } else if (line.startsWith("msgstr ")) {
      if (current !== null) current.msgstr = unquote(line);
      field = "msgstr";
    } else if (line.startsWith('"') && current !== null && field !== null) {
      current[field] += unquote(line);
    }
  }
  flush();
  return entries;
}

/** ICU arguments (`{name}`, `{count, plural, …}`) and lingui tags (`<0>`) of a message, sorted. */
function markers(message: string): string[] {
  const found = [
    // an argument is `{name}` or `{name, plural, …}`; a plural branch `{# days}` is not one
    ...Array.from(message.matchAll(/\{\s*([A-Za-z0-9_]+)\s*[,}]/g), (m) => `{${m[1]}}`),
    ...Array.from(message.matchAll(/<(\d+)>/g), (m) => `<${m[1]}>`),
  ];
  return [...new Set(found)].sort();
}

describe("the catalogs", () => {
  const en = readCatalog("en");
  const es = readCatalog("es");

  it("Spanish has every English message and no other", () => {
    expect(en.size).toBeGreaterThan(300);
    expect([...es.keys()].sort()).toEqual([...en.keys()].sort());
  });

  it("every Spanish message is translated", () => {
    const empty = [...es.values()].filter((e) => e.msgstr.trim() === "").map((e) => e.msgid);
    expect(empty).toEqual([]);
  });

  it("placeholders and tags survive the translation", () => {
    const broken = [...es.values()]
      .filter((e) => markers(e.msgstr).join(" ") !== markers(e.msgid).join(" "))
      .map((e) => e.msgid);
    expect(broken).toEqual([]);
  });
});

describe("detectLocale", () => {
  const original = {
    navigator: globalThis.navigator,
    localStorage: globalThis.localStorage,
  };

  function fake(languages: string[], stored: string | null = null): void {
    Object.defineProperty(globalThis, "navigator", {
      value: { languages, language: languages[0] },
      configurable: true,
    });
    Object.defineProperty(globalThis, "localStorage", {
      value: {
        getItem: () => stored,
        setItem: () => {},
      },
      configurable: true,
    });
  }

  afterEach(() => {
    Object.defineProperty(globalThis, "navigator", {
      value: original.navigator,
      configurable: true,
    });
    Object.defineProperty(globalThis, "localStorage", {
      value: original.localStorage,
      configurable: true,
    });
  });

  it("knows exactly English and Spanish", () => {
    expect(LOCALES).toEqual(["en", "es"]);
    expect(isLocale("es")).toBe(true);
    expect(isLocale("de")).toBe(false);
    expect(isLocale(null)).toBe(false);
  });

  it("takes the webview's language when nothing is stored", () => {
    fake(["es-MX", "en-US"]);
    expect(detectLocale()).toBe("es");
    fake(["de-DE", "fr-FR"]);
    expect(detectLocale()).toBe("en");
    fake(["de-DE", "es-ES"]);
    expect(detectLocale()).toBe("es");
  });

  it("prefers the stored choice", () => {
    fake(["es-MX"], "en");
    expect(detectLocale()).toBe("en");
    fake(["en-US"], "es");
    expect(detectLocale()).toBe("es");
    fake(["en-US"], "xx");
    expect(detectLocale()).toBe("en");
  });
});
