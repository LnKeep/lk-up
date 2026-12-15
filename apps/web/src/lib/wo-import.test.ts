// Contracts §82: the work order import — header words, the rows of history (status, dates,
// labour, money), the problems, the update mode by external ref (§71 rules), the writes, and the
// export → import round trip (property: importing the work-orders export back in the update mode
// sends nothing).

import { LABOR_MINUTES_MAX, parsePayload, pmZone, wallOf } from "@lkup/schema";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { formatCsv, parseCsv } from "./csv.ts";
import type { CurrentValue, ImportCustomDef } from "./import-upsert.ts";
import {
  autoMapWoColumns,
  type ExistingWo,
  planWoImport,
  readHours,
  readMoney,
  readWhen,
  sameWhen,
  type WoImportContext,
  woImportWrites,
} from "./wo-import.ts";

const SITE = "01J9Z3M4Q8R2T6V0W5X7Y9ZS01";
const SITE_B = "01J9Z3M4Q8R2T6V0W5X7Y9ZS02";
const ZONE = "America/Los_Angeles";
const TOM = "01J9Z3M4Q8R2T6V0W5X7Y9ZP01";
const MIA = "01J9Z3M4Q8R2T6V0W5X7Y9ZP02";
const PRESS = "01J9Z3M4Q8R2T6V0W5X7Y9ZA01";
const SAW = "01J9Z3M4Q8R2T6V0W5X7Y9ZA02";
const MECH = "01J9Z3M4Q8R2T6V0W5X7Y9ZC01";
/** 2026-10-02 12:00 in Los Angeles. */
const NOW = Date.UTC(2026, 9, 2, 19, 0, 0);
const DAY = 86_400_000;

const baseCtx: WoImportContext = {
  sites: [
    { id: SITE, name: "Main plant", code: "MP" },
    { id: SITE_B, name: "Planta Norte", code: null },
  ],
  defaultSiteId: SITE,
  assets: [
    { id: PRESS, site_id: SITE, code: "A-0012", name: "Sealer press" },
    { id: SAW, site_id: SITE, code: "A-0031", name: "Band saw" },
  ],
  people: [
    {
      id: TOM,
      name: "Tom Tech",
      email: "tom@plant.example",
      site_ids: [SITE],
      hourly_rate: 36,
    },
    {
      id: MIA,
      name: "Mia Manager",
      email: "mia@plant.example",
      site_ids: [SITE],
      hourly_rate: null,
    },
  ],
  categories: [{ id: MECH, name: "Mechanical" }],
  zoneOf: () => ZONE,
  fileName: "old-cmms.csv",
  now: NOW,
};

let seq = 0;
/** ULIDs, so the writes pass the server's schema. */
const newId = () => `01J9Z3M4Q8R2T6V0W5X7Y9${String(++seq).padStart(4, "0")}`;

const HEADER = [
  "external_ref",
  "title",
  "asset_code",
  "type",
  "priority",
  "status",
  "reported_at",
  "due_at",
  "closed_at",
  "assignee_email",
  "category",
  "description",
  "cause",
  "action",
  "labour_hours",
  "parts_cost",
  "other_cost",
];

function plan(rows: string[][], ctx: Partial<WoImportContext> = {}, header: string[] = HEADER) {
  const all = [header, ...rows];
  return planWoImport(all, autoMapWoColumns(header, ctx.customFields ?? []), {
    ...baseCtx,
    ...ctx,
  });
}

function row(over: Record<string, string>): string[] {
  const base: Record<string, string> = {
    external_ref: "WO-1",
    title: "Replace belt",
    asset_code: "A-0012",
    type: "corrective",
    priority: "high",
    status: "closed",
    reported_at: "2026-03-04 08:15",
    due_at: "2026-03-05",
    closed_at: "2026-03-04 16:40",
    assignee_email: "tom@plant.example",
    category: "Mechanical",
    description: "",
    cause: "Worn belt",
    action: "Replaced",
    labour_hours: "",
    parts_cost: "",
    other_cost: "",
    ...over,
  };
  return HEADER.map((h) => base[h] ?? "");
}

