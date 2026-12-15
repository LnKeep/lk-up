// The parts import planner (contracts §35): headers in English and Spanish, numbers as a
// spreadsheet writes them, codes unique in the file and on the site, compatible machines by asset
// code, opening stock as an adjustment (not a receipt: it is no spend), categories created first, 300
// rows under a second.

import {
  budgetStatus,
  csvNumber,
  lastMovementByPart,
  OPENING_STOCK_NOTE,
  type StateLike,
  type StateSource,
  spendInputFrom,
  spendLines,
  stockByPart,
  stockOf,
  stockValue,
  unitPriceText,
} from "@lkup/schema";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { formatCsv, parseCsv } from "./csv.ts";
import {
  autoMapPartColumns,
  type ExistingPart,
  type PartImportContext,
  partImportWrites,
  planPartImport,
  readNumber,
  splitCodes,
} from "./part-import.ts";

const SITE = "01J9ABCDEFGHJKMNPQRSTVWX01";
const OTHER = "01J9ABCDEFGHJKMNPQRSTVWX02";
const ROOM = "01J9ABCDEFGHJKMNPQRSTVWX03";
const PRESS = "01J9ABCDEFGHJKMNPQRSTVWX04";
const OVEN = "01J9ABCDEFGHJKMNPQRSTVWX05";

const ctx: PartImportContext = {
  sites: [
    { id: SITE, name: "Riverside plant", code: "RIV" },
    { id: OTHER, name: "Chicago", code: "CHI" },
  ],
  defaultSiteId: SITE,
  parts: [{ id: "p-old", site_id: SITE, code: "P-0001", deleted: false }],
  assets: [
    { id: PRESS, site_id: SITE, code: "A-0001" },
    { id: OVEN, site_id: OTHER, code: "A-0002" },
  ],
  categories: [{ id: "c-bearings", name: "Bearings" }],
  storerooms: new Map([[SITE, ROOM]]),
};

let counter = 0;
const newId = () => `01J9NEW${String(++counter).padStart(19, "0")}`;

