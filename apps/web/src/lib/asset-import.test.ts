import { csvNumber, moneyText } from "@lkup/schema";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  type AssetImportContext,
  autoMapAssetColumns,
  type ExistingAsset,
  importWrites,
  planAssetImport,
  splitPath,
} from "./asset-import.ts";
import type { LocationRow, SiteRow } from "./asset-tree.ts";
import { formatCsv, parseCsv } from "./csv.ts";
import type { CurrentValue, ImportCustomDef } from "./import-upsert.ts";
import { dateInZone } from "./wo-form.ts";

const SITE = "01J9Z3M4Q8R2T6V0W5X7Y9ZS01";
const SITE_B = "01J9Z3M4Q8R2T6V0W5X7Y9ZS02";

const baseCtx: AssetImportContext = {
  sites: [
    { id: SITE, name: "Main plant", code: "MP" },
    { id: SITE_B, name: "Planta Norte", code: null },
  ],
  defaultSiteId: SITE,
  locations: [
    { id: "L-HALL", site_id: SITE, parent_id: null, name: "Hall 1", code: "H1" },
    { id: "L-LINE1", site_id: SITE, parent_id: "L-HALL", name: "Line 1", code: null },
  ],
  assets: [
    { id: "X-OLD", site_id: SITE, code: "OLD-1", deleted: false },
    { id: "X-GONE", site_id: SITE, code: "GONE-1", deleted: true },
    { id: "X-NORTH", site_id: SITE_B, code: "N-1", deleted: false },
  ],
};

let seq = 0;
const newId = () => `ID${String(++seq).padStart(4, "0")}`;

describe("header auto-match (English and Spanish)", () => {
  it("matches every field in both languages, any case or accents, each once", () => {
    expect(
      autoMapAssetColumns([
        "Name",
        "CODE",
        "Location",
        "parent",
        "Kind",
        "Manufacturer",
        "Model",
        "Serial number",
        "Status",
        "Criticality",
        "Site",
        "Notes",
      ]),
    ).toEqual([
      "name",
      "code",
      "location",
      "parent",
      "kind",
      "manufacturer",
      "model",
      "serial",
      "status",
      "criticality",
      "site",
      null,
    ]);
    expect(
      autoMapAssetColumns([
        "Nombre",
        "Código",
        "Ubicación",
        "Padre",
        "Tipo",
        "Fabricante",
        "Modelo",
        "Número de serie",
        "Estado",
        "Criticidad",
        "Planta",
        "nombre",
      ]),
    ).toEqual([
      "name",
      "code",
      "location",
      "parent",
      "kind",
      "manufacturer",
      "model",
      "serial",
      "status",
      "criticality",
      "site",
      null,
    ]);
  });

  it("splits location paths on '/'", () => {
    expect(splitPath(" Hall 1 /Line 2/ / Cell 3 ")).toEqual(["Hall 1", "Line 2", "Cell 3"]);
    expect(splitPath("")).toEqual([]);
  });
});

