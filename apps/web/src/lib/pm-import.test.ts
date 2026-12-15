// The PM import planner (contracts §38): English and Spanish headers, the checklist mini-syntax,
// each row's problems, and the `pm_schedule` writes of the clean rows. Contracts §58.4: the files
// of 0.13.0 plan exactly as before (a golden written by 0.13.0 and a property against its checklist
// reader), sections, text and signature items, conditions, meter schedules and procedures.

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { type ChecklistItem, parsePayload } from "@lkup/schema";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { parseCsv } from "./csv.ts";
import { cleanItem } from "./pm.ts";
import {
  autoMapPmColumns,
  type PmImportContext,
  parseChecklistSpec,
  planPmImport,
  pmImportWrites,
} from "./pm-import.ts";
import { endOfDayMs } from "./wo-form.ts";

const SITE = "01J9Z3M4Q8R2T6V0W5X7Y9ZS01";
const SITE_B = "01J9Z3M4Q8R2T6V0W5X7Y9ZS02";
const TOM = "01J9Z3M4Q8R2T6V0W5X7Y9ZP01";
const MIA = "01J9Z3M4Q8R2T6V0W5X7Y9ZP02";
const SEALER = "01J9Z3M4Q8R2T6V0W5X7Y9ZA01";
const PRESS = "01J9Z3M4Q8R2T6V0W5X7Y9ZA02";

const ctx: PmImportContext = {
  sites: [
    { id: SITE, name: "Main plant", code: "MP" },
    { id: SITE_B, name: "Planta Norte", code: null },
  ],
  defaultSiteId: SITE,
  assets: [
    { id: SEALER, site_id: SITE, code: "A-0012", name: "Sealer 1" },
    { id: PRESS, site_id: SITE_B, code: "PR-1", name: "Press" },
  ],
  people: [
    { id: TOM, name: "Tom Tech", email: "tom@plant.example", site_ids: [SITE] },
    { id: MIA, name: "Mia Manager", email: null, site_ids: [SITE, SITE_B] },
  ],
  zoneOf: (id) => (id === SITE ? "America/Los_Angeles" : "America/Chicago"),
};

describe("header auto-match (English and Spanish)", () => {
  it("matches every field in both languages", () => {
    expect(
      autoMapPmColumns([
        "Title",
        "Asset",
        "Every",
        "Unit",
        "Mode",
        "First due",
        "Priority",
        "Assignee",
        "Lead days",
        "Checklist",
        "Description",
        "Site",
      ]),
    ).toEqual([
      "title",
      "asset",
      "every",
      "unit",
      "mode",
      "first_due",
      "priority",
      "assignee",
      "lead_days",
      "checklist",
      "description",
      "site",
    ]);
    expect(
      autoMapPmColumns([
        "Título",
        "Activo",
        "Cada",
        "Unidad",
        "Modo",
        "Primera fecha",
        "Prioridad",
        "Asignado a",
        "Días de aviso",
        "Lista de verificación",
        "Notas",
        "Planta",
        "Extra",
      ]),
    ).toEqual([
      "title",
      "asset",
      "every",
      "unit",
      "mode",
      "first_due",
      "priority",
      "assignee",
      "lead_days",
      "checklist",
      "description",
      "site",
      null,
    ]);
  });
});

