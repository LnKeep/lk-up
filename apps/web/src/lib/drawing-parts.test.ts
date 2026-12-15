// The pure part of «On the drawing» (contracts §189.3): the state of each number against the
// machine's parts (exact `codeKey` only), the texts a tap writes and their clips, and the writes of
// Add to this machine, Add as a new part and Add all.

import { beforeEach, describe, expect, it } from "vitest";
import { activateLocale } from "../i18n.ts";
import {
  type AddContext,
  addAllPlan,
  addAllWrites,
  addNewPartWrites,
  addToMachineWrite,
  compatibilityNote,
  forWords,
  newPartDescription,
  newPartName,
  partsWithNumber,
  setNumberHidden,
  sheetsWords,
  splitHidden,
  stateOfNumber,
} from "./drawing-parts.ts";
import type { DrawingDocument, DrawingPart } from "./lk-device-asset.ts";
import type { CompatRow, PartRow } from "./parts.tsx";

const SITE = "SITE1";
const ASSET = "ASSET1";

function part(id: string, number: string | null, over: Partial<PartRow> = {}): PartRow {
  return {
    id,
    site_id: SITE,
    code: `P-${id}`,
    name: `Part ${id}`,
    description: null,
    manufacturer: null,
    manufacturer_part_no: number,
    unit: "pc",
    unit_cost: null,
    min_qty: null,
    max_qty: null,
    bin: null,
    category_id: null,
    photo_blob_sha: null,
    ...over,
  };
}

function compat(partId: string, assetId = ASSET): CompatRow {
  return {
    id: `c-${partId}-${assetId}`,
    site_id: SITE,
    part_id: partId,
    asset_id: assetId,
    note: null,
    qty: null,
  };
}

function item(catalog: string, over: Partial<DrawingPart> = {}): DrawingPart {
  return {
    catalog,
    for: [],
    more_for: 0,
    sheets: [],
    by: "person",
    checked: true,
    uncertain: false,
    ...over,
  };
}

const ONE: DrawingDocument[] = [
  { key: "d1", title: "Main panel", revision: "B", date: "2026-03-01" },
];
const TWO: DrawingDocument[] = [...ONE, { key: "E", title: "Drive cabinet" }];

beforeEach(async () => {
  await activateLocale("en");
});

describe("which state a number is in", () => {
  it("is linked when a part with the number fits this machine, in the catalog when it does not, new when no part has it", () => {
    const parts = [part("1", "E5CC-QX3A5M-000"), part("2", "F-20")];
    const rows = [compat("1")];
    const st = (n: string) => stateOfNumber(item(n), parts, rows, ASSET, SITE);
    expect(st("E5CC-QX3A5M-000")).toMatchObject({ kind: "linked", part: { id: "1" }, others: 0 });
    expect(st("F-20")).toMatchObject({ kind: "catalog", part: { id: "2" } });
    expect(st("Z-9")).toEqual({ kind: "new" });
  });

  it("matches by codeKey alone: case and surrounding blanks, not a series letter, not words", () => {
    const parts = [
      part("1", " e5cc-qx3a5m-000 "),
      part("2", "1734-IB8/C", { name: "1734-IB8 input" }),
    ];
    const st = (n: string) =>
      stateOfNumber(item(n, { words: "1734-IB8 input" }), parts, [], ASSET, SITE);
    expect(st("E5CC-QX3A5M-000").kind).toBe("catalog");
    expect(st("1734-IB8").kind).toBe("new");
    expect(st("  ")).toEqual({ kind: "new" });
  });

  it("counts a part of this site and an org-wide one; another site's and a merged part are not", () => {
    const parts = [
      part("1", "N-1", { site_id: "OTHER" }),
      part("2", "N-2", { site_id: null }),
      part("3", "N-3", { merged_into_id: "2" }),
    ];
    const st = (n: string) => stateOfNumber(item(n), parts, [], ASSET, SITE);
    expect(st("N-1")).toEqual({ kind: "new" });
    expect(st("N-2")).toMatchObject({ kind: "catalog", part: { id: "2" } });
    expect(st("N-3")).toEqual({ kind: "new" });
  });

  it("with several parts takes the first by code for a catalog hit, the one that fits for a linked one, and counts the rest", () => {
    const parts = [
      part("1", "S-1", { code: "P-0010" }),
      part("2", "S-1", { code: "P-0002" }),
      part("3", "S-1", { code: "P-0030" }),
    ];
    expect(partsWithNumber("S-1", parts, SITE).map((p) => p.id)).toEqual(["2", "1", "3"]);
    expect(stateOfNumber(item("S-1"), parts, [], ASSET, SITE)).toMatchObject({
      kind: "catalog",
      part: { id: "2" },
      others: 2,
    });
    expect(stateOfNumber(item("S-1"), parts, [compat("3")], ASSET, SITE)).toMatchObject({
      kind: "linked",
      part: { id: "3" },
      others: 2,
    });
    // a row to another machine does not make it linked here
    expect(stateOfNumber(item("S-1"), parts, [compat("3", "OTHER")], ASSET, SITE).kind).toBe(
      "catalog",
    );
  });
});