describe("planAssetImport (contracts §21)", () => {
  it("plans 150 rows: new locations once, parents by code, problems per row, writes in order", () => {
    const header = [
      "Name",
      "Code",
      "Location",
      "Parent",
      "Kind",
      "Status",
      "Criticality",
      "Serial",
    ];
    const rows: string[][] = [header];
    // 30 machines over 3 halls × 2 lines (two new halls, one existing), 4 parts under each machine.
    for (let m = 1; m <= 30; m++) {
      const hall = ((m - 1) % 3) + 1;
      const line = ((m - 1) % 2) + 1;
      rows.push([
        `Machine ${m}`,
        `M-${m}`,
        `Hall ${hall} / Line ${line}`,
        "",
        "machine",
        m % 10 === 0 ? "down" : "operational",
        m % 3 === 0 ? "high" : "",
        `SN-${m}`,
      ]);
      for (let p = 1; p <= 4; p++) {
        rows.push([`Part ${m}.${p}`, `M-${m}-${p}`, "", `M-${m}`, "sub-assembly", "", "", ""]);
      }
    }
    expect(rows.length - 1).toBe(150);
    // Problems: a duplicate code, an unknown status, a missing parent, a parent loop, a code the
    // site already has, a child of a refused row, a missing name, an existing parent.
    rows[2] = ["Part 1.1", "M-1-2", "", "M-1", "sub_assembly", "", "", ""]; // duplicate of row 3
    rows[6] = ["Machine 2", "M-2", "Hall 2 / Line 2", "", "machine", "broken", "", ""];
    rows[12] = ["Part 3.1", "M-3-1", "", "NOPE-9", "position", "", "", ""];
    rows[13] = ["Part 3.2", "M-3-2", "", "M-3-3", "position", "", "", ""];
    rows[14] = ["Part 3.3", "M-3-3", "", "M-3-2", "position", "", "", ""];
    rows[17] = ["Part 4.1", "OLD-1", "", "M-4", "", "", "", ""];
    rows[22] = ["", "M-5-1", "", "M-5", "", "", "", ""];
    rows[23] = ["Part 5.2", "M-5-2", "", "OLD-1", "", "", "", ""];

    // through the CSV text, as the page does
    const parsed = parseCsv(formatCsv(rows, ";")).rows;
    const plan = planAssetImport(parsed, autoMapAssetColumns(parsed[0] ?? []), baseCtx);
    expect(plan.rows).toHaveLength(150);
    const problemsOf = (row: number) =>
      plan.rows.find((r) => r.row === row)?.problems.map((p) => p.kind) ?? [];
    expect(problemsOf(3)).toEqual(["duplicate_code"]);
    expect(problemsOf(4)).toEqual(["duplicate_code"]);
    expect(problemsOf(7)).toEqual(["unknown_value"]);
    // Machine 2's parts point at a refused row
    for (const row of [8, 9, 10, 11]) expect(problemsOf(row)).toEqual(["parent_not_imported"]);
    expect(problemsOf(13)).toEqual(["parent_not_found"]);
    expect(problemsOf(14)).toEqual(["parent_cycle"]);
    expect(problemsOf(15)).toEqual(["parent_cycle"]);
    expect(problemsOf(18)).toEqual(["code_exists"]);
    expect(problemsOf(23)).toEqual(["name_missing"]);
    expect(problemsOf(24)).toEqual([]);
    const refused = plan.rows.filter((r) => r.problems.length > 0).map((r) => r.row);
    expect(refused).toEqual([3, 4, 7, 8, 9, 10, 11, 13, 14, 15, 18, 23]);
    expect(plan.assets).toHaveLength(150 - refused.length);

    // Hall 1 and Hall 1 / Line 1 exist; Hall 1 / Line 2, Hall 2 (+2 lines), Hall 3 (+2) are new,
    // in the order the clean rows first need them (Machine 2 is refused; Machine 8 is in its place).
    expect(plan.locations.map((l) => l.path)).toEqual([
      "Hall 3",
      "Hall 3 / Line 1",
      "Hall 1 / Line 2",
      "Hall 2",
      "Hall 2 / Line 1",
      "Hall 3 / Line 2",
      "Hall 2 / Line 2",
    ]);
    expect(plan.locations.find((l) => l.path === "Hall 1 / Line 2")?.parent).toEqual({
      id: "L-HALL",
    });

    const writes = importWrites(plan, newId);
    const steps = writes.map((w) => w.step);
    expect(steps.filter((s) => s === "location")).toHaveLength(7);
    expect(steps.filter((s) => s === "asset")).toHaveLength(plan.assets.length);
    // every clean part has a parent link; machines have none
    const parts = plan.assets.filter((a) => a.parent !== null);
    expect(steps.filter((s) => s === "parent")).toHaveLength(parts.length);
    expect(steps.indexOf("asset")).toBe(7);
    expect(steps.lastIndexOf("location")).toBeLessThan(steps.indexOf("asset"));
    expect(steps.lastIndexOf("asset")).toBeLessThan(steps.indexOf("parent"));
    // a location's parent was written before it; an asset names a location written earlier
    const written = new Set<string>(["L-HALL", "L-LINE1"]);
    for (const w of writes) {
      for (const key of ["parent_id", "location_id"] as const) {
        const ref = w.payload[key];
        if (typeof ref === "string" && !ref.startsWith("X-")) expect(written.has(ref)).toBe(true);
      }
      written.add(w.entity_id);
    }
    // Machine 1 in Hall 1 / Line 1 (existing), with its fields
    const m1 = writes.find((w) => w.payload.code === "M-1");
    expect(m1?.payload).toMatchObject({
      site_id: SITE,
      name: "Machine 1",
      kind: "machine",
      status: "operational",
      serial: "SN-1",
      location_id: "L-LINE1",
    });
    expect(writes.find((w) => w.payload.code === "M-10")?.payload.status).toBe("down");
    expect(writes.find((w) => w.payload.code === "M-3")?.payload.criticality).toBe("high");
    expect(writes.find((w) => w.payload.code === "M-4-2")?.payload.kind).toBe("sub_assembly");
    // Part 5.2 hangs under the existing OLD-1
    const p52 = writes.find((w) => w.payload.code === "M-5-2");
    expect(
      writes.find((w) => w.step === "parent" && w.entity_id === p52?.entity_id)?.payload,
    ).toEqual({ parent_id: "X-OLD" });
  });

  it("reads Spanish values and sites by name or code, and refuses unknown ones", () => {
    const rows = [
      ["nombre", "tipo", "estado", "criticidad", "planta", "ubicación", "código"],
      ["Bomba", "Máquina", "Parado", "Alta", "planta norte", "Nave A", ""],
      ["Motor", "subconjunto", "fuera de servicio", "media", "MP", "", "MOT-1"],
      ["Sensor", "posición", "Operativo", "baja", "", "H1", ""],
      ["Robot", "robot", "", "", "", "", ""],
      ["Crane", "", "", "", "Elsewhere", "", ""],
      ["", "", "", "", "", "", ""],
    ];
    const plan = planAssetImport(rows, autoMapAssetColumns(rows[0] ?? []), baseCtx);
    expect(plan.rows.map((r) => r.row)).toEqual([2, 3, 4, 5, 6]);
    expect(
      plan.assets.map((a) => [
        a.payload.name,
        a.payload.kind,
        a.payload.status,
        a.payload.criticality,
        a.site_id,
      ]),
    ).toEqual([
      ["Bomba", "machine", "down", "high", SITE_B],
      ["Motor", "sub_assembly", "down", "medium", SITE],
      ["Sensor", "position", "operational", "low", SITE],
    ]);
    // "Nave A" is new on the northern site; "H1" is the code of the existing hall
    expect(plan.locations).toEqual([
      { key: expect.any(String), site_id: SITE_B, name: "Nave A", parent: null, path: "Nave A" },
    ]);
    expect(plan.assets[2]?.location).toEqual({ id: "L-HALL" });
    expect(plan.rows[3]?.problems).toEqual([
      { kind: "unknown_value", field: "kind", value: "robot" },
    ]);
    expect(plan.rows[4]?.problems).toEqual([
      { kind: "unknown_value", field: "site", value: "Elsewhere" },
    ]);
  });

  it("refuses a deleted asset's code, a parent on another site, too long values", () => {
    const rows = [
      ["name", "code", "parent", "site", "model"],
      ["Ghost", "GONE-1", "", "", ""],
      ["Child", "", "N-1", "", ""],
      ["Long", "", "", "", "m".repeat(201)],
      ["Northern child", "", "N-1", "Planta Norte", ""],
      ["Under a deleted one", "", "GONE-1", "", ""],
    ];
    const plan = planAssetImport(rows, autoMapAssetColumns(rows[0] ?? []), baseCtx);
    expect(plan.rows.map((r) => r.problems)).toEqual([
      [{ kind: "code_exists", code: "GONE-1" }],
      [{ kind: "parent_other_site", parent: "N-1" }],
      [{ kind: "too_long", field: "model" }],
      [],
      [{ kind: "parent_not_imported", row: 2 }],
    ]);
    expect(plan.assets.map((a) => a.parent)).toEqual([{ id: "X-NORTH" }]);
  });

  it("a row whose code is already on the site still parents the file's children", () => {
    const rows = [
      ["name", "code", "parent"],
      ["Old again", "OLD-1", ""],
      ["New child", "NEW-1", "OLD-1"],
    ];
    const plan = planAssetImport(rows, autoMapAssetColumns(rows[0] ?? []), baseCtx);
    expect(plan.rows.map((r) => r.problems.map((p) => p.kind))).toEqual([["code_exists"], []]);
    expect(plan.assets[0]?.parent).toEqual({ id: "X-OLD" });
  });

  it("categories by name: existing ones reused, unknown ones created first (contracts §28)", () => {
    const rows = [
      ["Nombre", "Categoría", "Código"],
      ["Wrapper", "Packaging", "W-1"],
      ["Labeller", "  packaging ", "W-2"],
      ["Chiller", "Utilidades", "C-1"],
      ["Boiler", "UTILIDADES", "C-2"],
      ["Compressor", "", "C-3"],
      ["Broken", "x".repeat(81), "B-1"],
      ["Refused", "Nueva", "W-1"],
    ];
    const mapping = autoMapAssetColumns(rows[0] ?? []);
    expect(mapping).toEqual(["name", "category", "code"]);
    const plan = planAssetImport(rows, mapping, {
      ...baseCtx,
      categories: [{ id: "CAT-PACK", name: "Packaging" }],
    });
    expect(plan.rows.map((r) => r.problems.map((p) => p.kind))).toEqual([
      ["duplicate_code"],
      [],
      [],
      [],
      [],
      ["too_long"],
      ["duplicate_code"],
    ]);
    // one new category for both spellings; nothing for the refused rows
    expect(plan.categories).toEqual([{ key: "utilidades", name: "Utilidades" }]);
    expect(plan.assets.map((a) => [a.payload.name, a.category])).toEqual([
      ["Labeller", { id: "CAT-PACK" }],
      ["Chiller", { key: "utilidades" }],
      ["Boiler", { key: "utilidades" }],
      ["Compressor", null],
    ]);
    const writes = importWrites(plan, newId);
    expect(writes.map((w) => w.step)).toEqual(["category", "asset", "asset", "asset", "asset"]);
    const created = writes[0];
    expect(created).toMatchObject({
      entity: "category",
      kind: "create",
      payload: { name: "Utilidades", applies_to: "asset" },
    });
    const byName = (name: string) => writes.find((w) => w.payload.name === name)?.payload;
    expect(byName("Labeller")?.category_id).toBe("CAT-PACK");
    expect(byName("Chiller")?.category_id).toBe(created?.entity_id);
    expect(byName("Boiler")?.category_id).toBe(created?.entity_id);
    expect(byName("Compressor")).not.toHaveProperty("category_id");
  });

  it("with no name column every row is refused", () => {
    const rows = [["code"], ["A-1"], ["A-2"]];
    const plan = planAssetImport(rows, autoMapAssetColumns(rows[0] ?? []), baseCtx);
    expect(plan.assets).toEqual([]);
    expect(plan.rows.every((r) => r.problems[0]?.kind === "name_missing")).toBe(true);
  });
});