describe("the checklist mini-syntax", () => {
  it("reads pass/fail, numbers with unit and limits, required and photo markers", () => {
    const { items, problems } = parseChecklistSpec(
      "Heater temperature#°C:150:180 | Air pressure#bar::7 | !@Sealing plate | @!Rear plate | Faces clean | !Count#:10: |  ",
    );
    expect(problems).toEqual([]);
    expect(items).toEqual([
      { id: "i1", label: "Heater temperature", kind: "number", unit: "°C", min: 150, max: 180 },
      { id: "i2", label: "Air pressure", kind: "number", unit: "bar", max: 7 },
      { id: "i3", label: "Sealing plate", kind: "photo", required: true },
      { id: "i4", label: "Rear plate", kind: "photo", required: true },
      { id: "i5", label: "Faces clean", kind: "pass_fail" },
      { id: "i6", label: "Count", kind: "number", required: true, min: 10 },
    ]);
    expect(parseChecklistSpec("").items).toEqual([]);
  });

  it("names the problems: an empty item, a bad or reversed limit, a long unit, too many items", () => {
    const { problems } = parseChecklistSpec(
      `#°C:1:2 | Temp#°C:abc:5 | Temp#°C:180:150 | Unit#${"u".repeat(21)}:1:2`,
    );
    expect(problems).toEqual([
      { kind: "item_empty", index: 1 },
      { kind: "limit_invalid", index: 2, text: "abc" },
      { kind: "limits_reversed", index: 3 },
      { kind: "unit_too_long", index: 4 },
    ]);
    const many = Array.from({ length: 51 }, (_, i) => `Item ${i}`).join("|");
    expect(parseChecklistSpec(many).problems).toEqual([{ kind: "too_many_items" }]);
  });
});

describe("planPmImport (contracts §38)", () => {
  const csv = [
    "title,asset,every,unit,mode,first due,priority,assignee,lead days,checklist",
    "Sealer heaters check,A-0012,1,week,floating,2026-10-05,high,Tom Tech,2,Heater temperature#°C:150:180|!@Sealing plate",
    "Compressor service,a-0012,3,month,,2026-12-01,,tom@plant.example,,Air filter replaced",
    "No asset,,1,week,fixed,2026-10-05,,,,",
    "Unknown asset,X-9,1,week,fixed,2026-10-05,,,,",
    "Bad interval,A-0012,0,fortnight,sometimes,05/10/2026,urgent,Nobody,99,Temp#°C:180:150",
    ",A-0012,1,week,fixed,2026-10-05,,,,",
    "Other site,PR-1,1,week,fixed,2026-10-05,,Mia Manager,,",
  ].join("\n");

  it("plans the rows: defaults, assets by code, people by name or email, problems per row, writes in order", () => {
    const { rows } = parseCsv(csv);
    const plan = planPmImport(rows, autoMapPmColumns(rows[0] ?? []), ctx);
    expect(plan.rows).toHaveLength(7);
    expect(plan.rows.map((r) => r.problems.map((p) => p.kind))).toEqual([
      [],
      [],
      ["asset_missing"],
      ["asset_not_found"],
      [
        "interval_invalid",
        "unit_unknown",
        "mode_unknown",
        "first_due_invalid",
        "assignee_not_found",
        "lead_invalid",
        "checklist",
      ],
      ["title_missing"],
      ["asset_not_found"],
    ]);
    expect(plan.rows[4]?.values.priority).toBe("critical");
    expect(plan.schedules.map((s) => s.row)).toEqual([2, 3]);
    expect(plan.schedules[0]?.payload).toEqual({
      site_id: SITE,
      asset_id: SEALER,
      title: "Sealer heaters check",
      priority: "high",
      interval_count: 1,
      interval_unit: "week",
      mode: "floating",
      start_at: endOfDayMs("2026-10-05", "America/Los_Angeles"),
      lead_days: 2,
      active: true,
      assignee_id: TOM,
      checklist: {
        version: 1,
        items: [
          { id: "i1", label: "Heater temperature", kind: "number", unit: "°C", min: 150, max: 180 },
          { id: "i2", label: "Sealing plate", kind: "photo", required: true },
        ],
      },
    });
    // defaults: fixed, medium, three days of lead; the assignee by email, the code any case
    expect(plan.schedules[1]?.payload).toMatchObject({
      asset_id: SEALER,
      mode: "fixed",
      priority: "medium",
      lead_days: 3,
      assignee_id: TOM,
      interval_count: 3,
      interval_unit: "month",
    });
    let n = 0;
    const writes = pmImportWrites(plan, () => `ID${++n}`);
    expect(writes.map((w) => [w.entity, w.entity_id, w.kind, w.payload.title])).toEqual([
      ["pm_schedule", "ID1", "create", "Sealer heaters check"],
      ["pm_schedule", "ID2", "create", "Compressor service"],
    ]);
  });

  it("reads Spanish values and a site column; the asset must be on the row's site", () => {
    const { rows } = parseCsv(
      [
        "título;activo;cada;unidad;modo;primera fecha;prioridad;asignado;planta",
        "Revisión prensa;PR-1;2;semanas;flotante;2026-11-01;alta;Mia Manager;Planta Norte",
        "Otra;PR-1;1;mes;fijo;2026-11-01;;;Main plant",
      ].join("\n"),
    );
    const plan = planPmImport(rows, autoMapPmColumns(rows[0] ?? []), ctx);
    expect(plan.rows[0]?.problems).toEqual([]);
    expect(plan.schedules[0]?.payload).toMatchObject({
      site_id: SITE_B,
      asset_id: PRESS,
      interval_count: 2,
      interval_unit: "week",
      mode: "floating",
      priority: "high",
      assignee_id: MIA,
      start_at: endOfDayMs("2026-11-01", "America/Chicago"),
    });
    expect(plan.rows[1]?.problems).toEqual([{ kind: "asset_not_found", code: "PR-1" }]);
  });
});

