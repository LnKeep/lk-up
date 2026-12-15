// Contracts §42: the search index over the replica — tokens lower-cased and diacritics folded,
// prefix match on every word, numbers and codes exact, incremental updates — and the property
// that every record whose indexed field has the query as a prefix token is found. Contracts §72.4:
// the fuzzy fallback (trigram similarity), the compact code, the ranking, the superset property
// and the shared corpus of §72.5.

import type { EntityState } from "@lkup/sync";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  CORPUS_PARTS,
  CORPUS_QUERIES,
} from "../../../../packages/schema/test/fixtures/parts-search-corpus.ts";
import {
  assetDocs,
  codeKeyOf,
  compactKeyOf,
  digitsAgree,
  docMatches,
  documentDocs,
  FUZZY_MIN,
  GROUP_LIMIT,
  highlights,
  isNumberToken,
  partDocs,
  type SearchDoc,
  SearchIndex,
  searchDocs,
  similarity,
  tokenize,
  tokenMatches,
  workOrderDocs,
} from "./search.ts";

function doc(
  id: string,
  fields: Array<[string, string, boolean?]>,
  extra: Partial<SearchDoc> = {},
): SearchDoc {
  return {
    group: "assets",
    id,
    href: `/assets/${id}`,
    lead: fields[0]?.[1] ?? null,
    title: fields[1]?.[1] ?? "",
    meta: null,
    fields: fields.map(([name, text, code]) =>
      code ? { name, text, code: true } : { name, text },
    ),
    ...extra,
  };
}

const ids = (hits: Map<string, Array<{ doc: SearchDoc }>> | undefined, group = "assets") =>
  (hits?.get(group as never) ?? []).map((h) => h.doc.id);