describe("parts import planner", () => {
  it("matches English and Spanish headers, any case or accents", () => {
    expect(
      autoMapPartColumns([
        "Código",
        "Nombre",
        "Descripción",
        "Fabricante",
        "Número de pieza",
        "Unidad",
        "Costo",
        "Mínimo",
        "Ubicación",
        "Categoría",
        "Compatibles",
        "Existencias",
        "Planta",
      ]),
    ).toEqual([
      "code",
      "name",
      "description",
      "manufacturer",
      "part_no",
      "unit",
      "unit_cost",
      "min_qty",
      "bin",
      "category",
      "compatible",
      "stock",
      "site",
    ]);
    expect(autoMapPartColumns(["Part No", "Part", "Bin", "Qty", "Unit cost", "Fits"])).toEqual([
      "part_no",
      "name",
      "bin",
      "stock",
      "unit_cost",
      "compatible",
    ]);
  });

  it("reads numbers as spreadsheets write them and splits compatible codes", () => {
    expect(readNumber("12.5")).toBe(12.5);
    expect(readNumber("12,50")).toBe(12.5);
    expect(readNumber("1,200.00")).toBe(1200);
    expect(readNumber("$ 12.50")).toBe(12.5);
    expect(readNumber("1 200")).toBe(1200);
    expect(readNumber("")).toBeNull();
    expect(readNumber("many")).toBeUndefined();
    expect(readNumber("-3")).toBe(-3);
    expect(splitCodes("A-0001; a-0002 |A-0003")).toEqual(["A-0001", "a-0002", "A-0003"]);
  });

  it("plans clean rows, marks problems, creates categories, receipts the opening stock", () => {
    const { rows } = parseCsv(
      [
        "code;name;manufacturer;part no;unit;cost;minimum;bin;category;compatible;stock",
        "P-0002;Bearing 6205;SKF;6205-2RS1;pc;12,50;4;A-01;Bearings;A-0001;8",
        ";Seal 40x62x7;;;;6.4;2;A-02;Seals;a-0001;",
        "P-0001;Taken code;;;;;;;;;",
        "P-0003;Twice;;;;;;;;;1",
        "P-0003;Twice again;;;;;;;;;1",
        ";;;;;;;;;;",
        "P-0008;;;;;;;;;;",
        "P-0004;Bad numbers;;;;lots;-1;;;;2",
        "P-0005;Unknown machine;;;;;;;;A-0009;0",
        "P-0006;Other site;;;;;;;;A-0002;3",
      ].join("\r\n"),
    );
    const mapping = autoMapPartColumns(rows[0] ?? []);
    const plan = planPartImport(rows, mapping, ctx);
    expect(plan.rows).toHaveLength(9);
    const problems = Object.fromEntries(
      plan.rows.map((r) => [r.row, r.problems.map((p) => p.kind)]),
    );
    expect(problems).toEqual({
      2: [],
      3: [],
      4: ["code_exists"],
      5: ["duplicate_code"],
      6: ["duplicate_code"],
      8: ["name_missing"],
      9: ["not_a_number", "negative"],
      10: ["unknown_asset"],
      11: ["unknown_asset"],
    });
    expect(plan.categories.map((c) => c.name)).toEqual(["Seals"]);
    expect(plan.parts).toHaveLength(2);
    expect(plan.parts[0]).toMatchObject({
      row: 2,
      site_id: SITE,
      category: { id: "c-bearings" },
      payload: {
        name: "Bearing 6205",
        code: "P-0002",
        manufacturer: "SKF",
        manufacturer_part_no: "6205-2RS1",
        unit: "pc",
        unit_cost: 12.5,
        min_qty: 4,
        bin: "A-01",
      },
      compatible: [PRESS],
      opening: { storeroom_id: ROOM, qty: 8 },
    });
    expect(plan.parts[1]).toMatchObject({
      row: 3,
      payload: { name: "Seal 40x62x7", unit: "pc", unit_cost: 6.4, min_qty: 2, bin: "A-02" },
      compatible: [PRESS],
      opening: null,
    });

    const writes = partImportWrites(plan, newId);
    expect(writes.map((w) => `${w.entity}:${w.kind}:${w.step}`)).toEqual([
      "category:create:category",
      "part:create:part",
      "part:create:part",
      "part_compatibility:create:compatibility",
      "part_compatibility:create:compatibility",
      "inventory_movement:append:receipt",
    ]);
    const [category, bearing, seal, , , receipt] = writes;
    expect(bearing?.payload).toMatchObject({
      site_id: SITE,
      code: "P-0002",
      category_id: "c-bearings",
    });
    expect(seal?.payload.category_id).toBe(category?.entity_id);
    expect(receipt?.payload).toEqual({
      site_id: SITE,
      part_id: bearing?.entity_id,
      storeroom_id: ROOM,
      delta: 8,
      reason: "adjustment",
      note: "Opening stock",
      unit_cost_at: 12.5,
    });
  });

  it("contracts §67.1: a unit cost keeps up to four decimal places as typed; five are a problem, never rounded", () => {
    const { rows } = parseCsv(
      [
        "code,name,unit cost,stock",
        "P-0010,Washer M4,0.0351,100",
        'P-0011,Rivet,"0,035",',
        "P-0012,Too fine,0.03512,",
      ].join("\r\n"),
    );
    const plan = planPartImport(rows, autoMapPartColumns(rows[0] ?? []), ctx);
    expect(plan.rows.map((r) => r.problems)).toEqual([
      [],
      [],
      [{ kind: "too_many_decimals", field: "unit_cost", value: "0.03512" }],
    ]);
    expect(plan.parts.map((p) => p.payload.unit_cost)).toEqual([0.0351, 0.035]);
    const receipt = partImportWrites(plan, newId).find((w) => w.step === "receipt");
    expect(receipt?.payload).toMatchObject({ delta: 100, unit_cost_at: 0.0351 });
  });

  it("needs the site's storeroom for an opening stock, and knows a site by name or code", () => {
    const { rows } = parseCsv(
      ["name,site,stock", "Filter,Chicago,3", "Grease,CHI,", "Belt,Nowhere,1"].join("\n"),
    );
    const plan = planPartImport(rows, autoMapPartColumns(rows[0] ?? []), ctx);
    expect(plan.rows.map((r) => r.problems.map((p) => p.kind))).toEqual([
      ["storeroom_missing"],
      [],
      ["unknown_site"],
    ]);
    expect(plan.parts[0]).toMatchObject({ site_id: OTHER, opening: null });
  });

  it("plans 300 rows with compatibility and stock well under a second (4.3 item 1 for parts)", () => {
    const lines = [
      "Código,Nombre,Fabricante,Número de pieza,Unidad,Costo,Mínimo,Ubicación,Categoría,Compatibles,Existencias",
    ];
    for (let i = 1; i <= 300; i++) {
      const bin = `${"ABC"[i % 3]}-${String((i % 12) + 1).padStart(2, "0")}`;
      lines.push(
        `SP-${String(i).padStart(4, "0")},Part ${i},Maker ${i % 7},MPN-${i},pc,${(i % 50) + 0.5},${i % 5},${bin},Cat ${i % 4},A-0001,${i % 10}`,
      );
    }
    const { rows } = parseCsv(lines.join("\r\n"));
    const started = performance.now();
    const plan = planPartImport(rows, autoMapPartColumns(rows[0] ?? []), ctx);
    const writes = partImportWrites(plan, newId);
    expect(performance.now() - started).toBeLessThan(1000);
    expect(plan.rows).toHaveLength(300);
    expect(plan.rows.every((r) => r.problems.length === 0)).toBe(true);
    expect(plan.categories).toHaveLength(4);
    expect(plan.parts).toHaveLength(300);
    // 4 categories + 300 parts + 300 compatibility rows + 270 receipts (stock 0 gets none)
    expect(writes).toHaveLength(4 + 300 + 300 + 270);
    expect(writes.filter((w) => w.step === "receipt")).toHaveLength(270);
    expect(new Set(writes.map((w) => w.entity_id)).size).toBe(writes.length);
  });
});

