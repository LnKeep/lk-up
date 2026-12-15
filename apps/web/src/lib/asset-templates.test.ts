// Asset templates on the device (contracts §85.2) as pure functions: what using a template writes
// with a new asset — its counters, one schedule per PM line exactly as `/pm/new` would make it for
// the same inputs (`createPmPayload`), one BOM row per line exactly as Add to BOM… would
// (`bomAddWrite`) — what it leaves out here and says so, New assets from template… (skips by
// reason, the matrix by `roleAt`, an asset's writes never split across chunks), Save as template…
// (a schedule as a PM line and back) and the scope blockers. Properties over random templates.

import {
  type Actor,
  type AssetTemplatePmLine,
  AssetTemplatePmLineSchema,
  addInterval,
  parsePayload,
} from "@lkup/schema";
import type { LocalWrite } from "@lkup/sync";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  type AssetTemplateRow,
  assetTemplateBlockers,
  assetTemplateFromAsset,
  meterKindKey,
  parseAssetLines,
  planAssetsFromTemplate,
  pmLineFromSchedule,
  pmLineValues,
  type RefSiteOf,
  type TemplateUseContext,
  templateCustomWrites,
  templateUseWrites,
} from "./asset-templates.ts";
import { bomAddWrite } from "./bom.ts";
import { BULK_CHUNK, chunkChanges } from "./bulk.ts";
import type { CustomFieldDef } from "./custom-fields.ts";
import { createPmPayload, emptyPmForm, pmSchemaProblem } from "./pm.ts";
import { dateInZone, endOfDayMs } from "./wo-form.ts";

/** A valid ULID of a number (Crockford digits only). */
const id = (n: number) => `01H${String(n).padStart(23, "0")}`;
const S1 = id(1);
const S2 = id(2);
const ZONE = "America/Los_Angeles";
const NOW = Date.UTC(2026, 9, 2, 18, 0, 0);
const PROC_S1 = id(3);
const PROC_S2 = id(4);
const PROC_ORG = id(5);
const TEAM_S1 = id(6);
const TEAM_ORG = id(7);
const PART_PC = id(8);
const PART_M = id(9);
const PART_S2 = id(10);
const PART_GONE = id(11);
const VENDOR_S1 = id(12);
const VENDOR_ORG = id(13);

const SITES: Record<string, string | null> = {
  [PROC_S1]: S1,
  [PROC_S2]: S2,
  [PROC_ORG]: null,
  [TEAM_S1]: S1,
  [TEAM_ORG]: null,
  [PART_PC]: S1,
  [PART_M]: null,
  [PART_S2]: S2,
  [VENDOR_S1]: S1,
  [VENDOR_ORG]: null,
};
const siteOf: RefSiteOf = (_entity, id) => (id in SITES ? SITES[id] : undefined);
const UNITS: Record<string, string> = { [PART_PC]: "pc", [PART_M]: "m", [PART_S2]: "pc" };

function ctx(): TemplateUseContext & { ids: string[] } {
  let n = 0;
  const ids: string[] = [];
  return {
    ids,
    siteOf,
    partUnit: (id) => UNITS[id],
    zone: ZONE,
    now: NOW,
    newId: () => {
      n += 1;
      const fresh = id(1000 + n);
      ids.push(fresh);
      return fresh;
    },
  };
}

const LUBE: AssetTemplatePmLine = {
  title: "Lubricate",
  mode: "fixed",
  interval_count: 1,
  interval_unit: "month",
  lead_days: 5,
  procedure_id: PROC_S1,
  team_id: TEAM_ORG,
  estimate_min: 45,
  priority: "high",
};
const OVERHAUL: AssetTemplatePmLine = {
  title: "Overhaul",
  mode: "meter",
  meter_name: "Run hours",
  meter_unit: "h",
  meter_interval: 500,
  meter_lead: 20,
};
const OIL: AssetTemplatePmLine = {
  title: "Oil change",
  mode: "meter",
  meter_name: " run  HOURS ",
  meter_unit: "H",
  meter_interval: 250,
};

function template(extra: Partial<AssetTemplateRow> = {}): AssetTemplateRow {
  return {
    id: id(900),
    site_id: S1,
    name: "Filler",
    kind: "machine",
    category_id: null,
    manufacturer: "Krones",
    model: "Modulfill",
    criticality: "high",
    vendor_id: VENDOR_S1,
    custom_values: {},
    pm: [LUBE, OVERHAUL],
    bom: [
      { part_id: PART_PC, qty: 2 },
      { part_id: PART_M, qty: 2.5 },
    ],
    deleted: false,
    ...extra,
  };
}