describe("header words (contracts §82.1)", () => {
  it("matches the contract's columns and their Spanish names, each once", () => {
    expect(autoMapWoColumns(HEADER)).toEqual([
      "external_ref",
      "title",
      "asset_code",
      "type",
      "priority",
      "status",
      "reported_at",
      "due_at",
      "closed_at",
      "assignee",
      "category",
      "description",
      "cause",
      "action",
      "labour_hours",
      "parts_cost",
      "other_cost",
    ]);
    expect(
      autoMapWoColumns(["Título", "Activo", "Estado", "Fecha de cierre", "Asignado a", "Planta"]),
    ).toEqual(["title", "asset_code", "status", "closed_at", "assignee", "site"]);
  });

  it("reads the work-orders export: done_at is the closed time; created and id are this system's, never the old one's", () => {
    const header = [
      "number",
      "title",
      "type",
      "status",
      "priority",
      "category",
      "asset_code",
      "asset_name",
      "asset_codes",
      "assignee",
      "created",
      "due",
      "done_at",
      "closed_at",
      "labor_hours",
      "parts_cost",
      "other_cost",
      "external_ref",
      "reported_at",
      "id",
    ];
    const m = autoMapWoColumns(header);
    const at = (h: string) => m[header.indexOf(h)];
    expect(at("created")).toBeNull();
    expect(at("id")).toBeNull();
    expect(at("number")).toBeNull();
    expect(at("done_at")).toBe("closed_at");
    expect(at("closed_at")).toBeNull();
    expect(at("reported_at")).toBe("reported_at");
    expect(at("external_ref")).toBe("external_ref");
    expect(at("labor_hours")).toBe("labour_hours");
  });

  it("a column named like a live work-order custom field fills it", () => {
    const defs: ImportCustomDef[] = [
      { id: "D1", key: "permit_no", label: "Permit no", kind: "text", options: [] },
    ];
    expect(autoMapWoColumns(["title", "Permit no"], defs)).toEqual(["title", "cf:D1"]);
  });
});

describe("cells: dates, hours, money", () => {
  it("dates: a day, a wall-clock time in the site's zone, ISO with an offset", () => {
    const day = readWhen("2026-03-04", ZONE);
    expect(day?.dayOnly).toBe(true);
    expect(wallOf(day?.ms ?? 0, ZONE)).toMatchObject({ y: 2026, mo: 3, d: 4, h: 0, mi: 0 });
    const due = readWhen("2026-03-04", ZONE, true);
    expect(wallOf(due?.ms ?? 0, ZONE)).toMatchObject({ d: 4, h: 23, mi: 59, s: 59 });
    const wall = readWhen("2026-03-04 16:40", ZONE);
    expect(wallOf(wall?.ms ?? 0, ZONE)).toMatchObject({ d: 4, h: 16, mi: 40 });
    expect(readWhen("2026-03-04T16:40:05-08:00", ZONE)?.ms).toBe(Date.UTC(2026, 2, 5, 0, 40, 5));
    expect(readWhen("2026-03-04T16:40:05Z", ZONE)?.ms).toBe(Date.UTC(2026, 2, 4, 16, 40, 5));
    for (const bad of ["03/04/2026", "2026-02-30", "2026-03-04 25:00", "yesterday", "4.3.2026"]) {
      expect(readWhen(bad, ZONE), bad).toBeNull();
    }
    // the same day, or the same second
    expect(sameWhen(Date.UTC(2026, 2, 4, 20), day ?? { ms: 0, dayOnly: true }, ZONE)).toBe(true);
    expect(sameWhen((wall?.ms ?? 0) + 999, wall ?? { ms: 0, dayOnly: false }, ZONE)).toBe(true);
    expect(sameWhen((wall?.ms ?? 0) + 1000, wall ?? { ms: 0, dayOnly: false }, ZONE)).toBe(false);
  });

  it("hours: decimals, a decimal comma, h:mm and 1h 30m; money to the cent with either separator", () => {
    expect(readHours("1.5")).toBe(90);
    expect(readHours("1,5")).toBe(90);
    expect(readHours("1:30")).toBe(90);
    expect(readHours("1h 30m")).toBe(90);
    expect(readHours("45m")).toBe(45);
    expect(readHours("0")).toBeNull();
    expect(readHours("abc")).toBeNull();
    expect(readMoney("84.2")).toBe(84.2);
    expect(readMoney("$1,250.50")).toBe(1250.5);
    expect(readMoney("1.250,50 €")).toBe(1250.5);
    expect(readMoney("12,5")).toBe(12.5);
    expect(readMoney("0.005")).toBe(0.01);
    expect(readMoney("-3")).toBeNull();
    expect(readMoney("n/a")).toBeNull();
  });
});