// ----- contracts §58.4: the import speaks wave 8 -----

/**
 * The checklist cell as the 0.13.0 import read it (`parseChecklistSpec` of that release, kept
 * here as the reference): items split on `|`; `!` required, `@` photo; `#unit:min:max` a number.
 */
function checklist013(text: string): { items: ChecklistItem[]; problems: unknown[] } {
  const items: ChecklistItem[] = [];
  const problems: unknown[] = [];
  const parts = text
    .split("|")
    .map((s) => s.trim())
    .filter((s) => s !== "");
  if (parts.length > 50) problems.push({ kind: "too_many_items" });
  parts.forEach((part, i) => {
    const index = i + 1;
    let rest = part;
    let required = false;
    let photo = false;
    while (rest.startsWith("!") || rest.startsWith("@")) {
      if (rest.startsWith("!")) required = true;
      else photo = true;
      rest = rest.slice(1).trim();
    }
    const item: ChecklistItem = {
      id: `i${index}`,
      label: rest,
      kind: photo ? "photo" : "pass_fail",
    };
    const hash = rest.indexOf("#");
    if (hash >= 0 && !photo) {
      item.label = rest.slice(0, hash).trim();
      const [unit = "", minText = "", maxText = ""] = rest
        .slice(hash + 1)
        .split(":")
        .map((s) => s.trim());
      item.kind = "number";
      if (unit !== "") {
        if (unit.length > 20) problems.push({ kind: "unit_too_long", index });
        else item.unit = unit;
      }
      for (const [key, raw] of [
        ["min", minText],
        ["max", maxText],
      ] as const) {
        if (raw === "") continue;
        const value = Number(raw.replace(",", "."));
        if (!Number.isFinite(value)) problems.push({ kind: "limit_invalid", index, text: raw });
        else item[key] = value;
      }
      if (item.min !== undefined && item.max !== undefined && item.min > item.max) {
        problems.push({ kind: "limits_reversed", index });
      }
    }
    if (required) item.required = true;
    if (item.label === "") problems.push({ kind: "item_empty", index });
    else if (item.label.length > 200) problems.push({ kind: "item_too_long", index });
    items.push(cleanItem(item));
  });
  return { items, problems };
}