// ----- contracts §71: the update mode ------------------------------------------------------------

const VOLTAGE: ImportCustomDef = {
  id: "DEF-VOLT",
  key: "voltage",
  label: "Voltage",
  kind: "select",
  options: ["230 V", "400 V"],
};
const COMMISSIONED: ImportCustomDef = {
  id: "DEF-COMM",
  key: "commissioned",
  label: "Commissioned",
  kind: "date",
  options: [],
};
const NOON_UTC_0315 = Date.UTC(2024, 2, 15, 12);

const upsertCtx: AssetImportContext = {
  ...baseCtx,
  mode: "update",
  knownSites: [...baseCtx.sites, { id: "SITE-C", name: "Planta Sur", code: "PS" }],
  categories: [
    { id: "CAT-PACK", name: "Packaging" },
    { id: "CAT-UTIL", name: "Utilities" },
  ],
  assets: [
    {
      id: "X-OLD",
      site_id: SITE,
      code: "OLD-1",
      deleted: false,
      name: "Old press",
      kind: "machine",
      status: "operational",
      criticality: "low",
      manufacturer: "Schuler",
      model: "S-100",
      serial: null,
      category_id: "CAT-PACK",
      location_id: "L-LINE1",
      parent_id: null,
    },
    { id: "X-GONE", site_id: SITE, code: "GONE-1", deleted: true, name: "Gone" },
    { id: "X-KID", site_id: SITE, code: "KID-1", deleted: false, name: "Kid", parent_id: "X-OLD" },
    { id: "X-NORTH", site_id: SITE_B, code: "N-1", deleted: false, name: "North" },
  ],
  customFields: [VOLTAGE, COMMISSIONED],
  customValues: new Map([
    [
      "X-OLD",
      new Map<string, CurrentValue>([
        ["DEF-VOLT", { id: "V-1", value: "230 V" }],
        ["DEF-COMM", { id: "V-2", value: NOON_UTC_0315 + 3 * 3_600_000 }],
      ]),
    ],
  ]),
  zoneOf: () => "UTC",
};