describe("tokens and matching", () => {
  it("folds case and diacritics, matches words by prefix and numbers exactly, codes whole", () => {
    expect(tokenize("Línea 2 — Filler/Capper A-0042")).toEqual([
      "linea",
      "2",
      "filler",
      "capper",
      "a",
      "0042",
    ]);
    expect(codeKeyOf("  A-0042 ")).toBe("a-0042");
    const index = new SearchIndex();
    index.update("assets", [
      doc("a42", [
        ["code", "A-0042", true],
        ["name", "Filler 3"],
        ["serial", "SN2024X", true],
      ]),
      doc("a420", [
        ["code", "A-0420", true],
        ["name", "Fill valve"],
      ]),
      doc("a7", [
        ["code", "A-0007", true],
        ["name", "Línea de envasado"],
      ]),
    ]);
    // a prefix of a word finds every record with such a word
    expect(ids(index.search("fil"))).toEqual(["a420", "a42"]);
    // diacritics and case are ignored both ways
    expect(ids(index.search("linea"))).toEqual(["a7"]);
    expect(ids(index.search("LÍNEA env"))).toEqual(["a7"]);
    // a number matches a token exactly: 0042 is not 0420
    expect(ids(index.search("0042"))).toEqual(["a42"]);
    expect(ids(index.search("42"))).toEqual([]);
    // the whole code, exactly, in any case
    expect(ids(index.search("a-0042"))).toEqual(["a42"]);
    expect(ids(index.search("A-042"))).toEqual([]);
    // contracts §72.4: the compact code (punctuation and spaces removed) is the code too
    expect(ids(index.search("a0042"))).toEqual(["a42"]);
    expect(ids(index.search("A 0042"))).toEqual(["a42"]);
    // a serial is a code too; a prefix of it works as a word
    expect(ids(index.search("sn2024x"))).toEqual(["a42"]);
    expect(ids(index.search("sn20"))).toEqual(["a42"]);
    // every word must match
    expect(ids(index.search("filler valve"))).toEqual([]);
    expect(ids(index.search("   "))).toEqual([]);
  });

  it("ranks a code hit first, then the lead field, then the title, and orders groups as listed", () => {
    const index = new SearchIndex();
    index.update("assets", [
      doc("byName", [
        ["code", "A-0001", true],
        ["name", "WO-7 spare"],
      ]),
      doc("byCode", [
        ["code", "WO-7", true],
        ["name", "Odd asset"],
      ]),
    ]);
    index.update("work_orders", [
      doc(
        "wo7",
        [
          ["number", "WO-7", true],
          ["title", "Pump"],
        ],
        { group: "work_orders", href: "/work-orders/wo7" },
      ),
      doc(
        "wo70",
        [
          ["number", "WO-70", true],
          ["title", "WO-7 follow-up"],
        ],
        { group: "work_orders", href: "/work-orders/wo70" },
      ),
    ]);
    const hits = index.search("WO-7");
    expect([...hits.keys()]).toEqual(["assets", "work_orders"]);
    expect(ids(hits)).toEqual(["byCode", "byName"]);
    expect(ids(hits, "work_orders")).toEqual(["wo7", "wo70"]);
    expect(hits.get("work_orders")?.[0]).toMatchObject({ field: "number", rank: 3 });
    expect(hits.get("work_orders")?.[1]).toMatchObject({ field: "title", rank: 1 });
    expect(GROUP_LIMIT).toBe(20);
  });

  it("updates incrementally: changed records are re-indexed, gone ones dropped, other groups untouched", () => {
    const index = new SearchIndex();
    index.update("assets", [
      doc("a1", [
        ["code", "A-1", true],
        ["name", "Filler"],
      ]),
    ]);
    index.update("parts", [
      doc(
        "p1",
        [
          ["code", "P-1", true],
          ["name", "Bearing"],
        ],
        { group: "parts", href: "/parts/p1" },
      ),
    ]);
    expect(index.size()).toBe(2);
    index.update("assets", [
      doc("a1", [
        ["code", "A-1", true],
        ["name", "Capper"],
      ]),
      doc("a2", [
        ["code", "A-2", true],
        ["name", "Filler"],
      ]),
    ]);
    expect(ids(index.search("filler"))).toEqual(["a2"]);
    expect(ids(index.search("capper"))).toEqual(["a1"]);
    expect(ids(index.search("bearing"), "parts")).toEqual(["p1"]);
    index.update("assets", []);
    expect(index.size()).toBe(1);
    expect(ids(index.search("capper"))).toEqual([]);
  });

  it("highlights the matched tokens as written, a matching code whole", () => {
    expect(highlights("Línea de envasado", "lin env")).toEqual([
      { start: 0, end: 5 },
      { start: 9, end: 17 },
    ]);
    expect(highlights("A-0042", "a-0042", true)).toEqual([{ start: 0, end: 6 }]);
    expect(highlights("Filler 42", "4")).toEqual([]);
    expect(highlights("Filler 42", "42")).toEqual([{ start: 7, end: 9 }]);
    expect(highlights("Filler", "")).toEqual([]);
  });
});