const ASSET = { id: id(901), site_id: S1 };
const METER = id(902);

describe("templateUseWrites (contracts §85.2)", () => {
  it("one counter per meter kind, one schedule per line as /pm/new makes it, one BOM row per line as Add to BOM… does", () => {
    const c = ctx();
    const use = templateUseWrites(template({ pm: [LUBE, OVERHAUL, OIL] }), ASSET, c);
    expect(use.writes.map((w) => `${w.entity}/${w.kind}`)).toEqual([
      "meter/create",
      "pm_schedule/create",
      "pm_schedule/create",
      "pm_schedule/create",
      "part_compatibility/create",
      "part_compatibility/create",
    ]);
    expect(use).toMatchObject({ pm: 3, bom: 2, dropped: [] });
    const meter = use.writes[0] as LocalWrite;
    expect(meter).toEqual({
      entity: "meter",
      entity_id: c.ids[0],
      kind: "create",
      payload: { site_id: S1, asset_id: ASSET.id, name: "Run hours", unit: "h", kind: "counter" },
    });
    // the calendar line: what /pm/new writes for the same inputs, first due one month from today
    const manual = {
      ...emptyPmForm(S1),
      title: "Lubricate",
      priority: "high" as const,
      asset_id: ASSET.id,
      procedure_id: PROC_S1,
      team_id: TEAM_ORG,
      estimate: "0:45",
      interval_count: "1",
      interval_unit: "month" as const,
      lead_days: "5",
      start_date: dateInZone(addInterval(NOW, 1, "month", ZONE), ZONE),
    };
    expect(use.writes[1]?.payload).toEqual(createPmPayload(manual, ZONE));
    expect(use.writes[1]?.payload.start_at).toBe(endOfDayMs("2026-11-02", ZONE));
    // both meter lines follow the one counter of their kind (name and unit, any case or spacing)
    expect(use.writes[2]?.payload).toMatchObject({
      mode: "meter",
      meter_id: c.ids[0],
      meter_interval: 500,
      meter_lead: 20,
      asset_id: ASSET.id,
    });
    expect(use.writes[2]?.payload).not.toHaveProperty("meter_due");
    expect(use.writes[3]?.payload).toMatchObject({ meter_id: c.ids[0], meter_interval: 250 });
    expect(use.writes[4]).toEqual(bomAddWrite(undefined, S1, PART_PC, ASSET.id, 2));
    expect(use.writes[5]).toEqual(bomAddWrite(undefined, S1, PART_M, ASSET.id, 2.5));
    for (const w of use.writes) {
      if (w.entity === "pm_schedule") expect(pmSchemaProblem("create", w.payload)).toBeNull();
    }
  });

  it("leaves out what this site may not take, and says so", () => {
    const at2 = { id: ASSET.id, site_id: S2 };
    const use = templateUseWrites(
      template({
        site_id: null,
        bom: [
          { part_id: PART_PC, qty: 1 },
          { part_id: PART_S2, qty: 1.5 },
          { part_id: PART_GONE, qty: 1 },
          { part_id: PART_M, qty: 0.5 },
        ],
      }),
      at2,
      ctx(),
    );
    // the procedure and team of site 1 leave the schedule (the org-wide team stays)
    const lube = use.writes.find((w) => w.payload.title === "Lubricate");
    expect(lube?.payload).not.toHaveProperty("procedure_id");
    expect(lube?.payload.team_id).toBe(TEAM_ORG);
    expect(use.dropped).toEqual([
      { kind: "procedure", line: "Lubricate" },
      { kind: "part", partId: PART_PC },
      { kind: "qty", partId: PART_S2 },
      { kind: "part", partId: PART_GONE },
    ]);
    expect(use.bom).toBe(1);
    expect(use.pm).toBe(2);
  });

  it("property: every schedule passes the schema, every meter schedule follows a counter written before it, every BOM row fits the site", () => {
    const lineArb: fc.Arbitrary<AssetTemplatePmLine> = fc.oneof(
      fc.record({
        title: fc.constantFrom("A", "Grease", "Inspect belts"),
        mode: fc.constantFrom("fixed" as const, "floating" as const),
        interval_count: fc.integer({ min: 1, max: 365 }),
        interval_unit: fc.constantFrom(
          "day" as const,
          "week" as const,
          "month" as const,
          "year" as const,
        ),
        lead_days: fc.integer({ min: 0, max: 60 }),
        procedure_id: fc.constantFrom(null, PROC_S1, PROC_S2, PROC_ORG),
        team_id: fc.constantFrom(null, TEAM_S1, TEAM_ORG),
      }),
      fc.record({
        title: fc.constantFrom("Overhaul", "Oil"),
        mode: fc.constant("meter" as const),
        meter_name: fc.constantFrom("Run hours", "run hours", "Cycles"),
        meter_unit: fc.constantFrom("h", "H", "cycles"),
        meter_interval: fc.double({ min: 0.5, max: 10_000, noNaN: true }),
        meter_lead: fc.constantFrom(0, 5, 12.5),
      }),
    );
    const bomArb = fc.uniqueArray(
      fc.record({
        part_id: fc.constantFrom(PART_PC, PART_M, PART_S2, PART_GONE),
        qty: fc.constantFrom(1, 2, 0.5, 3.25),
      }),
      { selector: (l) => l.part_id, maxLength: 4 },
    );
    fc.assert(
      fc.property(
        fc.array(lineArb, { maxLength: 6 }),
        bomArb,
        fc.constantFrom(S1, S2),
        (pm, bom, site) => {
          for (const line of pm)
            expect(AssetTemplatePmLineSchema.safeParse(line).success).toBe(true);
          const c = ctx();
          const asset = { id: ASSET.id, site_id: site };
          const use = templateUseWrites(template({ pm, bom }), asset, c);
          const meters = use.writes.filter((w) => w.entity === "meter");
          const kinds = new Set(
            pm
              .filter((l) => l.mode === "meter")
              .map((l) => meterKindKey(l.meter_name ?? "", l.meter_unit ?? "")),
          );
          if (meters.length !== kinds.size) return false;
          if (use.pm !== pm.length) return false;
          const seen = new Set<string>();
          for (const w of use.writes) {
            if (w.entity === "meter") seen.add(w.entity_id as string);
            if (w.entity === "pm_schedule") {
              if (pmSchemaProblem("create", w.payload) !== null) return false;
              if (w.payload.site_id !== site || w.payload.asset_id !== asset.id) return false;
              if (w.payload.mode === "meter" && !seen.has(w.payload.meter_id as string)) {
                return false;
              }
              for (const key of ["procedure_id", "team_id"] as const) {
                const id = w.payload[key] as string | undefined;
                if (id !== undefined && SITES[id] !== null && SITES[id] !== site) return false;
              }
            }
            if (w.entity === "part_compatibility") {
              const part = w.payload.part_id as string;
              if (!(part in SITES) || (SITES[part] !== null && SITES[part] !== site)) return false;
              if (UNITS[part] === "pc" && !Number.isInteger(w.payload.qty)) return false;
              const ok = parsePayload("part_compatibility", "create", {
                id: ASSET.id,
                created_at: NOW,
                updated_at: NOW,
                ...w.payload,
              }).ok;
              if (!ok) return false;
            }
          }
          return (
            use.bom + use.dropped.filter((d) => d.kind === "part" || d.kind === "qty").length ===
            bom.length
          );
        },
      ),
      { numRuns: 300 },
    );
  });

  it("a meter line counts from the server's default first due; a calendar line from today in the site's zone", () => {
    const v = pmLineValues(OVERHAUL, ASSET, METER, ZONE, NOW);
    expect(v.trigger).toMatchObject({ trigger: "meter", meter_due: "", meter_interval: "500" });
    const week = pmLineValues(
      { title: "W", mode: "floating", interval_count: 2, interval_unit: "week" },
      ASSET,
      null,
      ZONE,
      NOW,
    );
    expect(week).toMatchObject({ mode: "floating", start_date: "2026-10-16", lead_days: "3" });
  });
});