describe("update mode (contracts §71)", () => {
  it("custom field columns map by label or key, after the built-in fields", () => {
    expect(
      autoMapAssetColumns(
        ["code", "Voltage", "commissioned", "Name", "voltage"],
        [VOLTAGE, COMMISSIONED],
      ),
    ).toEqual(["code", "cf:DEF-VOLT", "cf:DEF-COMM", "name", null]);
  });

  it("mode off is the old behaviour: an existing code is a problem, nothing is updated", () => {
    const rows = [
      ["name", "code"],
      ["Old press", "OLD-1"],
    ];
    const plan = planAssetImport(rows, autoMapAssetColumns(rows[0] ?? []), {
      ...upsertCtx,
      mode: "report",
    });
    expect(plan.rows.map((r) => [r.action, r.problems.map((p) => p.kind)])).toEqual([
      ["problem", ["code_exists"]],
    ]);
    expect(plan.updates).toEqual([]);
  });

  it("updates only present, non-empty, differing fields — one op per asset", () => {
    const rows = [
      ["code", "name", "model", "manufacturer", "status", "criticality", "Voltage", "Commissioned"],
      // name and model change, manufacturer is empty (kept), status equal, criticality changes
      ["old-1", "Old press 2", "S-200", "", "operational", "high", "400 V", "2024-03-15"],
      ["NEW-1", "New one", "", "", "", "", "230 V", "2024-01-02"],
      ["KID-1", "Kid", "", "", "", "", "", ""],
    ];
    const mapping = autoMapAssetColumns(rows[0] ?? [], [VOLTAGE, COMMISSIONED]);
    const plan = planAssetImport(rows, mapping, upsertCtx);
    expect(plan.rows.map((r) => r.action)).toEqual(["update", "new", "unchanged"]);
    expect(plan.rows[0]?.changes.map((c) => [c.field, c.from, c.to])).toEqual([
      ["name", "Old press", "Old press 2"],
      ["criticality", "low", "high"],
      ["model", "S-100", "S-200"],
      ["cf:DEF-VOLT", "230 V", "400 V"],
    ]);
    let n = 0;
    const writes = importWrites(plan, () => `ID${++n}`);
    expect(writes.map((w) => [w.step, w.entity, w.kind, w.entity_id, w.payload])).toEqual([
      [
        "asset",
        "asset",
        "create",
        "ID1",
        { site_id: SITE, name: "New one", code: "NEW-1", kind: "machine", status: "operational" },
      ],
      [
        "update",
        "asset",
        "update",
        "X-OLD",
        { name: "Old press 2", criticality: "high", model: "S-200" },
      ],
      [
        "custom",
        "custom_field_value",
        "create",
        "ID2",
        { site_id: SITE, entity: "asset", entity_id: "ID1", def_id: "DEF-VOLT", value: "230 V" },
      ],
      [
        "custom",
        "custom_field_value",
        "create",
        "ID3",
        {
          site_id: SITE,
          entity: "asset",
          entity_id: "ID1",
          def_id: "DEF-COMM",
          value: expect.any(Number),
        },
      ],
      ["custom", "custom_field_value", "update", "V-1", { value: "400 V" }],
    ]);
  });

  it("moves an asset by location, category and parent — new ones created first", () => {
    const rows = [
      ["code", "name", "location", "category", "parent"],
      ["OLD-1", "Old press", "Hall 1 / Line 9", "Utilities", ""],
      ["KID-1", "Kid", "Hall 1", "Brand new", "NEW-P"],
      ["NEW-P", "New parent", "", "", ""],
    ];
    const plan = planAssetImport(rows, autoMapAssetColumns(rows[0] ?? []), upsertCtx);
    expect(plan.rows.map((r) => r.action)).toEqual(["update", "update", "new"]);
    expect(plan.rows[0]?.changes.map((c) => [c.field, c.from, c.to])).toEqual([
      ["category", "Packaging", "Utilities"],
      ["location", "Hall 1 / Line 1", "Hall 1 / Line 9"],
    ]);
    let n = 0;
    const writes = importWrites(plan, () => `ID${++n}`);
    const byStep = writes.map((w) => `${w.step}:${w.entity_id}`);
    expect(byStep).toEqual([
      "category:ID1",
      "location:ID2",
      "asset:ID3",
      "update:X-OLD",
      "update:X-KID",
    ]);
    expect(writes[3]?.payload).toEqual({ location_id: "ID2", category_id: "CAT-UTIL" });
    expect(writes[4]?.payload).toEqual({
      location_id: "L-HALL",
      category_id: "ID1",
      parent_id: "ID3",
    });
  });

  it("refuses a deleted key, a site the person may not write, a refused update, a bad cell", () => {
    const rows = [
      ["code", "name", "site", "Voltage"],
      ["GONE-1", "Ghost", "", ""],
      ["S-1", "South", "Planta Sur", ""],
      ["OLD-1", "Renamed", "", "999 V"],
      ["N-1", "North renamed", "Planta Norte", ""],
    ];
    const plan = planAssetImport(rows, autoMapAssetColumns(rows[0] ?? [], [VOLTAGE]), {
      ...upsertCtx,
      // a manager of the main plant only, as the matrix would say for the northern site
      mayUpdate: (row) => row.site_id === SITE,
    });
    expect(plan.rows.map((r) => r.problems)).toEqual([
      [{ kind: "deleted_exists", code: "GONE-1" }],
      [{ kind: "not_allowed", site: "Planta Sur" }],
      [{ kind: "custom_value", label: "Voltage", value: "999 V", problem: "option" }],
      [{ kind: "not_allowed", site: "Planta Norte" }],
    ]);
    expect(plan.rows.every((r) => r.action === "problem")).toBe(true);
    expect(importWrites(plan, () => "x")).toEqual([]);
  });

  it("a parent that would close a loop through the stored tree is a problem", () => {
    // KID-1 is under OLD-1 today; making OLD-1 a child of KID-1 is a loop
    const rows = [
      ["code", "name", "parent"],
      ["OLD-1", "Old press", "KID-1"],
    ];
    const plan = planAssetImport(rows, autoMapAssetColumns(rows[0] ?? []), upsertCtx);
    expect(plan.rows[0]?.problems).toEqual([{ kind: "parent_cycle" }]);
  });

  it("a date is the same day in the site's zone, whatever the stored hour", () => {
    const rows = [
      ["code", "name", "Commissioned"],
      ["OLD-1", "Old press", "2024-03-15"],
    ];
    const ctx = { ...upsertCtx, zoneOf: () => "Pacific/Kiritimati" };
    const plan = planAssetImport(rows, autoMapAssetColumns(rows[0] ?? [], [COMMISSIONED]), ctx);
    // 15:00 UTC on the 15th is the 16th in Kiritimati (UTC+14): the cell's 15th differs
    expect(plan.rows[0]?.action).toBe("update");
    const same = planAssetImport(
      [rows[0] ?? [], ["OLD-1", "Old press", "2024-03-16"]],
      autoMapAssetColumns(rows[0] ?? [], [COMMISSIONED]),
      ctx,
    );
    expect(same.rows[0]?.action).toBe("unchanged");
  });
});