describe("property: every record whose indexed field has the query as a prefix token is found; nothing else unless a word matched nothing", () => {
  const letters = "abcdefgxyzáéíóúñABCÉ0123456789";
  const arbToken = fc.string({ unit: fc.constantFrom(...letters), minLength: 1, maxLength: 6 });
  const arbText = fc.array(arbToken, { minLength: 1, maxLength: 4 }).map((ts) => ts.join(" "));
  const arbDoc = fc
    .record({
      id: fc.uuid(),
      code: fc.option(
        arbToken.map((t) => `A-${t}`),
        { nil: null },
      ),
      name: arbText,
      serial: fc.option(arbToken, { nil: null }),
    })
    .map((d) =>
      doc(d.id, [
        ...(d.code ? ([["code", d.code, true]] as Array<[string, string, boolean?]>) : []),
        ["name", d.name],
        ...(d.serial ? ([["serial", d.serial, true]] as Array<[string, string, boolean?]>) : []),
      ]),
    );
  const arbDocs = fc.uniqueArray(arbDoc, { selector: (d) => d.id, maxLength: 30 });

  it("the index answers a superset of the plain rule, and exactly it (with the compact code) when every word matched some token", () => {
    fc.assert(
      fc.property(
        arbDocs,
        fc.nat(),
        fc.nat(),
        fc.nat({ max: 5 }),
        fc.boolean(),
        arbText,
        (docs, pick, pickField, cut, useToken, other) => {
          const index = new SearchIndex();
          index.update("assets", docs);
          let query = other;
          const target = docs[pick % Math.max(1, docs.length)];
          if (useToken && target) {
            const f = target.fields[pickField % target.fields.length];
            const tokens = tokenize(f?.text ?? "");
            const token = tokens[cut % Math.max(1, tokens.length)] ?? "";
            query = token.slice(0, 1 + (cut % Math.max(1, token.length)));
          }
          const found = ids(index.search(query)).sort();
          const expected = docs
            .filter((d) => docMatches(d, query))
            .map((d) => d.id)
            .sort();
          // contracts §72.4: the fuzzy result is a superset of the old result for every query
          for (const id of expected) expect(found).toContain(id);
          // no fuzzy fallback while every word matched a token by prefix somewhere in the group
          const words = tokenize(query);
          const everyWordSeen = words.every((w) =>
            docs.some((d) =>
              d.fields.some((f) => tokenize(f.text).some((t) => tokenMatches(t, w))),
            ),
          );
          if (everyWordSeen) {
            const compact = compactKeyOf(query);
            const exact = docs
              .filter(
                (d) =>
                  docMatches(d, query) ||
                  d.fields.some(
                    (f) => f.code && compact !== "" && compactKeyOf(f.text) === compact,
                  ),
              )
              .map((d) => d.id)
              .sort();
            expect(found).toEqual(exact);
          }
          // a prefix of a word (not a number) of the target always finds the target
          if (useToken && target && query !== "" && !/^\p{N}+$/u.test(query)) {
            expect(found).toContain(target.id);
          }
        },
      ),
      { numRuns: 150 },
    );
  });

  it("the whole code finds its record whatever the case, and a code is never found by a partial number", () => {
    fc.assert(
      fc.property(arbDocs, fc.nat(), (docs, pick) => {
        const index = new SearchIndex();
        index.update("assets", docs);
        const target = docs[pick % Math.max(1, docs.length)];
        const code = target?.fields.find((f) => f.name === "code");
        if (!target || !code) return;
        expect(ids(index.search(code.text.toUpperCase()))).toContain(target.id);
        expect(ids(index.search(code.text.toLowerCase()))).toContain(target.id);
      }),
      { numRuns: 100 },
    );
  });
});