describe("templateCustomWrites (contracts §85.2, §41)", () => {
  const def = (id: string, key: string, kind: CustomFieldDef["kind"], options: string[] = []) =>
    ({
      id,
      entity: "asset",
      key,
      label: key,
      kind,
      options,
      deleted: false,
    }) as unknown as CustomFieldDef;
  it("a live asset field of each key whose value fits; empty and unfitting values are left out", () => {
    const writes = templateCustomWrites(
      { shift: "B", voltage: 400, line: "Z", none: "", gone: 1 },
      [
        def("d1", "shift", "text"),
        def("d2", "voltage", "number"),
        def("d3", "line", "select", ["A"]),
      ],
      ASSET,
    );
    expect(writes.map((w) => [w.payload.def_id, w.payload.value])).toEqual([
      ["d1", "B"],
      ["d2", 400],
    ]);
  });
});

describe("New assets from template… (contracts §85.2)", () => {
  const manager: Actor = { person_id: "p1", role: "manager", site_ids: [S1] };
  const planCtx = () => ({
    ...ctx(),
    defs: [],
    takenCodes: new Set(["A-0001"]),
    categoryLive: () => true,
  });

  it("reads a pasted column, or code and name from two spreadsheet columns", () => {
    expect(parseAssetLines("Filler 3\n\n  Filler 4  \r\nF-5\tFiller 5\n")).toEqual([
      { id: "line-1", name: "Filler 3", code: null },
      { id: "line-3", name: "Filler 4", code: null },
      { id: "line-4", name: "Filler 5", code: "F-5" },
    ]);
  });

  it("skips a taken code, a code twice, an empty name; a technician creates nothing", () => {
    const lines = parseAssetLines("a-0001\tOld\nF-1\tOne\nf-1\tTwice\nF-2\t\nF-3\tThree");
    const plan = planAssetsFromTemplate(lines, template(), S1, manager, planCtx());
    expect(plan.changes.map((c) => c.id)).toEqual(["line-2", "line-5"]);
    expect(plan.skips).toEqual([
      { id: "line-1", reason: "code_taken" },
      { id: "line-3", reason: "code_taken" },
      { id: "line-4", reason: "name_invalid" },
    ]);
    const tech: Actor = { person_id: "p2", role: "technician", site_ids: [S1] };
    const refused = planAssetsFromTemplate(lines, template(), S1, tech, planCtx());
    expect(refused.changes).toEqual([]);
    expect(refused.skips.every((s) => s.reason === "not_allowed")).toBe(true);
    // per-site roles: a manager on site 2 only creates nothing on site 1 (`roleAt`)
    const elsewhere: Actor = {
      person_id: "p3",
      role: "manager",
      site_ids: [S1, S2],
      site_roles: { [S1]: "technician", [S2]: "manager" },
    };
    expect(planAssetsFromTemplate(lines, template(), S1, elsewhere, planCtx()).changes).toEqual([]);
    expect(
      planAssetsFromTemplate(lines, template(), S2, elsewhere, planCtx()).changes.length,
    ).toBeGreaterThan(0);
  });

  it("the new assets take the template's vendor when it fits their site (contracts §96.2)", () => {
    const lines = parseAssetLines("Filler 3");
    const create = (t: AssetTemplateRow, site: string) =>
      planAssetsFromTemplate(lines, t, site, multi, planCtx()).changes[0]?.writes[0]?.payload;
    const multi: Actor = { person_id: "p4", role: "manager", site_ids: [S1, S2] };
    expect(create(template(), S1)).toMatchObject({ vendor_id: VENDOR_S1 });
    expect(create(template({ site_id: null, vendor_id: VENDOR_ORG }), S2)).toMatchObject({
      vendor_id: VENDOR_ORG,
    });
    // a vendor of another site, or one not on this device, is left out
    expect(create(template({ site_id: null }), S2)).not.toHaveProperty("vendor_id");
    expect(create(template({ vendor_id: id(99) }), S1)).not.toHaveProperty("vendor_id");
    expect(create(template({ vendor_id: null }), S1)).not.toHaveProperty("vendor_id");
  });

  it("property: each asset's writes start with its create, name only it, and never split across chunks", () => {
    fc.assert(
      fc.property(fc.integer({ min: 1, max: 80 }), (n) => {
        const text = Array.from({ length: n }, (_, i) => `Filler ${i + 1}`).join("\n");
        const plan = planAssetsFromTemplate(
          parseAssetLines(text),
          template(),
          S1,
          manager,
          planCtx(),
        );
        if (plan.changes.length !== n) return false;
        for (const change of plan.changes) {
          const [create, ...rest] = change.writes;
          if (create?.entity !== "asset" || create.kind !== "create") return false;
          if (create.payload.name === undefined || create.payload.site_id !== S1) return false;
          if (!rest.every((w) => w.entity === "meter" || w.payload.asset_id === create.entity_id)) {
            return false;
          }
          if (
            !rest
              .filter((w) => w.entity === "meter")
              .every((w) => w.payload.asset_id === create.entity_id)
          ) {
            return false;
          }
        }
        const per = plan.changes[0]?.writes.length ?? 0;
        const chunks = chunkChanges(plan.changes);
        return (
          chunks.length === Math.ceil(n / BULK_CHUNK) &&
          chunks.every((c) => c.length % per === 0 && c[0]?.entity === "asset")
        );
      }),
      { numRuns: 40 },
    );
  });
});