describe("hidden numbers", () => {
  it("are told apart by codeKey, in the snapshot's order", () => {
    const parts = [item("a-1"), item("B-2"), item("C-3")];
    const r = splitHidden({ parts }, ["A-1", "C-3"]);
    expect(r.shown.map((i) => i.catalog)).toEqual(["B-2"]);
    expect(r.hidden.map((i) => i.catalog)).toEqual(["a-1", "C-3"]);
  });
});

describe("the words", () => {
  it("tells what a number is for, with the device's word once when all share it, and where it stands", () => {
    expect(
      forWords(
        item("x", {
          for: [
            { ref: "TS1", kind: "temperature controller" },
            { ref: "TS2", kind: "temperature controller" },
          ],
        }),
      ),
    ).toBe("TS1, TS2 (temperature controller)");
    expect(forWords(item("x", { for: [{ ref: "F1", kind: "fuse" }, { ref: "K2" }] }))).toBe(
      "F1 (fuse), K2",
    );
    expect(forWords(item("x"))).toBe("");
    expect(sheetsWords(item("x", { sheets: [{ doc: "d1", sheet: 4 }] }), ONE)).toBe("sheet 4");
    expect(sheetsWords(item("x", { sheets: [{ doc: "E", sheet: 4 }] }), TWO)).toBe("sheet 4 (E)");
    expect(sheetsWords(item("x", { sheets: [{ sheet: 4 }, { sheet: 6 }] }), ONE)).toBe(
      "sheets 4, 6",
    );
    expect(sheetsWords(item("x"), ONE)).toBe("");
  });

  it("writes the compatibility note as the contract words it, and clips it to 500", () => {
    const it1 = item("E5CC", {
      for: [
        { ref: "TS1", kind: "temperature controller" },
        { ref: "TS2", kind: "temperature controller" },
      ],
      sheets: [{ doc: "E", sheet: 4 }],
    });
    expect(compatibilityNote(it1, TWO)).toBe(
      "On the drawing: TS1, TS2 (temperature controller), sheet 4 (E), “Drive cabinet”.",
    );
    expect(compatibilityNote(item("A", { sheets: [{ sheet: 4 }] }), ONE)).toBe(
      "On the drawing: sheet 4, “Main panel” rev B.",
    );
    const long = compatibilityNote(
      item("A", { for: [{ ref: "R".repeat(400), kind: "k".repeat(300) }] }),
      ONE,
    );
    expect([...long]).toHaveLength(500);
    expect(long.endsWith("…")).toBe(true);
  });

  it("names a new part by its words, else maker and number, else the number, clipped to 200", () => {
    expect(newPartName(item("E5CC", { words: "Temperature controller", maker: "Omron" }))).toBe(
      "Temperature controller",
    );
    expect(newPartName(item("E5CC", { maker: "Omron" }))).toBe("Omron E5CC");
    expect(newPartName(item("E5CC"))).toBe("E5CC");
    expect([...newPartName(item("E5CC", { words: "w".repeat(300) }))]).toHaveLength(200);
  });

  it("describes a new part: where it was read, for what, who added it, when", () => {
    const text = newPartDescription(
      item("E5CC", { for: [{ ref: "TS1" }, { ref: "TS2" }], sheets: [{ doc: "E", sheet: 4 }] }),
      TWO,
      "Packer panel",
      Date.UTC(2026, 10, 5, 12),
    );
    expect(text).toBe(
      "On the drawing “Drive cabinet”, sheet 4 (E), for TS1, TS2. Added from LineKeeper device Packer panel on 2026-11-05.",
    );
  });
});