// ----- property: an export imported back in the update mode sends nothing (contracts §71.4) ------

/**
 * `/api/export/assets.csv` as `apps/server/src/sync/export.ts` writes it (CSV_COLUMNS.assets, a
 * custom column per live definition before `id`, contracts §41): the same columns and value
 * formats, through the CSV writer and reader the files go through.
 */
function exportAssetsCsv(
  sites: readonly SiteRow[],
  locations: readonly LocationRow[],
  assets: readonly ExistingAsset[],
  categories: readonly { id: string; name: string }[],
  defs: readonly ImportCustomDef[],
  values: ReadonlyMap<string, ReadonlyMap<string, CurrentValue>>,
  zone: string,
  vendors: readonly { id: string; name: string }[] = [],
): string[][] {
  const path = (id: string | null | undefined): string => {
    const names: string[] = [];
    let cursor = id ?? null;
    while (cursor) {
      const loc = locations.find((l) => l.id === cursor);
      if (!loc) break;
      names.unshift(loc.name);
      cursor = loc.parent_id;
    }
    return names.join(" / ");
  };
  const custom = (def: ImportCustomDef, value: unknown): string => {
    if (value === null || value === undefined) return "";
    if (def.kind === "date" && typeof value === "number") return dateInZone(value, zone);
    if (typeof value === "boolean") return value ? "true" : "false";
    if (typeof value === "number") return csvNumber(value, 3);
    return String(value);
  };
  const header = [
    "code",
    "name",
    "kind",
    "status",
    "criticality",
    "category",
    "location",
    "parent_code",
    "manufacturer",
    "model",
    "serial",
    "site",
    // Contracts §84.2: the vendor's name and the warranty's last day.
    "vendor",
    "warranty_until",
    // Contracts §102.5: the purchase day, its cost to the cent, the life in months.
    "purchase_date",
    "purchase_cost",
    "expected_life_months",
    ...defs.map((d) => d.label),
    "id",
  ];
  const records = assets
    .filter((a) => !a.deleted)
    .map((a) => [
      a.code ?? "",
      a.name ?? "",
      a.kind ?? "machine",
      a.status ?? "operational",
      a.criticality ?? "",
      categories.find((c) => c.id === a.category_id)?.name ?? "",
      path(a.location_id),
      assets.find((p) => p.id === a.parent_id)?.code ?? "",
      a.manufacturer ?? "",
      a.model ?? "",
      a.serial ?? "",
      sites.find((s) => s.id === a.site_id)?.name ?? "",
      vendors.find((v) => v.id === a.vendor_id)?.name ?? "",
      typeof a.warranty_until === "number" ? dateInZone(a.warranty_until, zone) : "",
      a.purchase_date ?? "",
      typeof a.purchase_cost === "number" ? moneyText(a.purchase_cost) : "",
      typeof a.expected_life_months === "number" ? String(a.expected_life_months) : "",
      ...defs.map((d) => custom(d, values.get(a.id)?.get(d.id)?.value)),
      a.id,
    ]);
  return parseCsv(formatCsv([header, ...records])).rows;
}