describe("rows of history (contracts §82.1, §82.2)", () => {
  it("a closed row with its ref: one create with the history fields, labour at the assignee's rate split by day, the money lines", () => {
    const p = plan([row({ labour_hours: "30", parts_cost: "84.20", other_cost: "0" })]);
    expect(p.rows[0]?.problems).toEqual([]);
    expect(p.rows[0]?.action).toBe("new");
    const c = p.creates[0];
    expect(c?.payload).toMatchObject({
      site_id: SITE,
      title: "Replace belt",
      status: "closed",
      external_ref: "WO-1",
      asset_id: PRESS,
      assignee_id: TOM,
      type: "corrective",
      priority: "high",
      cause: "Worn belt",
      action: "Replaced",
      import_file: "old-cmms.csv",
    });
    expect(typeof c?.payload.reported_at).toBe("number");
    expect(typeof c?.payload.closed_at).toBe("number");
    seq = 0;
    const writes = woImportWrites(p, newId, { parts: "Imported parts", other: "Imported other" });
    expect(writes.map((w) => `${w.entity}:${w.kind}`)).toEqual([
      "work_order:create",
      "labor_entry:append",
      "labor_entry:append",
      "additional_cost:append",
    ]);
    const wo = writes[0];
    expect(wo?.payload.category_id).toBe(MECH);
    const labour = writes.filter((w) => w.entity === "labor_entry").map((w) => w.payload);
    expect(labour.map((l) => l.minutes)).toEqual([LABOR_MINUTES_MAX, 30 * 60 - LABOR_MINUTES_MAX]);
    expect(labour[0]).toMatchObject({ person_id: TOM, rate_at: 36, work_order_id: wo?.entity_id });
    // dated the closing day, its start in the site's zone
    expect(wallOf(Number(labour[0]?.worked_on), ZONE)).toMatchObject({
      y: 2026,
      mo: 3,
      d: 4,
      h: 0,
    });
    expect(writes[3]?.payload).toMatchObject({ amount: 84.2, label: "Imported parts" });
    // every write passes the schema the server checks
    for (const w of writes) {
      const subject =
        w.kind === "append"
          ? { id: w.entity_id, at: NOW, by: TOM, ...w.payload }
          : { id: w.entity_id, created_at: NOW, updated_at: NOW, ...w.payload };
      const check = parsePayload(w.entity, w.kind, subject);
      expect(check.ok, `${w.entity} ${JSON.stringify(check)}`).toBe(true);
    }
    // no stock movement, no status transition
    expect(writes.some((w) => (w.entity as string) === "inventory_movement")).toBe(false);
    expect(writes.some((w) => (w.entity as string) === "wo_status_transition")).toBe(false);
  });

  it("statuses: still-to-do words import as open; an empty status with a closed date is closed; done or closed needs a ref and a closed date", () => {
    const p = plan([
      row({ external_ref: "A", status: "In progress", closed_at: "" }),
      row({ external_ref: "B", status: "en espera", closed_at: "" }),
      row({ external_ref: "C", status: "" }),
      row({ external_ref: "", status: "done" }),
      row({ external_ref: "E", status: "Completed", closed_at: "" }),
      row({ external_ref: "F", status: "paused" }),
    ]);
    expect(p.rows.map((r) => r.values.status)).toEqual([
      "open",
      "open",
      "closed",
      "done",
      "done",
      "open",
    ]);
    expect(p.rows.map((r) => r.problems.map((x) => x.kind))).toEqual([
      [],
      [],
      [],
      ["status_needs_ref"],
      ["closed_at_missing"],
      ["unknown_value"],
    ]);
    // an open row never carries a closed time
    expect(p.creates[0]?.payload.closed_at).toBeUndefined();
  });

  it("problems: dates in the future or out of order, labour without an assignee, money, refs twice, unknown asset or person", () => {
    const p = plan([
      row({ external_ref: "1", closed_at: "2026-10-03" }),
      row({ external_ref: "2", reported_at: "2026-03-05", closed_at: "2026-03-04 10:00" }),
      row({ external_ref: "3", assignee_email: "", labour_hours: "2" }),
      row({ external_ref: "4", parts_cost: "lots" }),
      row({ external_ref: "5" }),
      row({ external_ref: " 5 " }),
      row({ external_ref: "7", asset_code: "A-9999", assignee_email: "zoe@plant.example" }),
      row({ external_ref: "8", closed_at: "2026-10-02" }),
    ]);
    const kinds = p.rows.map((r) => r.problems.map((x) => x.kind));
    expect(kinds[0]).toEqual(["date_in_future"]);
    expect(kinds[1]).toEqual(["closed_before_reported"]);
    expect(kinds[2]).toEqual(["labour_needs_assignee"]);
    expect(kinds[3]).toEqual(["money_invalid"]);
    expect(kinds[4]).toEqual(["duplicate_ref"]);
    expect(kinds[5]).toEqual(["duplicate_ref"]);
    expect(kinds[6]).toEqual(["asset_not_found", "assignee_not_found"]);
    // today is not the future
    expect(kinds[7]).toEqual([]);
  });

  it("the asset by its code or, when the file names it, by a single asset of that name; the person by email or name", () => {
    const p = plan([
      row({ external_ref: "1", asset_code: "band saw", assignee_email: "Tom Tech" }),
      row({ external_ref: "2", asset_code: "a-0012", assignee_email: "TOM@plant.example" }),
    ]);
    expect(p.creates.map((c) => [c.payload.asset_id, c.payload.assignee_id])).toEqual([
      [SAW, TOM],
      [PRESS, TOM],
    ]);
  });

  it("an unknown category is created once as a work-order category; a site the person may not write is not allowed", () => {
    const header = [...HEADER, "site"];
    const p = plan(
      [
        [...row({ external_ref: "1", category: "Hydraulics" }), ""],
        [...row({ external_ref: "2", category: "hydraulics" }), ""],
        [...row({ external_ref: "3" }), "Other plant"],
      ],
      { knownSites: [...baseCtx.sites, { id: "S3", name: "Other plant", code: null }] },
      header,
    );
    expect(p.categories).toEqual([{ key: "hydraulics", name: "Hydraulics" }]);
    expect(p.rows[2]?.problems.map((x) => x.kind)).toEqual(["not_allowed"]);
    seq = 0;
    const writes = woImportWrites(p, newId);
    expect(writes[0]).toMatchObject({
      entity: "category",
      payload: { name: "Hydraulics", applies_to: "work_order" },
    });
    const creates = writes.filter((w) => w.entity === "work_order");
    expect(creates.map((w) => w.payload.category_id)).toEqual([
      writes[0]?.entity_id,
      writes[0]?.entity_id,
    ]);
  });

  it("the matrix decides each create: refused rows are not allowed", () => {
    const p = plan([row({})], { mayWrite: () => false });
    expect(p.rows[0]?.problems).toEqual([{ kind: "not_allowed", site: "Main plant" }]);
    expect(p.creates).toEqual([]);
  });
});