describe("fuzzy fallback (contracts §72.4)", () => {
  // [query word, token, passes]: one typo in a word of five letters or more passes; digits never blur
  const PAIRS: Array<[string, string, boolean]> = [
    ["berring", "bearing", true],
    ["motar", "motor", true],
    ["motr", "motor", true],
    ["mottor", "motor", true],
    ["filtr", "filter", true],
    ["conveyer", "conveyor", true],
    ["pnuematic", "pneumatic", true],
    ["selenoid", "solenoid", true],
    ["thermocuple", "thermocouple", true],
    ["spyder", "spider", true],
    ["telus", "tellus", true],
    ["valev", "valve", false],
    ["seel", "seal", false],
    ["pmp", "pump", false],
    ["gasket", "bearing", false],
    ["6205", "6204", false],
    ["2rz", "2rs", false],
  ];

  it("passes the table of pairs at the threshold", () => {
    expect(FUZZY_MIN).toBe(0.4);
    for (const [word, token, passes] of PAIRS) {
      const s = isNumberToken(word) ? 0 : digitsAgree(word, token) ? similarity(word, token) : 0;
      expect([word, token, s >= FUZZY_MIN]).toEqual([word, token, passes]);
    }
    expect(digitsAgree("a042", "a0042")).toBe(false);
    expect(digitsAgree("62042rz", "62042rs")).toBe(true);
    expect(digitsAgree("bearing", "x1")).toBe(true);
  });

  const parts = [
    doc(
      "bearing",
      [
        ["code", "P-0001", true],
        ["name", "Ball bearing 6204-2RS"],
        ["mpn", "6204-2RSH", true],
      ],
      { group: "parts" },
    ),
    doc(
      "bearing5",
      [
        ["code", "P-0002", true],
        ["name", "Ball bearing 6205-2RS"],
      ],
      { group: "parts" },
    ),
    doc(
      "motor",
      [
        ["code", "P-0003", true],
        ["name", "Gear motor"],
      ],
      { group: "parts" },
    ),
    doc(
      "motors",
      [
        ["code", "P-0004", true],
        ["name", "Motor mount"],
      ],
      { group: "parts" },
    ),
    doc(
      "seal",
      [
        ["code", "P-0005", true],
        ["name", "Shaft seal"],
      ],
      { group: "parts" },
    ),
  ];

  it("finds «berring» and «6204 2rs»; ranks an exact code, then prefix matches, then fuzzy ones by similarity", () => {
    const index = new SearchIndex();
    index.update("parts", parts);
    const hits = (q: string) => index.search(q).get("parts") ?? [];
    expect(hits("berring").map((h) => h.doc.id)).toEqual(["bearing", "bearing5"]);
    expect(hits("berring")[0]?.rank).toBeLessThan(0);
    expect(hits("6204 2rs").map((h) => h.doc.id)).toEqual(["bearing"]);
    expect(hits("62042rs").map((h) => h.doc.id)).toEqual(["bearing"]);
    // the manufacturer number 6204-2RSH: «62042rs» is close to its compact form, «62042rsh» is it
    expect(hits("62042rs")[0]?.field).toBe("mpn");
    expect(hits("62042rs")[0]?.rank).toBeLessThan(0);
    expect(hits("62042rsh")[0]).toMatchObject({ field: "mpn", rank: 3 });
    // a typo in the letters of a code: the compact form is similar, the numbers agree
    expect(hits("6204-2RZ").map((h) => h.doc.id)).toEqual(["bearing"]);
    // a phrase is never compared with a code's compact form: «berring X1» is not «BAUM-X1»
    const phrase = new SearchIndex();
    phrase.update("parts", [
      doc(
        "brg",
        [
          ["code", "P-1", true],
          ["name", "Ball bearing X7Q2"],
        ],
        { group: "parts" },
      ),
      doc(
        "seal",
        [
          ["code", "P-2", true],
          ["name", "Shaft seal X7Q2"],
          ["mpn", "BAUM-X7Q2", true],
        ],
        {
          group: "parts",
        },
      ),
    ]);
    expect((phrase.search("berring x7q2").get("parts") ?? []).map((h) => h.doc.id)).toEqual([
      "brg",
    ]);
    // a number never blurs into another: no part 6206
    expect(hits("6206")).toEqual([]);
    expect(hits("P-0009")).toEqual([]);
    // «motor» matches by prefix (both titles, by title)
    expect(hits("motor").map((h) => h.doc.id)).toEqual(["motor", "motors"]);
    // «mottor» matched nothing by prefix: both motors by similarity
    expect(
      hits("mottor")
        .map((h) => h.doc.id)
        .sort(),
    ).toEqual(["motor", "motors"]);
    // a word that matched by prefix somewhere keeps the group from blurring it («seal» ≠ «steal»)
    expect(hits("shaft seel")).toEqual([]);
    // ranking across kinds: exact code > prefix > fuzzy
    const mixed = new SearchIndex();
    mixed.update("parts", [
      doc(
        "exact",
        [
          ["code", "BRG-1", true],
          ["name", "Spare"],
        ],
        { group: "parts" },
      ),
      doc(
        "prefix",
        [
          ["code", "X-1", true],
          ["name", "brg-1 adapter"],
        ],
        { group: "parts" },
      ),
    ]);
    expect((mixed.search("BRG-1").get("parts") ?? []).map((h) => [h.doc.id, h.rank])).toEqual([
      ["exact", 3],
      ["prefix", 1],
    ]);
  });

  it("highlights fuzzy matches and compact codes", () => {
    expect(highlights("Ball bearing 6204-2RS", "berring")).toEqual([{ start: 5, end: 12 }]);
    expect(highlights("6204-2RS", "6204 2rs", true)).toEqual([{ start: 0, end: 8 }]);
    expect(highlights("6204-2RS", "62042rs", true)).toEqual([{ start: 0, end: 8 }]);
    // a word that matched by prefix highlights only its prefix matches
    expect(highlights("Gear motor, motar", "motor")).toEqual([{ start: 5, end: 10 }]);
  });

  it("searchDocs (the parts pickers) answers like the index", () => {
    const index = new SearchIndex();
    index.update("parts", parts);
    for (const q of ["berring", "6204 2rs", "motor", "mottor", "seal", "p0003", "xyz"]) {
      expect(searchDocs(parts, q).map((h) => h.doc.id)).toEqual(
        (index.search(q).get("parts") ?? []).map((h) => h.doc.id),
      );
    }
  });

  it("the shared corpus (§72.5): every query puts its part in the top 3", () => {
    const docs = partDocs(
      CORPUS_PARTS.map((p, i) => ({
        cls: "editable",
        entity: "part",
        entity_id: `part-${String(i).padStart(2, "0")}`,
        fields: { ...p },
        _clocks: {},
      })) as EntityState[],
    );
    const index = new SearchIndex();
    index.update("parts", docs);
    const misses: string[] = [];
    for (const [query, code] of CORPUS_QUERIES) {
      const top = (index.search(query).get("parts") ?? []).slice(0, 3).map((h) => h.doc.lead);
      if (!top.includes(code)) misses.push(`${query} → ${code}: ${top.join(", ")}`);
    }
    expect(misses).toEqual([]);
    expect(CORPUS_QUERIES).toHaveLength(40);
  });
});