describe("parts import — maximum and whole numbers (contracts §72)", () => {
  it("reads a maximum column, refuses one below the minimum and fractions for a counted unit", () => {
    expect(autoMapPartColumns(["Name", "Min", "Max", "Máximo"])).toEqual([
      "name",
      "min_qty",
      "max_qty",
      null,
    ]);
    const { rows } = parseCsv(
      [
        "name,unit,minimum,maximum,stock",
        "Belt,pc,10,50,4",
        "Seal,pc,10,5,",
        "Oil,L,2.5,10.5,3.25",
        "Washer,box,1.5,2,",
        "Pin,pair,,,0.5",
        "Hose,m,,7.5,",
      ].join("\n"),
    );
    const plan = planPartImport(rows, autoMapPartColumns(rows[0] ?? []), ctx);
    expect(plan.rows.map((r) => r.problems)).toEqual([
      [],
      [{ kind: "max_below_min" }],
      [],
      [{ kind: "not_whole", field: "min_qty", unit: "box" }],
      [{ kind: "not_whole", field: "stock", unit: "pair" }],
      [],
    ]);
    expect(plan.parts.map((p) => [p.payload.name, p.payload.max_qty])).toEqual([
      ["Belt", 50],
      ["Oil", 10.5],
      ["Hose", 7.5],
    ]);
  });

  it("an update checks the maximum against the stored minimum and leaves an unchanged fraction alone", () => {
    const part: ExistingPart = { ...stored, min_qty: 4.5, max_qty: 10 };
    const plan = (cells: string[]) =>
      planPartImport(
        [["code", "name", "minimum", "maximum"], cells],
        ["code", "name", "min_qty", "max_qty"],
        { ...upsertCtx, parts: [part] },
      ).rows[0];
    // the stored minimum is 4.5: a maximum of 3 is below it
    expect(plan(["P-0001", "Bearing 6204", "", "3"])?.problems).toEqual([
      { kind: "max_below_min" },
    ]);
    // the stored fraction (from before §72.3) is not a change, so not a problem
    expect(plan(["P-0001", "Bearing 6204", "4.5", "12"])?.changes.map((c) => c.field)).toEqual([
      "max_qty",
    ]);
    // a new fraction for pieces is
    expect(plan(["P-0001", "Bearing 6204", "5.5", ""])?.problems).toEqual([
      { kind: "not_whole", field: "min_qty", unit: "pc" },
    ]);
  });
});