describe("Save as template… (contracts §85.2)", () => {
  const meters = new Map([[METER, { name: "Run hours", unit: "h" }]]);

  it("a schedule becomes a PM line, a meter schedule by its counter's name and unit", () => {
    expect(
      pmLineFromSchedule(
        {
          title: "Lubricate",
          priority: "high",
          interval_count: 2,
          interval_unit: "week",
          mode: "floating",
          lead_days: 1,
          procedure_id: PROC_S1,
          team_id: TEAM_ORG,
          estimate_min: 30,
          start_at: NOW,
        },
        meters,
      ),
    ).toEqual({
      title: "Lubricate",
      priority: "high",
      mode: "floating",
      interval_count: 2,
      interval_unit: "week",
      lead_days: 1,
      procedure_id: PROC_S1,
      team_id: TEAM_ORG,
      estimate_min: 30,
    });
    expect(
      pmLineFromSchedule(
        {
          title: "Overhaul",
          mode: "meter",
          meter_id: METER,
          meter_interval: 500,
          meter_lead: 0,
          interval_count: 1,
          interval_unit: "year",
        },
        meters,
      ),
    ).toEqual({
      title: "Overhaul",
      mode: "meter",
      meter_name: "Run hours",
      meter_unit: "h",
      meter_interval: 500,
    });
    // a counter this device does not hold: no line
    expect(
      pmLineFromSchedule(
        { title: "X", mode: "meter", meter_id: "nope", meter_interval: 1 },
        meters,
      ),
    ).toBeNull();
  });

  it("the asset's defaults, values, schedules and BOM; an org-wide one keeps out the site's things", () => {
    const base = {
      siteOf,
      defs: [
        {
          id: "d1",
          entity: "asset",
          key: "shift",
          label: "Shift",
          kind: "text",
          options: [],
          deleted: false,
        } as unknown as CustomFieldDef,
      ],
      values: new Map([["d1", { value: "B" as const }]]),
      categoryLive: () => true,
      schedules: [
        { ...LUBE },
        { title: "Overhaul", mode: "meter", meter_id: METER, meter_interval: 500 },
      ],
      meterById: meters,
      bom: [
        { part_id: PART_PC, qty: 2 },
        { part_id: PART_M, qty: 1 },
      ],
    };
    const asset = {
      kind: "machine",
      category_id: id(903),
      manufacturer: "Krones",
      model: "Modulfill",
      criticality: "high",
      vendor_id: VENDOR_S1,
    };
    const site = assetTemplateFromAsset(
      asset,
      { name: " Filler  line ", scope: S1, includePm: true, includeBom: true },
      base,
    );
    expect(site).toMatchObject({
      name: "Filler line",
      site_id: S1,
      kind: "machine",
      category_id: id(903),
      manufacturer: "Krones",
      vendor_id: VENDOR_S1,
      custom_values: { shift: "B" },
      bom: base.bom,
    });
    expect((site.pm as AssetTemplatePmLine[]).map((l) => l.title)).toEqual([
      "Lubricate",
      "Overhaul",
    ]);
    expect(
      parsePayload("asset_template", "create", {
        id: ASSET.id,
        created_at: NOW,
        updated_at: NOW,
        ...site,
      }).ok,
    ).toBe(true);
    const org = assetTemplateFromAsset(
      asset,
      { name: "Filler", scope: null, includePm: true, includeBom: false },
      base,
    );
    expect((org.pm as AssetTemplatePmLine[])[0]).not.toHaveProperty("procedure_id", PROC_S1);
    expect(org).not.toHaveProperty("bom");
    // contracts §96.2: a site's vendor stays off an org-wide template, an org-wide one is carried
    expect(org).not.toHaveProperty("vendor_id");
    expect(
      assetTemplateFromAsset(
        { ...asset, vendor_id: VENDOR_ORG },
        { name: "Filler", scope: null, includePm: false, includeBom: false },
        base,
      ),
    ).toMatchObject({ vendor_id: VENDOR_ORG });
    expect(
      assetTemplateBlockers({ pm: site.pm as AssetTemplatePmLine[], bom: base.bom }, null, siteOf),
    ).toEqual(["procedure", "part"]);
    expect(assetTemplateBlockers({ pm: [], bom: [], vendor_id: VENDOR_S1 }, null, siteOf)).toEqual([
      "vendor",
    ]);
    expect(assetTemplateBlockers({ pm: [], bom: [], vendor_id: VENDOR_S1 }, S1, siteOf)).toEqual(
      [],
    );
    expect(
      assetTemplateBlockers({ pm: [], bom: [{ part_id: PART_M, qty: 1 }] }, null, siteOf),
    ).toEqual([]);
    expect(
      assetTemplateBlockers({ pm: [], bom: [{ part_id: PART_PC, qty: 1 }] }, S2, siteOf),
    ).toEqual(["part"]);
  });
});