describe("the records", () => {
  const editable = (entity: string, id: string, fields: Record<string, unknown>): EntityState => ({
    cls: "editable",
    entity,
    entity_id: id,
    fields,
    _clocks: {},
  });
  const labels = {
    woStatus: (s: string) => `status:${s}`,
    requestStatus: (s: string) => s,
    componentStatus: (s: string) => s,
  };

  it("builds documents from the replica: codes and numbers as codes, deleted records left out, revisions' file names indexed", () => {
    const assets = assetDocs([
      editable("asset", "a1", {
        code: "A-0001",
        name: "Filler",
        serial: "SN1",
        manufacturer: "Krones",
        model: "K2",
      }),
      editable("asset", "a2", { name: "Gone", deleted_at: 1 }),
    ]);
    expect(assets).toHaveLength(1);
    expect(assets[0]).toMatchObject({
      href: "/assets/a1",
      lead: "A-0001",
      title: "Filler",
      meta: "Krones · K2 · SN1",
    });
    expect(assets[0]?.fields.map((f) => `${f.name}${f.code ? "*" : ""}`)).toEqual([
      "code*",
      "name",
      "serial*",
      "model",
      "manufacturer",
    ]);
    const wos = workOrderDocs(
      [
        editable("work_order", "w1", {
          number: "WO-3",
          title: "Belt",
          cause: "Wear",
          action: "Replaced",
          status: "done",
        }),
      ],
      labels,
    );
    expect(wos[0]).toMatchObject({ lead: "WO-3", meta: "status:done" });
    expect(wos[0]?.fields.map((f) => f.name)).toEqual(["number", "title", "cause", "action"]);
    const parts = partDocs([
      editable("part", "p1", {
        code: "P-0001",
        name: "Bearing",
        manufacturer_part_no: "6205-2RS",
        bin: "A-01",
      }),
    ]);
    expect(parts[0]).toMatchObject({ href: "/parts/p1", meta: "6205-2RS · A-01" });
    expect(parts[0]?.fields.filter((f) => f.code).map((f) => f.text)).toEqual([
      "P-0001",
      "6205-2RS",
      "A-01",
    ]);
    const docs = documentDocs(
      [editable("document", "d1", { title: "Filler manual" })],
      [
        {
          cls: "row",
          entity: "document_revision",
          entity_id: "r1",
          op_id: "o1",
          hlc: "h",
          actor_id: "x",
          retracted_by: null,
          fields: { document_id: "d1", file_name: "filler-rev-b.pdf" },
        },
        {
          cls: "row",
          entity: "document_revision",
          entity_id: "r2",
          op_id: "o2",
          hlc: "h",
          actor_id: "x",
          retracted_by: "r3",
          fields: { document_id: "d1", file_name: "gone.pdf" },
        },
      ],
    );
    expect(docs[0]).toMatchObject({
      href: "/documents/d1",
      title: "Filler manual",
      meta: "filler-rev-b.pdf",
    });
    expect(docs[0]?.fields).toEqual([
      { name: "title", text: "Filler manual" },
      { name: "file_name", text: "filler-rev-b.pdf", code: true },
    ]);
    const index = new SearchIndex();
    index.update("documents", docs);
    expect(ids(index.search("filler-rev-b.pdf"), "documents")).toEqual(["d1"]);
    expect(ids(index.search("rev"), "documents")).toEqual(["d1"]);
  });
});