describe("a second import of the same file (contracts §82.2, §71)", () => {
  const stored = (over: Partial<ExistingWo> = {}): ExistingWo => ({
    id: "WO-STORED",
    site_id: SITE,
    external_ref: "WO-1",
    title: "Replace belt",
    type: "corrective",
    priority: "high",
    status: "closed",
    description: null,
    cause: "Worn belt",
    action: "Replaced",
    asset_id: PRESS,
    assignee_id: TOM,
    category_id: MECH,
    reported_at: readWhen("2026-03-04 08:15", ZONE)?.ms ?? 0,
    due_at: readWhen("2026-03-05", ZONE, true)?.ms ?? 0,
    closed_at: readWhen("2026-03-04 16:40", ZONE)?.ms ?? 0,
    ...over,
  });

  it("report mode: a ref a live work order of the site holds is a problem", () => {
    const p = plan([row({})], { workOrders: [stored()] });
    expect(p.rows[0]?.problems).toEqual([{ kind: "ref_exists", ref: "WO-1" }]);
  });

  it("update mode: the same file changes nothing; changed cells update only those fields; never the status, labour or money", () => {
    const same = plan([row({ labour_hours: "2", parts_cost: "10" })], {
      workOrders: [stored()],
      mode: "update",
    });
    expect(same.rows[0]?.action).toBe("unchanged");
    expect(woImportWrites(same, newId)).toEqual([]);

    const changed = plan(
      [row({ title: "Replace the belt", status: "open", closed_at: "2026-03-04", priority: "" })],
      { workOrders: [stored()], mode: "update" },
    );
    expect(changed.rows[0]?.action).toBe("update");
    expect(changed.rows[0]?.changes.map((c) => c.field)).toEqual(["title"]);
    const writes = woImportWrites(changed, newId);
    expect(writes).toEqual([
      {
        entity: "work_order",
        entity_id: "WO-STORED",
        kind: "update",
        payload: { title: "Replace the belt" },
      },
    ]);
  });

  it("update mode: a ref on another site, or a deleted work order's, is a new work order", () => {
    const p = plan([row({})], {
      workOrders: [stored({ site_id: SITE_B })],
      mode: "update",
    });
    expect(p.rows[0]?.action).toBe("new");
  });
});