const COMPRESSOR = "01J9Z3M4Q8R2T6V0W5X7Y9ZA03";
const RUN_HOURS = "01J9Z3M4Q8R2T6V0W5X7Y9ZM01";
const TEMP_GAUGE = "01J9Z3M4Q8R2T6V0W5X7Y9ZM02";
const GUARD = "01J9Z3M4Q8R2T6V0W5X7Y9ZR01";
const GUARD_B = "01J9Z3M4Q8R2T6V0W5X7Y9ZR02";
const NOW = Date.UTC(2026, 8, 29, 18);

/** The context of the 0.13.0 fixtures, with meters and procedures that must change nothing. */
const ctx8: PmImportContext = {
  ...ctx,
  assets: [...ctx.assets, { id: COMPRESSOR, site_id: SITE, code: "A-0031", name: "Compressor" }],
  meters: [
    { id: RUN_HOURS, asset_id: COMPRESSOR, name: "Run hours", unit: "h", kind: "counter" },
    { id: TEMP_GAUGE, asset_id: COMPRESSOR, name: "Oil temperature", unit: "°C", kind: "gauge" },
  ],
  procedures: [
    { id: GUARD, site_id: null, title: "Guard check" },
    { id: GUARD_B, site_id: SITE_B, title: "Lockout" },
  ],
  now: NOW,
};

describe("0.13.0 files import exactly as before (contracts §58.4)", () => {
  /** The fixtures of 0.13.0: its template and the files of its tests (this file, PmImport.test). */
  const FIXTURES: Record<string, string> = {
    template: [
      "title,asset,every,unit,mode,first due,priority,assignee,lead days,checklist",
      "Sealer heaters check,A-0012,1,week,floating,2026-10-05,high,Tom Tech,2,Heater temperature#°C:150:180|Air pressure#bar:5.5:7|!@Sealing plate|Sealing faces clean",
      "Compressor service,A-0031,3,month,fixed,2026-12-01,medium,,7,Air filter replaced|Oil level correct|Running hours#h::",
    ].join("\r\n"),
    english: [
      "title,asset,every,unit,mode,first due,priority,assignee,lead days,checklist",
      "Sealer heaters check,A-0012,1,week,floating,2026-10-05,high,Tom Tech,2,Heater temperature#°C:150:180|!@Sealing plate",
      "Compressor service,a-0012,3,month,,2026-12-01,,tom@plant.example,,Air filter replaced",
      "No asset,,1,week,fixed,2026-10-05,,,,",
      "Unknown asset,X-9,1,week,fixed,2026-10-05,,,,",
      "Bad interval,A-0012,0,fortnight,sometimes,05/10/2026,urgent,Nobody,99,Temp#°C:180:150",
      ",A-0012,1,week,fixed,2026-10-05,,,,",
      "Other site,PR-1,1,week,fixed,2026-10-05,,Mia Manager,,",
    ].join("\n"),
    spanish: [
      "título;activo;cada;unidad;modo;primera fecha;prioridad;asignado;planta",
      "Revisión prensa;PR-1;2;semanas;flotante;2026-11-01;alta;Mia Manager;Planta Norte",
      "Otra;PR-1;1;mes;fijo;2026-11-01;;;Main plant",
    ].join("\n"),
    page: [
      "título;activo;cada;unidad;modo;primera fecha;prioridad;días de aviso;lista",
      "Sealer heaters check;A-0012;1;semana;flotante;2026-10-05;alta;2;Heater temperature#°C:150:180|!@Sealing plate|Guards closed",
      "Compressor service;X-9;3;mes;fijo;2026-12-01;;;Air filter replaced",
      "Bad;A-0012;0;semana;fijo;05/10/2026;;;Temp#°C:180:150",
    ].join("\n"),
  };

  it("the fixtures plan the very rows, problems and payloads the 0.13.0 import planned (golden written by 0.13.0)", () => {
    const golden = JSON.parse(
      readFileSync(resolve(import.meta.dirname, "__golden__", "pm-import", "0.13.0.json"), "utf8"),
    ) as Record<string, unknown>;
    expect(Object.keys(golden).sort()).toEqual(Object.keys(FIXTURES).sort());
    for (const [name, text] of Object.entries(FIXTURES)) {
      const { rows } = parseCsv(text);
      const plan = planPmImport(rows, autoMapPmColumns(rows[0] ?? []), ctx8);
      const seen = JSON.parse(
        JSON.stringify({
          rows: plan.rows.map((r) => [r.row, r.problems]),
          schedules: plan.schedules,
        }),
      );
      expect(seen, name).toEqual(golden[name]);
      // nothing of wave 8 appears in an old file
      expect(plan.rows.every((r) => r.values.meter === null && r.values.procedure === null)).toBe(
        true,
      );
      // nor of §96.4
      expect(plan.schedules.every((sc) => !("require_scan" in sc.payload))).toBe(true);
    }
  });

  it("property: a checklist cell 0.13.0 read without problems reads the same", () => {
    const glyph = fc.constantFrom(..."#!@:| aC°1-.,ifsectongpxlé");
    const shaped = fc
      .array(
        fc
          .tuple(
            fc.constantFrom("", "!", "@", "!@"),
            fc.constantFrom("", "#", "#section ", "#if fail: ", "#sign ", "#text ", "#si falla: "),
            fc.constantFrom("", "Guard", "Temp#°C:1:2", "#text x", " Photo "),
          )
          .map((p) => p.join("")),
        { maxLength: 6 },
      )
      .map((parts) => parts.join("|"));
    let compared = 0;
    fc.assert(
      fc.property(
        fc.oneof(
          fc.array(glyph, { maxLength: 40 }).map((a) => a.join("")),
          shaped,
        ),
        (cell) => {
          const before = checklist013(cell);
          if (before.problems.length > 0) return;
          compared += 1;
          expect(parseChecklistSpec(cell)).toEqual(before);
        },
      ),
      { numRuns: 3000 },
    );
    expect(compared).toBeGreaterThan(300);
  });
});