describe("the writes", () => {
  let n = 0;
  const ctx = (): AddContext => ({
    siteId: SITE,
    assetId: ASSET,
    documents: ONE,
    deviceName: "Packer panel",
    now: Date.UTC(2026, 10, 5),
    newId: () => `ID${++n}`,
  });

  it("Add to this machine is one compatibility row, no quantity", () => {
    const w = addToMachineWrite(item("F-20", { sheets: [{ sheet: 2 }] }), part("2", "F-20"), ctx());
    expect(w).toMatchObject({ entity: "part_compatibility", kind: "create" });
    expect(w.payload).toEqual({
      site_id: SITE,
      part_id: "2",
      asset_id: ASSET,
      note: "On the drawing: sheet 2, “Main panel” rev B.",
    });
    expect("qty" in w.payload).toBe(false);
  });

  it("Add as a new part is a part with no code and no stock fields, and its row to that part", () => {
    const [p, c] = addNewPartWrites(
      item("E5CC-QX3A5M-000", { maker: "Omron", words: "Temperature controller" }),
      ctx(),
    );
    expect(p?.entity).toBe("part");
    expect(p?.payload).toEqual({
      site_id: SITE,
      name: "Temperature controller",
      manufacturer: "Omron",
      manufacturer_part_no: "E5CC-QX3A5M-000",
      description:
        "On the drawing “Main panel” rev B. Added from LineKeeper device Packer panel on 2026-11-05.",
    });
    expect(c?.entity).toBe("part_compatibility");
    expect(c?.payload.part_id).toBe(p?.entity_id);
    expect(c?.payload.asset_id).toBe(ASSET);
    expect(addNewPartWrites(item("Q"), ctx()).length).toBe(2);
    // never a movement, a code, a cost or a vendor
    for (const key of ["code", "unit_cost", "min_qty", "vendor_id", "qty"]) {
      expect(key in (p?.payload ?? {})).toBe(false);
    }
  });

  it("Add all links numbers in the catalog, makes the new ones, and leaves the numbers already on the machine", () => {
    const parts = [part("1", "ON-1"), part("2", "CAT-2")];
    const rows = [compat("1")];
    const shown = [item("ON-1"), item("CAT-2"), item("NEW-3"), item("NEW-4")];
    const plan = addAllPlan(shown, (i) => stateOfNumber(i, parts, rows, ASSET, SITE));
    expect(plan.links.map((l) => l.item.catalog)).toEqual(["CAT-2"]);
    expect(plan.created.map((i) => i.catalog)).toEqual(["NEW-3", "NEW-4"]);
    const writes = addAllWrites(plan, ctx());
    expect(writes.map((w) => w.entity)).toEqual([
      "part_compatibility",
      "part",
      "part_compatibility",
      "part",
      "part_compatibility",
    ]);
  });
});

describe("hiding a number", () => {
  it("posts the number and answers the hidden keys; a refusal throws", async () => {
    const calls: Array<{ url: string; body: unknown }> = [];
    const ok = async (url: string, init?: RequestInit) => {
      calls.push({ url, body: JSON.parse(String(init?.body)) });
      return new Response(JSON.stringify({ hidden: ["F-20", 5] }), { status: 200 });
    };
    expect(await setNumberHidden("A1", "f-20", true, ok)).toEqual(["F-20"]);
    expect(calls[0]?.url).toMatch(/\/api\/assets\/A1\/drawing-parts\/hidden$/);
    expect(calls[0]?.body).toEqual({ catalog: "f-20", hidden: true });
    await expect(
      setNumberHidden("A1", "x", false, async () => new Response("{}", { status: 403 })),
    ).rejects.toThrow("403");
    await expect(
      setNumberHidden("A1", "x", false, async () => new Response("{}", { status: 200 })),
    ).rejects.toThrow();
  });
});