// ----- the export → import round trip (property) -----

const pad = (n: number, w = 2) => String(n).padStart(w, "0");

/** `isoInZone` of the server's export (apps/server/src/sync/export.ts), rebuilt here. */
function isoInZone(ms: number | null, zone: string): string {
  if (ms === null) return "";
  const w = wallOf(ms, pmZone(zone));
  const wall = Date.UTC(w.y, w.mo - 1, w.d, w.h, w.mi, w.s);
  const offsetMin = Math.round((wall - (ms - w.ms)) / 60_000);
  const sign = offsetMin < 0 ? "-" : "+";
  const abs = Math.abs(offsetMin);
  return (
    `${pad(w.y, 4)}-${pad(w.mo)}-${pad(w.d)}T${pad(w.h)}:${pad(w.mi)}:${pad(w.s)}` +
    `${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`
  );
}

/** The work-orders export's columns (`CSV_COLUMNS["work-orders"]`), a custom column before `id`. */
const EXPORT_COLUMNS = [
  "number",
  "title",
  "type",
  "status",
  "priority",
  "category",
  "asset_code",
  "asset_name",
  "asset_codes",
  "assignee",
  "created",
  "due",
  "done_at",
  "closed_at",
  "hold_reason",
  "cause",
  "action",
  "problem_code",
  "cause_code",
  "action_code",
  "request_number",
  "pm_schedule",
  "procedure",
  "source_work_order",
  "helpers",
  "labor_hours",
  "estimate_min",
  "labor_cost",
  "parts_cost",
  "other_cost",
  "total_cost",
  "team",
  "template",
  "external_ref",
  "reported_at",
];

const PERMIT: ImportCustomDef = {
  id: "DEF-PERMIT",
  key: "permit_no",
  label: "Permit no",
  kind: "text",
  options: [],
};