describe("the checklist of wave 8 (contracts §58.4)", () => {
  it("reads sections, text and signature items and conditions, in English and Spanish", () => {
    const { items, problems } = parseChecklistSpec(
      "#section Safety | Guard intact? | #if fail: !@Photo of the damage | #if fail: #text What was done | #section Close | Lamp works | #if 2 pass: Label readable | #si falla: #texto Qué falta | !#sign Technician | #firma !Supervisor",
    );
    expect(problems).toEqual([]);
    expect(items).toEqual([
      { id: "i1", label: "Safety", kind: "section" },
      { id: "i2", label: "Guard intact?", kind: "pass_fail" },
      {
        id: "i3",
        label: "Photo of the damage",
        kind: "photo",
        required: true,
        show_if: { item: "i2", answer: "fail" },
      },
      {
        id: "i4",
        label: "What was done",
        kind: "text",
        show_if: { item: "i2", answer: "fail" },
      },
      { id: "i5", label: "Close", kind: "section" },
      { id: "i6", label: "Lamp works", kind: "pass_fail" },
      {
        id: "i7",
        label: "Label readable",
        kind: "pass_fail",
        show_if: { item: "i2", answer: "pass" },
      },
      { id: "i8", label: "Qué falta", kind: "text", show_if: { item: "i7", answer: "fail" } },
      { id: "i9", label: "Technician", kind: "signature", required: true },
      { id: "i10", label: "Supervisor", kind: "signature", required: true },
    ]);
    // the schema the server checks takes it as it is
    const payload = { version: 1, items };
    expect(
      parsePayload("pm_schedule", "create", {
        id: "00000000000000000000000000",
        created_at: 0,
        updated_at: 0,
        site_id: SITE,
        title: "Guards",
        interval_count: 1,
        interval_unit: "week",
        start_at: 0,
        checklist: payload,
      }).ok,
    ).toBe(true);
  });

  it("names the problems: a condition without a verdict or a pass/fail item to follow, a marked section", () => {
    const { problems } = parseChecklistSpec(
      "#if fail: Nothing above | Temp#°C:1:2 | #if maybe: X | #if 2 fail: Not pass/fail | #if 9 pass: Later | #if fail: #section Heading | !#section Marked | #section | #if fail:",
    );
    expect(problems).toEqual([
      { kind: "condition_invalid", index: 1 },
      { kind: "condition_invalid", index: 3 },
      { kind: "condition_invalid", index: 4 },
      { kind: "condition_invalid", index: 5 },
      { kind: "section_invalid", index: 6 },
      { kind: "section_invalid", index: 7 },
      { kind: "item_empty", index: 8 },
      { kind: "item_empty", index: 9 },
    ]);
    // an unknown word after "#" stays what it was in 0.13.0: an item without a label
    expect(parseChecklistSpec("#seal Faces").problems).toEqual([{ kind: "item_empty", index: 1 }]);
  });
});