describe("export → import round trip (contracts §71.4)", () => {
  // Words with no edge spaces, no "/" (a path separator), no formula-like first character (the
  // export guards those with a leading "'", see the As built of §71).
  const word = fc.stringMatching(/^[A-Za-zÁéñ0-9][A-Za-zÁéñ0-9 ,"]{0,10}[A-Za-zÁéñ0-9]$/);
  const SITES: SiteRow[] = [
    { id: "S1", name: "Main plant", code: "MP" },
    { id: "S2", name: "Planta Norte", code: null },
  ];
  const DEFS: ImportCustomDef[] = [
    { id: "D-TXT", key: "tag", label: "Panel tag", kind: "text", options: [] },
    { id: "D-NUM", key: "kw", label: "Power kW", kind: "number", options: [] },
    { id: "D-DATE", key: "commissioned", label: "Commissioned", kind: "date", options: [] },
    { id: "D-BOOL", key: "ce", label: "CE marked", kind: "boolean", options: [] },
    { id: "D-SEL", key: "voltage", label: "Voltage", kind: "select", options: ["230 V", "400 V"] },
  ];
  // Contracts §84.2: one name on two sites (the row's scope picks), and an org-wide one.
  const VENDORS = [
    { id: "V-ORG", site_id: null, name: "Global Bearings", deleted: false },
    { id: "V-S1", site_id: "S1", name: "Acme", deleted: false },
    { id: "V-S2", site_id: "S2", name: "Acme", deleted: false },
  ];
  const dataset = fc
    .record({
      zone: fc.constantFrom("UTC", "America/Los_Angeles", "Europe/Madrid", "Pacific/Kiritimati"),
      locations: fc.uniqueArray(word, {
        minLength: 0,
        maxLength: 4,
        selector: (w) => w.toLowerCase(),
      }),
      categories: fc.uniqueArray(word, {
        minLength: 0,
        maxLength: 3,
        selector: (w) => w.toLowerCase(),
      }),
      assets: fc.array(
        fc.record({
          site: fc.constantFrom(0, 1),
          name: word,
          kind: fc.constantFrom("machine", "sub_assembly", "position"),
          status: fc.constantFrom("operational", "degraded", "down", "retired"),
          criticality: fc.constantFrom(null, "low", "medium", "high"),
          manufacturer: fc.option(word, { nil: null }),
          model: fc.option(word, { nil: null }),
          serial: fc.option(word, { nil: null }),
          location: fc.nat(5),
          category: fc.nat(4),
          parent: fc.nat(8),
          text: fc.option(word, { nil: null }),
          number: fc.option(
            fc.integer({ min: -100_000, max: 100_000 }).map((n) => n / 8),
            { nil: null },
          ),
          date: fc.option(fc.integer({ min: 0, max: 30_000 }), { nil: null }),
          hour: fc.integer({ min: 0, max: 23 }),
          flag: fc.option(fc.boolean(), { nil: null }),
          select: fc.option(fc.constantFrom("230 V", "400 V"), { nil: null }),
          vendor: fc.option(fc.boolean(), { nil: null }),
          warranty: fc.option(fc.integer({ min: 0, max: 30_000 * 24 }), { nil: null }),
          // Contracts §102.5: a day, an amount in cents, whole months.
          bought: fc.option(fc.integer({ min: 0, max: 30_000 }), { nil: null }),
          cents: fc.option(fc.integer({ min: 0, max: 1_000_000_000 }), { nil: null }),
          life: fc.option(fc.integer({ min: 1, max: 1200 }), { nil: null }),
        }),
        { minLength: 1, maxLength: 12 },
      ),
    })
    .map((d) => {
      const locations: LocationRow[] = d.locations.map((name, i) => ({
        id: `L${i}`,
        site_id: SITES[i % 2]?.id ?? "S1",
        parent_id: null,
        name,
        code: null,
      }));
      const categories = d.categories.map((name, i) => ({ id: `C${i}`, name }));
      const assets: ExistingAsset[] = d.assets.map((a, i) => {
        const site_id = SITES[a.site]?.id ?? "S1";
        const location = locations.filter((l) => l.site_id === site_id)[a.location];
        // a parent: an earlier asset of the same site (no loops in the stored tree)
        const parent = d.assets
          .slice(0, i)
          .map((_, j) => j)
          .filter((j) => (SITES[d.assets[j]?.site ?? 0]?.id ?? "S1") === site_id)[a.parent];
        return {
          id: `A${i}`,
          site_id,
          code: `A-${i}`,
          deleted: false,
          name: a.name,
          kind: a.kind,
          status: a.status,
          criticality: a.criticality,
          manufacturer: a.manufacturer,
          model: a.model,
          serial: a.serial,
          category_id: categories[a.category]?.id ?? null,
          location_id: location?.id ?? null,
          parent_id: parent === undefined ? null : `A${parent}`,
          // the org-wide vendor or the site's own; any hour of a day as the warranty's end
          vendor_id: a.vendor === null ? null : a.vendor ? "V-ORG" : `V-${site_id}`,
          warranty_until: a.warranty === null ? null : a.warranty * 3_600_000,
          purchase_date:
            a.bought === null ? null : new Date(a.bought * 86_400_000).toISOString().slice(0, 10),
          purchase_cost: a.cents === null ? null : a.cents / 100,
          expected_life_months: a.life,
        };
      });
      const values = new Map<string, Map<string, CurrentValue>>();
      d.assets.forEach((a, i) => {
        const byDef = new Map<string, CurrentValue>();
        if (a.text !== null) byDef.set("D-TXT", { id: `V${i}t`, value: a.text });
        if (a.number !== null) byDef.set("D-NUM", { id: `V${i}n`, value: a.number });
        if (a.date !== null) {
          byDef.set("D-DATE", { id: `V${i}d`, value: a.date * 86_400_000 + a.hour * 3_600_000 });
        }
        if (a.flag !== null) byDef.set("D-BOOL", { id: `V${i}b`, value: a.flag });
        if (a.select !== null) byDef.set("D-SEL", { id: `V${i}s`, value: a.select });
        values.set(`A${i}`, byDef);
      });
      return { zone: d.zone, locations, categories, assets, values };
    });

  it("importing the export of a dataset back with Update sends no op", () => {
    fc.assert(
      fc.property(dataset, (d) => {
        const rows = exportAssetsCsv(
          SITES,
          d.locations,
          d.assets,
          d.categories,
          DEFS,
          d.values,
          d.zone,
          VENDORS,
        );
        const plan = planAssetImport(rows, autoMapAssetColumns(rows[0] ?? [], DEFS), {
          sites: SITES,
          defaultSiteId: "S1",
          locations: d.locations,
          assets: d.assets,
          categories: d.categories,
          mode: "update",
          customFields: DEFS,
          customValues: d.values,
          zoneOf: () => d.zone,
          vendors: VENDORS,
        });
        expect(plan.rows.map((r) => [r.row, r.action, r.problems, r.changes])).toEqual(
          plan.rows.map((r) => [r.row, "unchanged", [], []]),
        );
        expect(importWrites(plan, () => "x")).toEqual([]);
        // and one changed name is exactly one op with that field
        const edited = rows.map((r) => [...r]);
        const first = edited[1] ?? [];
        first[1] = `${first[1]} 2`;
        const again = planAssetImport(edited, autoMapAssetColumns(rows[0] ?? [], DEFS), {
          sites: SITES,
          defaultSiteId: "S1",
          locations: d.locations,
          assets: d.assets,
          categories: d.categories,
          mode: "update",
          customFields: DEFS,
          customValues: d.values,
          zoneOf: () => d.zone,
          vendors: VENDORS,
        });
        const writes = importWrites(again, () => "x");
        expect(writes.map((w) => [w.entity_id, w.payload])).toEqual([
          [first[first.length - 1], { name: first[1] }],
        ]);
      }),
      { numRuns: 150 },
    );
  });
});

describe("purchase columns (contracts §102.5)", () => {
  const header = ["name", "purchase date", "purchase cost", "expected life (months)"];

  it("maps the headers, reads a day, an amount (a comma too) and whole months; refuses the rest", () => {
    expect(autoMapAssetColumns(["Fecha de compra", "Costo de compra", "Vida útil"])).toEqual([
      "purchase_date",
      "purchase_cost",
      "expected_life_months",
    ]);
    const rows = [
      header,
      ["Press", "2024-02-29", "18 500,50", "120"],
      ["Oven", "", "", ""],
      ["Saw", "2025-02-29", "12.345", "0"],
      ["Lathe", "29/02/2024", "-1", "12.5"],
    ];
    const plan = planAssetImport(rows, autoMapAssetColumns(header), baseCtx);
    expect(plan.rows.map((r) => [r.row, r.action, r.problems])).toEqual([
      [2, "new", []],
      [3, "new", []],
      [
        4,
        "problem",
        [
          { kind: "unknown_value", field: "purchase_date", value: "2025-02-29" },
          { kind: "unknown_value", field: "purchase_cost", value: "12.345" },
          { kind: "unknown_value", field: "expected_life_months", value: "0" },
        ],
      ],
      [
        5,
        "problem",
        [
          { kind: "unknown_value", field: "purchase_date", value: "29/02/2024" },
          { kind: "unknown_value", field: "purchase_cost", value: "-1" },
          { kind: "unknown_value", field: "expected_life_months", value: "12.5" },
        ],
      ],
    ]);
    const writes = importWrites(plan, newId).filter((w) => w.entity === "asset");
    expect(writes[0]?.payload).toMatchObject({
      name: "Press",
      purchase_date: "2024-02-29",
      purchase_cost: 18500.5,
      expected_life_months: 120,
    });
    expect(writes[1]?.payload).not.toHaveProperty("purchase_cost");
  });

  it("the update mode changes them only when they differ; an empty cell changes nothing", () => {
    const stored: ExistingAsset = {
      id: "X-PRESS",
      site_id: SITE,
      code: "PR-1",
      deleted: false,
      name: "Press",
      purchase_date: "2024-02-29",
      purchase_cost: 18500.5,
      expected_life_months: 120,
    };
    const head = ["code", "name", "purchase_date", "purchase_cost", "expected_life_months"];
    const run = (date: string, cost: string, life: string) =>
      planAssetImport([head, ["PR-1", "Press", date, cost, life]], autoMapAssetColumns(head), {
        ...baseCtx,
        assets: [stored],
        mode: "update",
      });
    expect(run("2024-02-29", "18500.50", "120").rows[0]?.action).toBe("unchanged");
    expect(run("", "", "").rows[0]?.action).toBe("unchanged");
    const changed = run("2024-03-01", "19000", "96");
    expect(changed.rows[0]?.changes).toEqual([
      { field: "purchase_date", from: "2024-02-29", to: "2024-03-01" },
      { field: "purchase_cost", from: "18500.50", to: "19000.00" },
      { field: "expected_life_months", from: "120", to: "96" },
    ]);
    expect(changed.updates[0]?.patch).toEqual({
      purchase_date: "2024-03-01",
      purchase_cost: 19000,
      expected_life_months: 96,
    });
  });
});

describe("vendor and warranty columns (contracts §84.2)", () => {
  const V_ORG = "01J9Z3M4Q8R2T6V0W5X7Y9ZV01";
  const V_MAIN = "01J9Z3M4Q8R2T6V0W5X7Y9ZV02";
  const V_NORTH = "01J9Z3M4Q8R2T6V0W5X7Y9ZV03";
  const V_GONE = "01J9Z3M4Q8R2T6V0W5X7Y9ZV04";
  const VENDORS = [
    { id: V_ORG, site_id: null, name: "Global Bearings", deleted: false },
    { id: V_MAIN, site_id: SITE, name: "Acme", deleted: false },
    { id: V_NORTH, site_id: SITE_B, name: "Norte Servicio", deleted: false },
    { id: V_GONE, site_id: SITE, name: "Old Co", deleted: true },
  ];
  const ctx: AssetImportContext = {
    ...baseCtx,
    vendors: VENDORS,
    zoneOf: () => "America/Los_Angeles",
  };
  const header = ["name", "site", "vendor", "warranty until"];

  it("maps the headers, finds the vendor by name in the row's scope, keeps the warranty's last day", () => {
    expect(autoMapAssetColumns(["Proveedor", "Garantía hasta"])).toEqual([
      "vendor",
      "warranty_until",
    ]);
    const rows = [
      header,
      ["Press", "", " acme ", "2027-03-12"],
      ["Oven", "", "global bearings", ""],
      ["Saw", "", "Norte Servicio", ""],
      ["Drill", "", "Old Co", ""],
      ["Lathe", "", "", "12/03/2027"],
      ["Mill", "Planta Norte", "Norte Servicio", "2027-01-31"],
    ];
    const plan = planAssetImport(rows, autoMapAssetColumns(header), ctx);
    expect(plan.rows.map((r) => [r.row, r.action, r.problems])).toEqual([
      [2, "new", []],
      [3, "new", []],
      [4, "problem", [{ kind: "vendor_not_found", vendor: "Norte Servicio" }]],
      [5, "problem", [{ kind: "vendor_not_found", vendor: "Old Co" }]],
      [6, "problem", [{ kind: "unknown_value", field: "warranty_until", value: "12/03/2027" }]],
      [7, "new", []],
    ]);
    const writes = importWrites(plan, newId).filter((w) => w.entity === "asset");
    // 2027-03-12 ends at 23:59:59.999 in Los Angeles (PST)
    expect(writes[0]?.payload).toMatchObject({
      name: "Press",
      vendor_id: V_MAIN,
      warranty_until: Date.UTC(2027, 2, 13, 7, 59, 59, 999),
    });
    expect(writes[1]?.payload).toMatchObject({ name: "Oven", vendor_id: V_ORG });
    expect(writes[1]?.payload).not.toHaveProperty("warranty_until");
    expect(writes[2]?.payload).toMatchObject({ site_id: SITE_B, vendor_id: V_NORTH });
  });

  it("the update mode changes the vendor and the warranty only when they differ (by the day)", () => {
    const stored: ExistingAsset = {
      id: "X-PRESS",
      site_id: SITE,
      code: "PR-1",
      deleted: false,
      name: "Press",
      vendor_id: V_ORG,
      // 15:00 on 2027-03-12 in Los Angeles: the same day as the file's date
      warranty_until: Date.UTC(2027, 2, 12, 23, 0),
    };
    const head = ["code", "name", "vendor", "warranty_until"];
    const run = (vendor: string, until: string) =>
      planAssetImport([head, ["PR-1", "Press", vendor, until]], autoMapAssetColumns(head), {
        ...ctx,
        assets: [stored],
        mode: "update",
      });
    expect(run("Global Bearings", "2027-03-12").rows[0]?.action).toBe("unchanged");
    expect(run("", "").rows[0]?.action).toBe("unchanged");
    const changed = run("Acme", "2027-04-01");
    expect(changed.rows[0]?.changes).toEqual([
      { field: "vendor", from: "Global Bearings", to: "Acme" },
      { field: "warranty_until", from: "2027-03-12", to: "2027-04-01" },
    ]);
    expect(importWrites(changed, newId)).toEqual([
      {
        entity: "asset",
        entity_id: "X-PRESS",
        kind: "update",
        payload: { vendor_id: V_MAIN, warranty_until: Date.UTC(2027, 3, 2, 6, 59, 59, 999) },
        step: "update",
      },
    ]);
  });
});