describe("export → import round trip (contracts §82 tests, §71.4)", () => {
  const word = fc.stringMatching(/^[A-Za-z][A-Za-z0-9 ]{0,18}[A-Za-z0-9]$/);
  const instant = fc.integer({ min: NOW - 400 * DAY, max: NOW - DAY });
  const arbWo = fc.record({
    title: word,
    type: fc.constantFrom("corrective", "preventive", "inspection", "other"),
    priority: fc.constantFrom("low", "medium", "high", "critical"),
    status: fc.constantFrom("open", "done", "closed"),
    asset: fc.constantFrom(PRESS, SAW, null),
    assignee: fc.constantFrom(TOM, MIA, null),
    category: fc.constantFrom(MECH, null),
    cause: fc.option(word, { nil: null }),
    action: fc.option(word, { nil: null }),
    reported: instant,
    closedAfter: fc.integer({ min: 0, max: 30 * DAY }),
    due: fc.option(instant, { nil: null }),
    permit: fc.option(word, { nil: null }),
    hours: fc.option(fc.integer({ min: 1, max: 40 }), { nil: null }),
    parts: fc.option(fc.integer({ min: 1, max: 99_999 }), { nil: null }),
  });

  it("importing the export back in the update mode sends nothing", () => {
    fc.assert(
      fc.property(fc.array(arbWo, { minLength: 1, maxLength: 12 }), (list) => {
        const workOrders: ExistingWo[] = [];
        const customValues = new Map<string, Map<string, CurrentValue>>();
        const records: string[][] = [];
        list.forEach((w, i) => {
          const id = `WO-${pad(i, 4)}`;
          const closedAt =
            w.status === "open" ? null : Math.min(w.reported + w.closedAfter, NOW - 1000);
          // `due_at` is the end of a day, as the form and the import write it
          const due =
            w.due === null
              ? null
              : (readWhen(isoInZone(w.due, ZONE).slice(0, 10), ZONE, true)?.ms ?? null);
          workOrders.push({
            id,
            site_id: SITE,
            external_ref: `MX-${i}`,
            title: w.title,
            type: w.type,
            priority: w.priority,
            status: w.status,
            description: null,
            cause: w.cause,
            action: w.action,
            asset_id: w.asset,
            assignee_id: w.assignee,
            category_id: w.category,
            reported_at: w.reported,
            due_at: due,
            closed_at: closedAt,
          });
          if (w.permit) {
            customValues.set(id, new Map([[PERMIT.id, { id: `V-${i}`, value: w.permit }]]));
          }
          const asset = baseCtx.assets.find((a) => a.id === w.asset);
          const person = baseCtx.people.find((x) => x.id === w.assignee);
          records.push(
            EXPORT_COLUMNS.map((c) => {
              switch (c) {
                case "number":
                  return `WO-${1000 + i}`;
                case "title":
                  return w.title;
                case "type":
                  return w.type;
                case "status":
                  return w.status;
                case "priority":
                  return w.priority;
                case "category":
                  return w.category ? "Mechanical" : "";
                case "asset_code":
                  return asset?.code ?? "";
                case "asset_name":
                  return asset?.name ?? "";
                case "asset_codes":
                  return asset?.code ?? "";
                case "assignee":
                  return person?.name ?? "";
                case "created":
                  return isoInZone(NOW, ZONE);
                case "due":
                  return isoInZone(due, ZONE);
                case "done_at":
                  return isoInZone(closedAt, ZONE);
                case "closed_at":
                  return w.status === "closed" ? isoInZone(closedAt, ZONE) : "";
                case "cause":
                  return w.cause ?? "";
                case "action":
                  return w.action ?? "";
                case "labor_hours":
                  return w.hours === null ? "" : w.hours.toFixed(2);
                case "parts_cost":
                  return w.parts === null ? "" : (w.parts / 100).toFixed(2);
                case "external_ref":
                  return `MX-${i}`;
                case "reported_at":
                  return isoInZone(w.reported, ZONE);
                default:
                  return "";
              }
            }),
          );
          records[i]?.push(w.permit ?? "", id);
        });
        const header = [...EXPORT_COLUMNS, PERMIT.label, "id"];
        const rows = parseCsv(formatCsv([header, ...records])).rows;
        const ctx: WoImportContext = {
          ...baseCtx,
          workOrders,
          customFields: [PERMIT],
          customValues,
          mode: "update",
        };
        const p = planWoImport(rows, autoMapWoColumns(rows[0] ?? [], [PERMIT]), ctx);
        const unchanged = p.rows.every((r) => r.action === "unchanged");
        if (!unchanged) {
          throw new Error(JSON.stringify(p.rows.filter((r) => r.action !== "unchanged")));
        }
        return woImportWrites(p, newId).length === 0;
      }),
      { numRuns: 150 },
    );
  });

  it("one edited title in the export is exactly one op with that field", () => {
    const stored: ExistingWo = {
      id: "WO-A",
      site_id: SITE,
      external_ref: "MX-1",
      title: "Old title",
      status: "closed",
      reported_at: NOW - 10 * DAY,
      closed_at: NOW - 9 * DAY,
    };
    const header = ["title", "status", "done_at", "external_ref", "reported_at", "id"];
    const rows = [
      header,
      [
        "New title",
        "closed",
        isoInZone(NOW - 9 * DAY, ZONE),
        "MX-1",
        isoInZone(NOW - 10 * DAY, ZONE),
        "WO-A",
      ],
    ];
    const p = planWoImport(rows, autoMapWoColumns(header), {
      ...baseCtx,
      workOrders: [stored],
      mode: "update",
    });
    expect(woImportWrites(p, newId)).toEqual([
      { entity: "work_order", entity_id: "WO-A", kind: "update", payload: { title: "New title" } },
    ]);
  });
});