describe("meter schedules and procedures in the import (contracts §58.4)", () => {
  it("matches the new columns in English and Spanish", () => {
    expect(
      autoMapPmColumns([
        "Title",
        "Asset",
        "Meter",
        "Meter every",
        "Meter first due",
        "Meter lead",
        "Procedure",
      ]),
    ).toEqual([
      "title",
      "asset",
      "meter",
      "meter_every",
      "meter_first_due",
      "meter_lead",
      "procedure",
    ]);
    expect(
      autoMapPmColumns([
        "Título",
        "Activo",
        "Medidor",
        "Medidor cada",
        "Medidor primer vencimiento",
        "Medidor aviso",
        "Procedimiento",
      ]),
    ).toEqual([
      "title",
      "asset",
      "meter",
      "meter_every",
      "meter_first_due",
      "meter_lead",
      "procedure",
    ]);
  });

  it("a row with a meter is a meter schedule: the counter of its asset by name, the interval, the first due value and the lead; the calendar columns are ignored", () => {
    const { rows } = parseCsv(
      [
        "title,asset,every,unit,mode,first due,meter,meter every,meter first due,meter lead,checklist,procedure",
        'Gearbox oil,A-0031,,,,,run HOURS,500,"12 500",40,Oil drained#L:18:24,',
        'Filter,A-0031,3,month,fixed,2026-12-01,Run hours,"250,5",,,,Guard check',
        "Gauge,A-0031,,,,,Oil temperature,100,,,,",
        "Unknown meter,A-0031,,,,,Hours,100,,,,",
        "No meter,A-0031,,,meter,,,,,,,",
        "Stray every,A-0031,,,,,,500,,,,",
        "Bad numbers,A-0031,,,,,Run hours,0,soon,-5,,",
        "No interval,A-0031,,,,,Run hours,,,,,",
        "Unknown procedure,A-0012,1,week,fixed,2026-10-05,,,,,,Nope",
        "Other site's,A-0012,1,week,fixed,2026-10-05,,,,,,Lockout",
      ].join("\n"),
    );
    const plan = planPmImport(rows, autoMapPmColumns(rows[0] ?? []), ctx8);
    expect(plan.rows.map((r) => r.problems)).toEqual([
      [],
      [],
      [{ kind: "meter_not_counter", name: "Oil temperature" }],
      [{ kind: "meter_not_found", name: "Hours" }],
      [{ kind: "meter_missing" }],
      [{ kind: "meter_missing" }],
      [
        { kind: "meter_interval_invalid", value: "0" },
        { kind: "meter_due_invalid", value: "soon" },
        { kind: "meter_lead_invalid", value: "-5" },
      ],
      [{ kind: "meter_interval_missing" }],
      [{ kind: "procedure_not_found", value: "Nope" }],
      [{ kind: "procedure_not_found", value: "Lockout" }],
    ]);
    const endOfToday = endOfDayMs("2026-09-29", "America/Los_Angeles");
    expect(plan.schedules[0]?.payload).toEqual({
      site_id: SITE,
      asset_id: COMPRESSOR,
      title: "Gearbox oil",
      priority: "medium",
      interval_count: 1,
      interval_unit: "year",
      mode: "meter",
      start_at: endOfToday,
      lead_days: 3,
      active: true,
      meter_id: RUN_HOURS,
      meter_interval: 500,
      meter_lead: 40,
      meter_due: 12500,
      checklist: {
        version: 1,
        items: [{ id: "i1", label: "Oil drained", kind: "number", unit: "L", min: 18, max: 24 }],
      },
    });
    // a meter row ignores the calendar columns; no first due value = the server sets it
    expect(plan.schedules[1]?.payload).toMatchObject({
      mode: "meter",
      interval_count: 1,
      interval_unit: "year",
      meter_interval: 250.5,
      meter_lead: 0,
      procedure_id: GUARD,
    });
    expect(plan.schedules[1]?.payload).not.toHaveProperty("meter_due");
    expect(plan.rows[0]?.values.meter).toEqual({
      name: "run HOURS",
      id: RUN_HOURS,
      unit: "h",
      interval: 500,
      due: 12500,
      lead: 40,
    });
  });

  it("a procedure by title: the row's site's before the one for all sites", () => {
    const withSite: PmImportContext = {
      ...ctx8,
      procedures: [
        { id: GUARD, site_id: null, title: "Guard check" },
        { id: GUARD_B, site_id: SITE_B, title: "Guard check" },
      ],
    };
    const { rows } = parseCsv(
      [
        "title;activo;cada;unidad;primera fecha;planta;procedimiento",
        "Prensa;PR-1;1;semana;2026-10-05;Planta Norte;guard CHECK",
        "Sellado;A-0012;1;semana;2026-10-05;Main plant;Guard check",
      ].join("\n"),
    );
    const plan = planPmImport(rows, autoMapPmColumns(rows[0] ?? []), withSite);
    expect(plan.rows.map((r) => r.problems)).toEqual([[], []]);
    expect(plan.schedules.map((s) => s.payload.procedure_id)).toEqual([GUARD_B, GUARD]);
  });
});