// ----- contracts §71: the update mode ------------------------------------------------------------

const stored: ExistingPart = {
  id: "p-old",
  site_id: SITE,
  code: "P-0001",
  deleted: false,
  name: "Bearing 6204",
  description: null,
  manufacturer: "SKF",
  manufacturer_part_no: "6204-2RS",
  unit: "pc",
  unit_cost: 4.5,
  min_qty: 4,
  bin: "A-01",
  category_id: "c-bearings",
};
const upsertCtx: PartImportContext = {
  ...ctx,
  mode: "update",
  parts: [stored, { id: "p-gone", site_id: SITE, code: "P-GONE", deleted: true }],
  compat: [{ part_id: "p-old", asset_id: PRESS }],
};

describe("parts import — update mode (contracts §71)", () => {
  it("mode off keeps the old answer for an existing code", () => {
    const rows = [
      ["code", "name"],
      ["P-0001", "Bearing"],
    ];
    const plan = planPartImport(rows, autoMapPartColumns(rows[0] ?? []), {
      ...upsertCtx,
      mode: "report",
    });
    expect(plan.rows.map((r) => [r.action, r.problems.map((p) => p.kind)])).toEqual([
      ["problem", ["code_exists"]],
    ]);
  });

  it("updates the differing non-empty fields, adds missing compatible machines, ignores stock", () => {
    const rows = [
      [
        "code",
        "name",
        "unit",
        "unit cost",
        "minimum",
        "bin",
        "manufacturer",
        "stock",
        "compatible",
      ],
      ["p-0001", "Bearing 6204", "", "4.7500", "4", "", "", "99", "A-0001; A-0001"],
      ["P-0001", "Bearing 6204 (2RS)", "pc", "4.5", "6", "B-02", "SKF", "", ""],
    ];
    // two rows with one code: both refused, as before
    const twice = planPartImport(rows, autoMapPartColumns(rows[0] ?? []), upsertCtx);
    expect(twice.rows.map((r) => r.problems.map((p) => p.kind))).toEqual([
      ["duplicate_code"],
      ["duplicate_code"],
    ]);
    const one = [rows[0] ?? [], rows[1] ?? []];
    const plan = planPartImport(one, autoMapPartColumns(rows[0] ?? []), upsertCtx);
    expect(plan.rows[0]?.action).toBe("update");
    expect(plan.rows[0]?.changes.map((c) => [c.field, c.from, c.to])).toEqual([
      ["unit_cost", "4.5", "4.75"],
    ]);
    expect(plan.parts).toEqual([]);
    const second = planPartImport(
      [rows[0] ?? [], rows[2] ?? []],
      autoMapPartColumns(rows[0] ?? []),
      {
        ...upsertCtx,
        compat: [],
      },
    );
    expect(second.rows[0]?.changes.map((c) => c.field)).toEqual(["name", "min_qty", "bin"]);
    const writes = partImportWrites(second, newId);
    expect(writes.map((w) => [w.step, w.entity_id, w.payload])).toEqual([
      ["update", "p-old", { name: "Bearing 6204 (2RS)", min_qty: 6, bin: "B-02" }],
    ]);
    // a compatible machine the part lacks is linked; one it has is not linked twice
    const link = planPartImport(
      [
        ["code", "compatible", "name"],
        ["P-0001", "A-0001", "Bearing 6204"],
      ],
      ["code", "compatible", "name"],
      { ...upsertCtx, compat: [] },
    );
    expect(partImportWrites(link, newId).map((w) => [w.step, w.payload])).toEqual([
      ["compatibility", { site_id: SITE, part_id: "p-old", asset_id: PRESS }],
    ]);
    const linked = planPartImport(
      [
        ["code", "compatible", "name"],
        ["P-0001", "A-0001", "Bearing 6204"],
      ],
      ["code", "compatible", "name"],
      upsertCtx,
    );
    expect(linked.rows[0]?.action).toBe("unchanged");
  });

  it("contracts §76.3: an empty site cell or «All sites» keys among the org-wide parts", () => {
    const orgCtx: PartImportContext = {
      ...ctx,
      mode: "update",
      parts: [
        { id: "p-old", site_id: SITE, code: "P-0001", deleted: false, name: "Bearing" },
        { id: "p-org", site_id: null, code: "SH-1", deleted: false, name: "Shared belt" },
        { id: "p-org8", site_id: null, code: "SH-8", deleted: false, name: "Shared nut" },
      ],
      allSitesLabels: ["Todos los sitios"],
    };
    const rows = [
      ["code", "name", "site", "compatible", "stock"],
      ["sh-1", "Shared belt XL", "", "", ""],
      ["SH-2", "Grease", "All sites", "A-0002", "4"],
      ["SH-3", "Oil", "todos los sitios", "", ""],
      ["P-0001", "Bearing org", "", "", ""],
      ["sh-8", "Nut at Riverside", "Riverside plant", "", ""],
    ];
    const plan = planPartImport(rows, autoMapPartColumns(rows[0] ?? []), orgCtx);
    expect(plan.rows.map((r) => [r.action, r.problems.map((p) => p.kind)])).toEqual([
      ["update", []],
      ["new", []],
      ["new", []],
      // a site part's code is taken for an org-wide row, and the other way round
      ["problem", ["code_exists"]],
      ["problem", ["code_exists"]],
    ]);
    expect(plan.updates.map((u) => [u.id, u.site_id, u.patch])).toEqual([
      ["p-org", null, { name: "Shared belt XL" }],
    ]);
    let n = 0;
    const writes = partImportWrites(plan, () => `id-${++n}`);
    expect(writes.map((w) => [w.step, w.payload.site_id])).toEqual([
      ["part", null],
      ["part", null],
      ["update", undefined],
      // the machine of another site: the row sits on the machine's site
      ["compatibility", OTHER],
      // the opening stock: the storeroom of the site for rows without one
      ["receipt", SITE],
    ]);
    expect(writes[4]?.payload).toMatchObject({ storeroom_id: ROOM, delta: 4 });
    // a file without a site column keeps the site for rows without one
    const plain = planPartImport(
      [
        ["code", "name"],
        ["N-1", "Nut"],
      ],
      ["code", "name"],
      orgCtx,
    );
    expect(plain.parts.map((p) => p.site_id)).toEqual([SITE]);
    // an org-wide row and a site row of the file share no code
    const twice = planPartImport(
      [
        ["code", "name", "site"],
        ["X-1", "One", ""],
        ["x-1", "Two", "Chicago"],
      ],
      ["code", "name", "site"],
      orgCtx,
    );
    expect(twice.rows.map((r) => r.problems.map((p) => p.kind))).toEqual([
      ["duplicate_code"],
      ["duplicate_code"],
    ]);
    // without the right to write org-wide parts the row is not allowed
    const denied = planPartImport(
      [
        ["code", "name", "site"],
        ["Y-1", "One", "All sites"],
      ],
      ["code", "name", "site"],
      { ...orgCtx, orgWide: false },
    );
    expect(denied.rows[0]?.problems).toEqual([{ kind: "not_allowed", site: "All sites" }]);
  });

  it("refuses a deleted code, a site the person may not write, a refused update", () => {
    const rows = [
      ["code", "name", "site"],
      ["P-GONE", "Ghost", "Riverside plant"],
      ["P-9", "Elsewhere", "Dallas"],
      ["P-0001", "Renamed", "Riverside plant"],
    ];
    const plan = planPartImport(rows, autoMapPartColumns(rows[0] ?? []), {
      ...upsertCtx,
      knownSites: [...ctx.sites, { id: "S-DAL", name: "Dallas", code: null }],
      mayUpdate: () => false,
    });
    expect(plan.rows.map((r) => r.problems)).toEqual([
      [{ kind: "deleted_exists", code: "P-GONE" }],
      [{ kind: "not_allowed", site: "Dallas" }],
      [{ kind: "not_allowed", site: "Riverside plant" }],
    ]);
    expect(partImportWrites(plan, newId)).toEqual([]);
  });

  it("importing the parts export back with Update sends no op (property)", () => {
    // Words with no edge spaces and no formula-like first character (see the As built of §71).
    const word = fc.stringMatching(/^[A-Za-zÁéñ0-9][A-Za-zÁéñ0-9 ,"]{0,10}[A-Za-zÁéñ0-9]$/);
    const part = fc.record({
      name: word,
      manufacturer: fc.option(word, { nil: null }),
      part_no: fc.option(word, { nil: null }),
      unit: fc.option(fc.constantFrom("pc", "L", "kg", "m"), { nil: null }),
      unit_cost: fc.option(
        fc.integer({ min: 0, max: 10_000_000 }).map((n) => n / 10_000),
        {
          nil: null,
        },
      ),
      min_qty: fc.option(
        fc.integer({ min: 0, max: 100_000 }).map((n) => n / 100),
        { nil: null },
      ),
      // contracts §72.1: the maximum, at or above the minimum (the invariant)
      extra: fc.option(
        fc.integer({ min: 0, max: 100_000 }).map((n) => n / 100),
        { nil: null },
      ),
      bin: fc.option(word, { nil: null }),
      category: fc.option(fc.constantFrom("c-bearings", "c-seals"), { nil: null }),
      fits: fc.subarray([PRESS]),
      stock: fc.integer({ min: 0, max: 500 }),
      // contracts §76: an org-wide part exports an empty site and keys back among org-wide parts
      orgWide: fc.boolean(),
    });
    fc.assert(
      fc.property(fc.array(part, { minLength: 1, maxLength: 10 }), (generated) => {
        const categories = [
          { id: "c-bearings", name: "Bearings" },
          { id: "c-seals", name: "Seals" },
        ];
        const parts: ExistingPart[] = generated.map((g, i) => ({
          id: `p${i}`,
          site_id: g.orgWide ? null : SITE,
          code: `P-${i}`,
          deleted: false,
          name: g.name,
          description: null,
          manufacturer: g.manufacturer,
          manufacturer_part_no: g.part_no,
          ...(g.unit === null ? {} : { unit: g.unit }),
          unit_cost: g.unit_cost,
          min_qty: g.min_qty,
          max_qty: g.extra === null ? null : Math.round(((g.min_qty ?? 0) + g.extra) * 100) / 100,
          bin: g.bin,
          category_id: g.category,
        }));
        const compat = generated.flatMap((g, i) =>
          g.fits.map((asset_id) => ({ part_id: `p${i}`, asset_id })),
        );
        // `/api/export/parts.csv` (CSV_COLUMNS.parts of apps/server/src/sync/export.ts)
        const header = [
          "code",
          "name",
          "manufacturer",
          "part_no",
          "unit",
          "unit_cost",
          "min_qty",
          "max_qty",
          "bin",
          "stock",
          "category",
          "compatible_assets",
          "site",
          "id",
        ];
        const records = parts.map((p, i) => [
          p.code ?? "",
          p.name ?? "",
          p.manufacturer ?? "",
          p.manufacturer_part_no ?? "",
          p.unit ?? "pc",
          unitPriceText(p.unit_cost),
          csvNumber(p.min_qty ?? null),
          csvNumber(p.max_qty ?? null),
          p.bin ?? "",
          csvNumber(generated[i]?.stock ?? 0),
          categories.find((c) => c.id === p.category_id)?.name ?? "",
          (generated[i]?.fits ?? []).map(() => "A-0001").join(";"),
          p.site_id === null ? "" : "Riverside plant",
          p.id,
        ]);
        const rows = parseCsv(formatCsv([header, ...records])).rows;
        const plan = planPartImport(rows, autoMapPartColumns(rows[0] ?? []), {
          ...ctx,
          mode: "update",
          parts,
          categories,
          compat,
        });
        expect(plan.rows.map((r) => [r.action, r.problems, r.changes])).toEqual(
          plan.rows.map(() => ["unchanged", [], []]),
        );
        expect(partImportWrites(plan, newId)).toEqual([]);
      }),
      { numRuns: 150 },
    );
  });
});

// Review H1 of §122: a plant that imports its catalogue with the stock it already has did not buy that
// stock this year. The import writes it as an adjustment, so it never reaches the budget as spend; the
// receipts older builds wrote with the same note are skipped by the spend rule itself.
describe("parts import — opening stock is no budget spend (contracts §122.5)", () => {
  const NOW = Date.UTC(2026, 9, 4, 17);
  const stateOf = (entity: string, id: string, fields: Record<string, unknown>): StateLike =>
    ({ entity, cls: "row", entity_id: id, fields, retracted_by: null }) as unknown as StateLike;
  const sourceOf = (states: StateLike[]): StateSource => ({
    all: (entity) => states.filter((s) => (s as unknown as { entity: string }).entity === entity),
    get: (entity, id) =>
      states.find(
        (s) => (s as unknown as { entity: string }).entity === entity && s.entity_id === id,
      ),
  });
  const spentOf = (states: StateLike[]) =>
    budgetStatus({
      siteId: SITE,
      year: 2026,
      timeZone: "UTC",
      startMonth: 1,
      now: NOW,
      budgets: [{ id: "b1", site_id: SITE, year: 2026, gl_code_id: null, amount: 5000 }],
      spend: spendLines(spendInputFrom(sourceOf(states))),
      committed: [],
      codeOf: (id) => id,
    }).total;

  it("400 bearings at 25.00 imported with a stock column: an adjustment, nothing spent", () => {
    const { rows } = parseCsv(
      ["code,name,unit cost,stock", "BRG-1,Bearing,25.00,400"].join("\r\n"),
    );
    const plan = planPartImport(rows, autoMapPartColumns(rows[0] ?? []), ctx);
    const writes = partImportWrites(plan, newId);
    const opening = writes.find((w) => w.entity === "inventory_movement");
    expect(opening?.payload).toMatchObject({
      reason: "adjustment",
      note: OPENING_STOCK_NOTE,
      delta: 400,
      unit_cost_at: 25,
    });
    expect(writes.filter((w) => w.entity === "inventory_movement")).toHaveLength(1);
    const total = spentOf([
      stateOf("inventory_movement", opening?.entity_id ?? "", {
        ...opening?.payload,
        at: NOW - 1000,
        by: "x",
      }),
    ]);
    expect(total.spent).toBe(0);
    expect(total.remaining).toBe(5000);
  });

  it("the stock readers do not mind the reason: on hand, last movement and the value of the stock", () => {
    const { rows } = parseCsv(
      ["code,name,unit cost,stock", "BRG-1,Bearing,25.00,400"].join("\r\n"),
    );
    const writes = partImportWrites(
      planPartImport(rows, autoMapPartColumns(rows[0] ?? []), ctx),
      newId,
    );
    const part = writes.find((w) => w.entity === "part");
    const opening = writes.find((w) => w.entity === "inventory_movement");
    const movement = {
      part_id: String(opening?.payload.part_id),
      storeroom_id: String(opening?.payload.storeroom_id),
      delta: Number(opening?.payload.delta),
      reason: String(opening?.payload.reason),
      at: NOW - 1000,
      retracted_by: null,
    };
    expect(stockOf(stockByPart([movement]), part?.entity_id ?? "")).toBe(400);
    expect(lastMovementByPart([movement]).get(part?.entity_id ?? "")).toBe(NOW - 1000);
    // the value of the stock is the part's unit cost times the quantity; no movement's cost is read
    expect(stockValue(400, 25)).toBe(10000);
  });

  it("the receipt an older build wrote for the same opening stock is skipped too", () => {
    const legacy = stateOf("inventory_movement", "legacy", {
      site_id: SITE,
      part_id: "p1",
      storeroom_id: ROOM,
      delta: 400,
      reason: "receipt",
      note: "Opening stock",
      unit_cost_at: 25,
      at: NOW - 1000,
      by: "x",
    });
    expect(spentOf([legacy]).spent).toBe(0);
  });
});