describe("the optional require_scan column (contracts §96.4)", () => {
  it("reads none / start / close / both and their words in English and Spanish; empty is none; anything else is a problem", () => {
    const { rows } = parseCsv(
      [
        "title,asset,every,unit,first due,require scan",
        "A,A-0012,1,week,2026-10-05,both",
        "B,A-0012,1,week,2026-10-05,Before Start",
        "C,A-0012,1,week,2026-10-05,antes de terminar",
        "D,A-0012,1,week,2026-10-05,",
        "E,A-0012,1,week,2026-10-05,No requerido",
        "F,A-0012,1,week,2026-10-05,always",
      ].join("\n"),
    );
    const mapping = autoMapPmColumns(rows[0] ?? []);
    expect(mapping[5]).toBe("require_scan");
    expect(autoMapPmColumns(["Escaneo en la máquina"])).toEqual(["require_scan"]);
    const plan = planPmImport(rows, mapping, ctx8);
    expect(plan.rows.map((r) => r.values.require_scan)).toEqual([
      "both",
      "start",
      "close",
      "none",
      "none",
      "none",
    ]);
    expect(plan.rows[5]?.problems).toEqual([{ kind: "scan_unknown", value: "always" }]);
    // the payload carries it only when it asks for a scan, as the PM form writes it
    expect(plan.schedules.map((sc) => sc.payload.require_scan)).toEqual([
      "both",
      "start",
      "close",
      undefined,
      undefined,
    ]);
    for (const sc of plan.schedules) {
      expect(
        parsePayload("pm_schedule", "create", {
          id: "00000000000000000000000000",
          created_at: 0,
          updated_at: 0,
          ...sc.payload,
        }).ok,
      ).toBe(true);
    }
  });
});
