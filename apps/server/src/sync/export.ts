// Export (contracts §30, §35, §37, §38, §40, §41; plan 4.2, 7 "export everything, anytime"). `GET
// /api/export/<dataset>.<format>` — assets, locations, work orders (with their helpers and cost,
// §40, and the procedure their checklist came from, §58.5), requests, downtime, components and
// installations (§37), meters and meter readings (§38), parts and stock movements (§35), labour
// entries and additional costs (§40), failure codes (§55), procedures (§58.5), vendors (§84.1),
// the reservations of parts for work orders and the inventory counts with their lines (§114.4)
// as CSV (for people:
// names resolved, dates in the site's timezone) or JSON (raw fields) — for managers and up; assets
// and work orders carry their custom fields (§41): one CSV column per live definition after the
// built-in ones and before `id`, `custom: { key: value }` on the JSON rows;
// `GET /api/export/everything.json` — every synced entity the administrator reads plus the blob
// list — for administrators. The rows are the actor's projection of the authority's state, the
// same visibility as `/sync/bootstrap` (`canRead` of the matrix), so an export never shows what the
// person's phone could not. Every export is audited (`export { dataset, format, rows }`).
// Contracts §70.3: `<dataset>.xlsx` writes the CSV's header and records as one Excel sheet, the
// numeric columns (`XLSX_NUMERIC`) as number cells.
// Contracts §122.13: `costs-by-gl` — one row per spend line (`spendLines` of @lkup/schema: labour,
// other costs and parts RECEIVED, the figures of Reports → Budget) with its GL code; and a last
// `gl_code` column on work orders, labour, costs, movements, parts and the purchase order CSV.
// Review M1 of §122: the files whose every row is a cost (`costs-by-gl`, `labor`, `costs`, `MONEY_DATASETS`) carry
// only the sites where the caller sees money (`seesCosts`, `exportSites`): «All sites» is those sites, and
// `?site=` naming another is `403 forbidden`.
// Contracts §126.1: the other files with a money column (`work-orders`, `assets`, `parts`, `movements`,
// `vendor-parts`, `stock-counts`) keep all the caller's sites, but a money cell of a row whose site the caller
// does not see money at is empty (`EXPORT_MONEY`, `moneyAtOf`); the row and its other cells stay.
// Contracts §59.3: a numeric CSV cell is a plain number — no thousands separator, unit or currency
// sign, a dot for decimals (units and currencies have columns of their own).

import {
  type Actor,
  type CountLine,
  compareLines,
  csvNumber,
  downtimeReasonOf,
  type EntityName,
  fiscalStartMonthOf,
  fiscalYearOf,
  type GlLookup,
  type GlSource,
  glCodeOf,
  glLookupFrom,
  glOfPart,
  glOfWorkOrder,
  heldByPart,
  heldInRooms,
  hoursOf,
  isLiveLine,
  isPartsUse,
  laborCost,
  lineCost,
  lkReadingDevice,
  MONEY_FIELDS,
  moneySiteIds,
  moneyText,
  pmZone,
  type ReservationLine,
  type ReservationMovement,
  type ReservationRef,
  ROLES,
  type Role,
  reservationLines,
  type ScanFact,
  type SpendInput,
  type SpendLine,
  type StockMovement,
  SYNCED_ENTITIES,
  scanCsv,
  scanFactOf,
  scanVerdict,
  seesCosts,
  spendInputFrom,
  spendLines,
  stockByPart,
  stockOf,
  unitPriceText,
  type WorkOrderTotals,
  wallOf,
  withoutMoney,
  workOrderTotals,
} from "@lkup/schema";
import { guardFormula } from "@lkup/schema/report-data";
import { type EntityState, liveLinks } from "@lkup/sync";
import { type Context, Hono } from "hono";
import { clientVersionGate, MIN_CLIENT_VERSION } from "../client-version.ts";
import type { ClientIp } from "./account.ts";
import { getBlobRow } from "./blobs.ts";
import { requireSession, type SyncEnv } from "./routes.ts";
import type { SyncRuntime } from "./runtime.ts";
import { sessionActor } from "./session-actor.ts";
import { XLSX_TYPE, type XlsxColumn, xlsxBytes } from "./xlsx.ts";

export const EXPORT_DATASETS = [
  "assets",
  "locations",
  "work-orders",
  "requests",
  "downtime",
  "components",
  "installations",
  "meters",
  "meter-readings",
  "parts",
  "movements",
  "labor",
  "costs",
  "failure-codes",
  "procedures",
  // Contracts §80.4: the machines' bills of materials (compatibility rows with a quantity).
  "bom",
  // Contracts §84.1: the vendors of the exported sites and the org-wide ones.
  "vendors",
  // Contracts §101.5: the parts' offers from vendors (the price lists).
  "vendor-parts",
  // Contracts §109.6: the parts' own limits in a storeroom (§100.5).
  "part-storeroom-limits",
  // Contracts §114.4: the parts reserved for work orders (§105) and the inventory counts (§104).
  "part-reservations",
  "stock-counts",
  "stock-count-lines",
  // Contracts §122.13: the spend lines of the sites, each with its GL code (Reports → Budget adds up
  // to the same figures).
  "costs-by-gl",
] as const;
export type ExportDataset = (typeof EXPORT_DATASETS)[number];

// Contracts §70.3: `xlsx` — the CSV's header and records as one Excel sheet.
export const EXPORT_FORMATS = ["csv", "json", "xlsx"] as const;
export type ExportFormat = (typeof EXPORT_FORMATS)[number];

/**
 * The entity behind each dataset. `costs-by-gl` has none: it is built from three entities at once
 * (`spendLines`), before the entity of a dataset is looked up.
 */
export const DATASET_ENTITY: Record<Exclude<ExportDataset, "costs-by-gl">, EntityName> = {
  assets: "asset",
  locations: "location",
  "work-orders": "work_order",
  requests: "request",
  downtime: "downtime_event",
  components: "component_instance",
  installations: "installation_record",
  meters: "meter",
  "meter-readings": "meter_reading",
  parts: "part",
  movements: "inventory_movement",
  labor: "labor_entry",
  costs: "additional_cost",
  "failure-codes": "failure_code",
  procedures: "procedure",
  bom: "part_compatibility",
  vendors: "vendor",
  "vendor-parts": "vendor_part",
  "part-storeroom-limits": "part_storeroom_limits",
  "part-reservations": "part_reservation",
  "stock-counts": "stock_count",
  "stock-count-lines": "stock_count_line",
};

/** The CSV header of each dataset (English, contracts §30, §37, §40); `deleted_at` is added with `?deleted=1`. */
export const CSV_COLUMNS: Record<ExportDataset, readonly string[]> = {
  assets: [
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
    // Contracts §84.2: the vendor's name and the warranty's last day on the site's calendar — the
    // last data columns (the custom fields go after them, `id` closes the dataset); the asset
    // import reads both back.
    "vendor",
    "warranty_until",
    // Contracts §102.5: the purchase day, its cost (to the cent) and the expected life in months,
    // after the warranty and before the custom fields; the asset import reads them back.
    "purchase_date",
    "purchase_cost",
    "expected_life_months",
    "id",
  ],
  locations: ["code", "name", "path", "site", "id"],
  "work-orders": [
    "number",
    "title",
    "type",
    "status",
    "priority",
    "category",
    "asset_code",
    "asset_name",
    // Contracts §62.5: every asset of a round — the main one, then the listed ones — `;`-separated.
    "asset_codes",
    "assignee",
    "created",
    "due",
    "done_at",
    "closed_at",
    "hold_reason",
    "cause",
    "action",
    // Contracts §55: the failure codes (the code; the names are in `failure-codes`).
    "problem_code",
    "cause_code",
    "action_code",
    "request_number",
    "pm_schedule",
    // Contracts §58.5: the title of the procedure the checklist was copied from.
    "procedure",
    "source_work_order",
    "helpers",
    "labor_hours",
    // Contracts §64: the estimate in minutes, empty when none.
    "estimate_min",
    "labor_cost",
    "parts_cost",
    "other_cost",
    "total_cost",
    // Contracts §69.4: the team's name, empty when none (the last data column: `id` closes every
    // dataset, the custom fields go before it).
    "team",
    // Contracts §77.4: the name of the template the work order was made from, empty when none
    // (beside `team`, before `id`).
    "template",
    // Contracts §78.5: the hold's words — a configurable reason's label, else the built-in code
    // (`hold_reason` above keeps the code since §30, so this one is `hold_reason_label`); after
    // `template`, before `id`.
    "hold_reason_label",
    // Contracts §82: the id in the CMMS it was imported from and when it was reported there; empty
    // for a work order made here. The work order import keys an update by `external_ref`.
    "external_ref",
    "reported_at",
    // Contracts §89.2: the label scans it asked for — `yes`, `no` (a moment reached without one),
    // `manual` (confirmed by hand), empty when it asked for none or none is due yet.
    "scan",
    // Contracts §97.3: the number of its parent work order (a live `parent_of` link), empty when
    // none — or when the parent is one the reader does not read (the link is then not theirs).
    "parent",
    "id",
    // Contracts §122.13: the GL code of its category, after `id` (a later column; the custom fields
    // stay before `id`); the work order import ignores it.
    "gl_code",
    // Contracts §169.5: `yes` for a quick fix (§166), empty otherwise (a later column).
    "quick_fix",
  ],
  requests: [
    "number",
    "title",
    "status",
    "priority",
    "asset_code",
    "reporter",
    "created",
    "triaged_at",
    "work_order_number",
    "reject_reason",
    "id",
    // Contracts §169.5: `request` or `remark` (after `id`, a later column; no importer reads it).
    "kind",
  ],
  downtime: [
    "asset_code",
    "asset_name",
    "started",
    "ended",
    "duration_min",
    "reason",
    "note",
    "request_number",
    "work_order_number",
    // Contracts §86.2: the reason's words — a configurable reason's label, else the built-in code
    // (`reason` above keeps the code since §30); before `id`.
    "reason_label",
    "id",
  ],
  components: [
    "serial",
    "name",
    "part_code",
    "manufacturer",
    "model",
    "status",
    "position_code",
    "position_name",
    "installed_at",
    "site",
    "id",
  ],
  installations: [
    "at",
    "serial",
    "action",
    "position_code",
    "work_order_number",
    "by",
    "note",
    "id",
  ],
  // Contracts §122.13: `gl_code` closes the datasets that carry money — the code of the cost.
  labor: [
    "worked_on",
    "work_order_number",
    "person",
    "minutes",
    "rate_at",
    "cost",
    "note",
    "id",
    "gl_code",
  ],
  costs: ["at", "work_order_number", "label", "amount", "note", "id", "gl_code"],
  // Contracts §55: org-wide, every code of every kind (inactive ones too).
  "failure-codes": ["kind", "code", "name", "description", "active", "id"],
  // Contracts §58.5: org-wide ones ("All sites") and those of the exported sites; `items` counts
  // what is answered (sections are headings).
  procedures: ["title", "site", "items", "active", "updated", "id"],
  // Contracts §84.1: «All sites» for an org-wide vendor; the vendor import reads every column back.
  vendors: ["name", "site", "contact", "phone", "email", "website", "note", "id"],
  // Contracts §101.5: `site` is the offer's scope («All sites» for an org-wide one).
  "vendor-parts": [
    "part_code",
    "part",
    "vendor",
    "site",
    "vendor_part_no",
    "unit_price",
    "lead_time_days",
    "min_order_qty",
    "preferred",
    "note",
    "id",
  ],
  // Contracts §109.6: one row per part and storeroom with limits of its own; `site` the site's name,
  // `storeroom` the storeroom's code; the storeroom-limits import reads every column back.
  "part-storeroom-limits": ["part_code", "part", "site", "storeroom", "min_qty", "max_qty", "id"],
  // Contracts §114.4: one row per live reservation; `qty` the row's, `issued` and `held` the line's
  // (work order, part, storeroom — §105.2), `status` the work order's («removed» when it is);
  // `storeroom` the storeroom's code.
  "part-reservations": [
    "work_order",
    "work_order_title",
    "part_code",
    "part",
    "site",
    "storeroom",
    "qty",
    "issued",
    "held",
    "status",
    "note",
    "reserved_at",
    "id",
  ],
  // Contracts §114.4: one row per count session; `parts_counted` the parts with a live line,
  // `adjustments` and `difference_value` what the close wrote (empty until a session is closed);
  // `id` is the `count_id` of the lines file.
  "stock-counts": [
    "started_at",
    "site",
    "storeroom",
    "status",
    "category",
    "bin_prefix",
    "blind",
    "parts_counted",
    "adjustments",
    "difference_value",
    "started_by",
    "closed_at",
    "closed_by",
    "note",
    "id",
  ],
  // Contracts §114.4: one row per live count line, history included; `latest` marks the line that
  // is the part's count in its session.
  "stock-count-lines": [
    "counted_at",
    "site",
    "storeroom",
    "part_code",
    "part",
    "qty",
    "counted_by",
    "latest",
    "note",
    "count_id",
    "id",
  ],
  // Contracts §122.13: one row per spend line, by GL code (none last), date, id; `date` the day on the
  // site's calendar, `fiscal_year` named by the year it starts in, `amount` empty when unknown,
  // `purchase_order` and `vendor` of a receipt from an order, `item` the person, the cost's label or
  // the part's code, `quantity` in hours or in the part's unit, `source` the entity of the row.
  "costs-by-gl": [
    "date",
    "fiscal_year",
    "site",
    "currency",
    "gl_code",
    "gl_name",
    "kind",
    "amount",
    "work_order",
    "purchase_order",
    "vendor",
    "item",
    "quantity",
    "unit",
    "source",
    "id",
  ],
  meters: ["asset_code", "name", "unit", "kind", "last_value", "last_read_at", "id"],
  "meter-readings": [
    "read_at",
    "asset_code",
    "meter",
    "value",
    "unit",
    "reset",
    "work_order_number",
    "by",
    "note",
    "id",
  ],
  // Contracts §35: the importer's headers, so a parts CSV imports back; `stock` is Σ delta now.
  // Contracts §72.1: `max_qty` beside the minimum (the importer reads it back).
  parts: [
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
    // Contracts §109.5: on hand of the `stock` cell's scope minus what open work orders hold
    // there (§105); at the end, after `id`, so no column a reader counts moves.
    "available",
    // Contracts §122.13: the GL code of the part's category; at the end.
    "gl_code",
  ],
  // Contracts §80.4: one row per live BOM line; the quantity in the part's unit.
  bom: ["asset_code", "asset_name", "part_code", "part_name", "qty", "unit", "note"],
  movements: [
    "at",
    "part_code",
    "part_name",
    "storeroom",
    "delta",
    // Contracts §72.3: the quantity's unit beside it (the number stays plain, §59.3).
    "unit",
    "reason",
    "unit_cost_at",
    "work_order_number",
    "by",
    "note",
    "id",
    // Contracts §100.9: the transfer a `transfer` row is a half of (both halves share it); at the
    // end, after `id`, so no column a reader counts moves.
    "transfer_id",
    // Contracts §104.8: the count session whose close wrote a `count` row; at the end.
    "count_id",
    // Contracts §122.13: the GL code of the movement (every reason); at the end.
    "gl_code",
  ],
};

/**
 * The numeric columns of each dataset's sheet (contracts §70.3): their plain numbers (contracts
 * §59.3) become number cells in the Excel file; money with two decimals ("0.00", §67.2), unit
 * prices with two to four ("0.00##", §67.1). Every other column — codes, dates, custom values —
 * stays text, as the CSV writes it.
 */
export const XLSX_NUMERIC: Partial<
  Record<ExportDataset, Readonly<Record<string, "number" | "money" | "price">>>
> = {
  "work-orders": {
    labor_hours: "number",
    estimate_min: "number",
    labor_cost: "money",
    parts_cost: "money",
    other_cost: "money",
    total_cost: "money",
  },
  downtime: { duration_min: "number" },
  labor: { minutes: "number", rate_at: "money", cost: "money" },
  costs: { amount: "money" },
  procedures: { items: "number" },
  meters: { last_value: "number" },
  "meter-readings": { value: "number" },
  parts: {
    unit_cost: "price",
    min_qty: "number",
    max_qty: "number",
    stock: "number",
    available: "number",
  },
  movements: { delta: "number", unit_cost_at: "price" },
  bom: { qty: "number" },
  "vendor-parts": { unit_price: "price", lead_time_days: "number", min_order_qty: "number" },
  "part-storeroom-limits": { min_qty: "number", max_qty: "number" },
  "part-reservations": { qty: "number", issued: "number", held: "number" },
  "stock-counts": { parts_counted: "number", adjustments: "number", difference_value: "money" },
  "stock-count-lines": { qty: "number" },
  "costs-by-gl": { fiscal_year: "number", amount: "money", quantity: "number" },
};

// ----- the money columns of each dataset (contracts §126.1) -----

/** Where the money of a dataset is: the CSV / xlsx columns, and the keys of a JSON row. */
export interface ExportMoneyColumns {
  /** CSV / xlsx columns that carry money, by their header. */
  readonly columns: readonly string[];
  /** The JSON row's keys that carry money (a stored field of the row, or a key the dataset builds). */
  readonly fields: readonly string[];
}

/**
 * Money columns that are computed for the file and are not a stored field of the dataset's entity: a
 * work order's totals (from its labour, parts and other costs), a labour entry's cost, a stock count's
 * value of the difference, a spend line's amount. Listed by hand; the stored ones come from `MONEY_FIELDS`.
 */
const COMPUTED_MONEY: Readonly<Partial<Record<ExportDataset, readonly string[]>>> = {
  "work-orders": ["labor_cost", "parts_cost", "other_cost", "total_cost"],
  labor: ["cost"],
  "stock-counts": ["difference_value"],
  "costs-by-gl": ["amount"],
};

/** The JSON keys a dataset builds itself that carry money (the other datasets' rows are the stored ones). */
const BUILT_MONEY_KEYS: Readonly<Partial<Record<ExportDataset, readonly string[]>>> = {
  "costs-by-gl": ["amount"],
};

function moneyColumnsOf(dataset: ExportDataset): ExportMoneyColumns {
  // `costs-by-gl` has no entity of its own: it is built from three (`spendLines`).
  const stored = dataset === "costs-by-gl" ? [] : (MONEY_FIELDS[DATASET_ENTITY[dataset]] ?? []);
  return {
    columns: [...stored, ...(COMPUTED_MONEY[dataset] ?? [])],
    fields: [...stored, ...(BUILT_MONEY_KEYS[dataset] ?? [])],
  };
}

/**
 * The money columns of every dataset: the stored fields come from `MONEY_FIELDS` (a column of the file
 * has the field's name), the computed ones from `COMPUTED_MONEY`. A money cell of a row whose site the
 * caller does not see money at is empty (`buildDataset`, `moneyAtOf`). The schema-driven test fails when
 * a dataset gains a column that looks like money and is in neither this table nor `EXPORT_NOT_MONEY`.
 */
export const EXPORT_MONEY: Readonly<Record<ExportDataset, ExportMoneyColumns>> = Object.fromEntries(
  EXPORT_DATASETS.map((dataset) => [dataset, moneyColumnsOf(dataset)]),
) as Record<ExportDataset, ExportMoneyColumns>;

/**
 * Columns (and stored fields) whose names look like money (`*cost*`, `*price*`, `*amount*`, `*rate*`,
 * `*value*`) and are not: a meter's reading is a value of the machine, not of the plant's books.
 */
export const EXPORT_NOT_MONEY: Readonly<Partial<Record<ExportDataset, readonly string[]>>> = {
  meters: ["last_value"],
  "meter-readings": ["value"],
};

/**
 * Whether the caller sees money in a row of a site (`seesCosts`); `null` for an org-wide row, which shows
 * money when the caller sees it at any site of theirs. Anything else (a site that is not a string)
 * hides it.
 */
export type MoneyAt = (siteId: unknown) => boolean;

/** The caller's right to money, row by row; the answer per site is worked out once. */
export function moneyAtOf(actor: Actor): MoneyAt {
  const bySite = new Map<string, boolean>();
  let orgWide: boolean | undefined;
  return (siteId) => {
    if (siteId === null || siteId === undefined) {
      orgWide ??= moneySiteIds(actor).length > 0;
      return orgWide;
    }
    if (typeof siteId !== "string") return false;
    let sees = bySite.get(siteId);
    if (sees === undefined) {
      sees = seesCosts(actor, siteId);
      bySite.set(siteId, sees);
    }
    return sees;
  };
}

/** The Excel columns of a dataset's header: the numeric ones by name (built-in columns only). */
export function xlsxColumnsOf(dataset: ExportDataset, header: readonly string[]): XlsxColumn[] {
  const numeric = XLSX_NUMERIC[dataset] ?? {};
  const builtIn = new Set(CSV_COLUMNS[dataset]);
  return header.map((label) => {
    const kind = builtIn.has(label) ? numeric[label] : undefined;
    if (!kind) return { label };
    return kind === "number" ? { label, numeric: true } : { label, numeric: true, format: kind };
  });
}

export interface ExportFilters {
  /** The sites exported: `?site=`, or every site of the actor. */
  siteIds: readonly string[];
  /**
   * Unix ms, inclusive; work orders and requests by `created_at`, downtime by overlap, meter
   * readings by `read_at`, labour entries by `worked_on`, additional costs by `at`.
   */
  /** Unix ms, inclusive; work orders and requests by `created_at`, downtime by overlap, movements by `at`. */
  from: number | null;
  /** Unix ms, exclusive. */
  to: number | null;
  /**
   * `?deleted=1`: soft-deleted rows too, with a `deleted_at` column. Movements are append-only: a
   * retracted row and its correction are always left out (JSON carries `retracted_by`).
   */
  deleted: boolean;
  /**
   * Whether the caller sees money in a row of a site (contracts §126.1): a money cell of a row where they
   * do not is empty. Required, so that a caller cannot forget it.
   */
  moneyAt: MoneyAt;
}

/** A dataset ready to write: raw rows for JSON, the CSV table for people. */
export interface ExportTable {
  rows: Array<Record<string, unknown>>;
  header: string[];
  records: string[][];
}

/** A live custom field definition as the export reads it (contracts §41). */
interface CustomColumn {
  id: string;
  key: string;
  label: string;
  kind: string;
}

// ----- pure helpers ---------------------------------------------------------------------------

const BOM = String.fromCharCode(0xfeff);
const MINUTE = 60_000;

function str(fields: Readonly<Record<string, unknown>>, key: string): string | null {
  const v = fields[key];
  return typeof v === "string" ? v : null;
}

function num(fields: Readonly<Record<string, unknown>>, key: string): number | null {
  const v = fields[key];
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

const pad = (n: number, width = 2): string => String(n).padStart(width, "0");

/**
 * ISO 8601 with the zone's offset at that instant, to the second: `2026-09-27T10:42:00-07:00`.
 * Empty for no value.
 */
export function isoInZone(ms: number | null, timeZone: string): string {
  if (ms === null || !Number.isFinite(ms)) return "";
  const w = wallOf(ms, pmZone(timeZone));
  const wall = new Date(0);
  wall.setUTCFullYear(w.y, w.mo - 1, w.d);
  wall.setUTCHours(w.h, w.mi, w.s, 0);
  // The wall clock minus the instant (both to the second) is the zone's offset then.
  const offsetMin = Math.round((wall.getTime() - (ms - w.ms)) / MINUTE);
  const sign = offsetMin < 0 ? "-" : "+";
  const abs = Math.abs(offsetMin);
  return (
    `${pad(w.y, 4)}-${pad(w.mo)}-${pad(w.d)}T${pad(w.h)}:${pad(w.mi)}:${pad(w.s)}` +
    `${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`
  );
}

/** `YYYY-MM-DD` of the instant in the zone: the file name's date. */
export function dateInZone(ms: number, timeZone: string): string {
  return isoInZone(ms, timeZone).slice(0, 10);
}

/**
 * One CSV value: quoted when it holds a comma, a quote, a line end or edge spaces (RFC 4180, the
 * importer's writer). A text that a spreadsheet would run as a formula (`=`, `+`, `-`, `@`, a tab
 * or a carriage return first) gets a leading `'`: titles and notes come from the floor, some from
 * the anonymous `/report` page, and must never execute on the manager's PC. A plain negative
 * number (`-3`, a movement's delta) is left alone. JSON stays raw.
 */
export function csvValue(value: string): string {
  // `=`, `+`, `-`, `@` are guarded (and a plain negative number, a stock delta of contracts §35, is
  // a value) by the rule the report tables' CSV shares (review L4 of §122); a leading tab or
  // carriage return is guarded here as well.
  const safe = /^[\t\r]/.test(value) ? `'${value}` : guardFormula(value);
  const quote =
    safe.includes(",") ||
    safe.includes('"') ||
    safe.includes("\n") ||
    safe.includes("\r") ||
    safe !== safe.trim();
  return quote ? `"${safe.replaceAll('"', '""')}"` : safe;
}

/** UTF-8 text with a BOM (Excel reads it as UTF-8), CRLF line ends and a final CRLF. */
export function formatExportCsv(header: readonly string[], records: readonly string[][]): string {
  let out = BOM;
  for (const record of [header, ...records]) {
    out += `${record.map(csvValue).join(",")}\r\n`;
  }
  return out;
}

/** Whether the stop `[started, ended or now]` has a moment in `[from, to)`. */
export function downtimeOverlaps(
  started: number,
  ended: number | null,
  from: number | null,
  to: number | null,
  now: number,
): boolean {
  const end = Math.max(ended ?? now, started);
  if (to !== null && started >= to) return false;
  if (from === null) return true;
  // A stop of no length counts when it sits inside the range.
  return end > from || (end === started && started >= from);
}

// ----- the actor's view -----------------------------------------------------------------------

/** The actor's projection of the authority's state, indexed for the name lookups. */
export class ExportView {
  readonly byEntity = new Map<string, EntityState[]>();
  private readonly byKey = new Map<string, EntityState>();

  constructor(states: readonly EntityState[]) {
    for (const s of states) {
      let list = this.byEntity.get(s.entity);
      if (!list) {
        list = [];
        this.byEntity.set(s.entity, list);
      }
      list.push(s);
      this.byKey.set(`${s.entity}/${s.entity_id}`, s);
    }
  }

  all(entity: string): readonly EntityState[] {
    return this.byEntity.get(entity) ?? [];
  }

  get(entity: string, id: unknown): EntityState | undefined {
    return typeof id === "string" ? this.byKey.get(`${entity}/${id}`) : undefined;
  }

  field(entity: string, id: unknown, key: string): string {
    const s = this.get(entity, id);
    return s ? (str(s.fields, key) ?? "") : "";
  }
}

/** The site's IANA zone (UTC when unknown or unreadable). */
export function zoneOf(view: ExportView, siteId: unknown): string {
  return pmZone(view.get("site", siteId)?.fields.timezone);
}

/** "Plant / Hall A / Line 1": the location and its parents, names joined like the app shows them. */
export function locationPath(view: ExportView, id: unknown): string {
  const names: string[] = [];
  const seen = new Set<string>();
  let cursor = typeof id === "string" ? id : null;
  while (cursor && !seen.has(cursor)) {
    seen.add(cursor);
    const loc = view.get("location", cursor);
    if (!loc) break;
    names.unshift(str(loc.fields, "name") ?? "");
    cursor = str(loc.fields, "parent_id");
  }
  return names.join(" / ");
}

/** The reporter as a person reads it: the person's name, else what an anonymous reporter typed. */
function reporterOf(view: ExportView, fields: Readonly<Record<string, unknown>>): string {
  const person = view.field("person", fields.reporter_id, "name");
  return person !== "" ? person : (str(fields, "reporter_name") ?? "");
}

/** The latest live transition of each work order into `done` and into `closed`. */
function closings(view: ExportView): Map<string, { done: number | null; closed: number | null }> {
  const out = new Map<string, { done: number | null; closed: number | null }>();
  for (const t of view.all("wo_status_transition")) {
    if (t.cls !== "row" || t.retracted_by !== null) continue;
    const woId = str(t.fields, "work_order_id");
    const at = num(t.fields, "at");
    const to = t.fields.to_status;
    if (!woId || at === null || (to !== "done" && to !== "closed")) continue;
    const entry = out.get(woId) ?? { done: null, closed: null };
    if (to === "done") entry.done = Math.max(entry.done ?? at, at);
    else entry.closed = Math.max(entry.closed ?? at, at);
    out.set(woId, entry);
  }
  return out;
}

const collator = new Intl.Collator("en", { numeric: true, sensitivity: "base" });

/**
 * A reading's value as typed: up to three decimals, no trailing zeros; empty for none — a plain
 * number (contracts §59.3: `csvNumber`, never an exponent).
 */
function formatNumber(value: number | null): string {
  return csvNumber(value, 3);
}

/**
 * Who took a reading (contracts §195): `LineKeeper device <name>` for a device's reading (by the
 * system actor, its note naming the device), else the person's name (empty for none).
 */
function readingBy(view: ExportView, f: Readonly<Record<string, unknown>>): string {
  const device = lkReadingDevice(str(f, "by"), str(f, "note"));
  return device ? `LineKeeper device ${device.name}` : view.field("person", f.by, "name");
}

/** The latest live reading per meter, by `read_at` (contracts §38). */
function latestReadings(view: ExportView): Map<string, { value: number; read_at: number }> {
  const out = new Map<string, { value: number; read_at: number }>();
  for (const r of view.all("meter_reading")) {
    if (r.cls !== "row" || r.retracted_by !== null) continue;
    const meterId = str(r.fields, "meter_id");
    const value = num(r.fields, "value");
    const readAt = num(r.fields, "read_at");
    if (!meterId || value === null || readAt === null) continue;
    const current = out.get(meterId);
    if (!current || readAt > current.read_at) out.set(meterId, { value, read_at: readAt });
  }
  return out;
}

// Money columns (contracts §59.3, §61.4, §67): `moneyText` of @lkup/schema — exactly two decimals,
// the web's report CSVs write the same — for work order costs, labour rates and costs and
// additional costs; `unitPriceText` — two to four decimals (`38.50`, `0.035`) — for a part's
// `unit_cost` and a movement's `unit_cost_at`. Both empty for none.

/**
 * A labour entry or an additional cost that counts (contracts §40): not retracted, and not itself
 * a retract — for money a retract is a cancellation, so the correcting copy that carries
 * `retracts` is a tombstone, never a line of its own (unlike a corrected meter reading).
 */
export function countsAsCost(s: EntityState): boolean {
  return s.cls === "row" && s.retracted_by === null && !s.fields.retracts;
}

/**
 * The cost of every work order in the view (contracts §40): its live labour entries, its live
 * consumption and return movements (§36) and its live additional costs, summed once.
 */
function costsOfWorkOrders(view: ExportView): Map<string, WorkOrderTotals> {
  type Lines = {
    labor: Array<{ minutes: number; rate_at: number | null }>;
    parts: Array<{ delta: number; reason: string; unit_cost_at: number | null }>;
    costs: Array<{ amount: number }>;
  };
  const lines = new Map<string, Lines>();
  const of = (woId: string): Lines => {
    let entry = lines.get(woId);
    if (!entry) {
      entry = { labor: [], parts: [], costs: [] };
      lines.set(woId, entry);
    }
    return entry;
  };
  const live = (s: EntityState) => s.cls === "row" && s.retracted_by === null;
  for (const s of view.all("labor_entry")) {
    const woId = str(s.fields, "work_order_id");
    const minutes = num(s.fields, "minutes");
    if (!countsAsCost(s) || !woId || minutes === null) continue;
    of(woId).labor.push({ minutes, rate_at: num(s.fields, "rate_at") });
  }
  for (const s of view.all("inventory_movement")) {
    const woId = str(s.fields, "work_order_id");
    const delta = num(s.fields, "delta");
    if (!live(s) || !woId || delta === null || !isPartsUse(s.fields.reason)) continue;
    of(woId).parts.push({
      delta,
      reason: String(s.fields.reason),
      unit_cost_at: num(s.fields, "unit_cost_at"),
    });
  }
  for (const s of view.all("additional_cost")) {
    const woId = str(s.fields, "work_order_id");
    const amount = num(s.fields, "amount");
    if (!countsAsCost(s) || !woId || amount === null) continue;
    of(woId).costs.push({ amount });
  }
  const out = new Map<string, WorkOrderTotals>();
  for (const [woId, l] of lines) out.set(woId, workOrderTotals(l.labor, l.parts, l.costs));
  return out;
}

/**
 * The procedure a work order's checklist came from (contracts §53, §58.5): the copy's own
 * `procedure_title`, so a renamed or deleted procedure still reads as it was copied; else the
 * procedure's title now; empty without one.
 */
/**
 * Contracts §86.2: the label of a configurable downtime reason when the stop is `other` and names
 * one (a deleted def keeps its label), else the built-in code (`unspecified` when none was sent).
 */
function downtimeReasonLabelOf(view: ExportView, f: Readonly<Record<string, unknown>>): string {
  const code = downtimeReasonOf(f.reason);
  if (code !== "other" || typeof f.reason_def_id !== "string") return code;
  return view.field("downtime_reason_def", f.reason_def_id, "label") || code;
}

/**
 * Contracts §78.5: the label of a configurable hold reason when the work order is held with
 * `other` and names one (a deleted def keeps its label), else the built-in code (or nothing).
 */
function holdReasonLabelOf(view: ExportView, f: Readonly<Record<string, unknown>>): string {
  const code = str(f, "hold_reason") ?? "";
  if (f.status !== "on_hold" || code !== "other" || typeof f.hold_reason_def_id !== "string") {
    return code;
  }
  return view.field("hold_reason_def", f.hold_reason_def_id, "label") || code;
}

export function procedureTitleOf(
  view: ExportView,
  fields: Readonly<Record<string, unknown>>,
): string {
  const copy = fields.checklist_snapshot;
  if (typeof copy === "object" && copy !== null) {
    const title = (copy as { procedure_title?: unknown }).procedure_title;
    if (typeof title === "string" && title !== "") return title;
  }
  return view.field("procedure", fields.procedure_id, "title");
}

/** How many items a checklist answers: its items without the sections (contracts §53). */
function checklistItemCount(checklist: unknown): number {
  if (typeof checklist !== "object" || checklist === null) return 0;
  const items = (checklist as { items?: unknown }).items;
  if (!Array.isArray(items)) return 0;
  return items.filter(
    (i) => typeof i === "object" && i !== null && (i as { kind?: unknown }).kind !== "section",
  ).length;
}

/**
 * The listed assets of every round in the view (contracts §62): work order id → asset ids in the
 * order of the round (`position`, then the row id), live rows only.
 */
/** Contracts §89: the scan confirmations per work order (a retract row and a retracted one: not live). */
function scansOf(view: ExportView): Map<string, ScanFact[]> {
  const out = new Map<string, ScanFact[]>();
  for (const s of view.all("scan_confirmation")) {
    if (s.cls !== "row") continue;
    const live = s.retracted_by === null && s.fields.retracts == null;
    const fact = scanFactOf(s.fields, live);
    if (!fact) continue;
    const list = out.get(fact.work_order_id);
    if (list) list.push(fact);
    else out.set(fact.work_order_id, [fact]);
  }
  return out;
}

/**
 * Contracts §97.3: child work order id → its parent's id, from the live `parent_of` links in the
 * view (a link is in it only for someone who reads both work orders).
 */
function parentsOf(view: ExportView): Map<string, string> {
  const out = new Map<string, string>();
  for (const l of liveLinks(view.all("wo_link"))) {
    if (l.kind === "parent_of") out.set(l.to, l.from);
  }
  return out;
}

function roundAssetsOf(view: ExportView): Map<string, string[]> {
  const rows = view
    .all("work_order_asset")
    .filter((s) => s.cls === "editable" && s.fields.deleted_at == null)
    .sort(
      (a, b) =>
        (num(a.fields, "position") ?? 0) - (num(b.fields, "position") ?? 0) ||
        (a.entity_id < b.entity_id ? -1 : 1),
    );
  const out = new Map<string, string[]>();
  for (const r of rows) {
    const wo = str(r.fields, "work_order_id");
    const asset = str(r.fields, "asset_id");
    if (!wo || !asset) continue;
    const list = out.get(wo);
    if (list) list.push(asset);
    else out.set(wo, [asset]);
  }
  return out;
}

/**
 * Every asset code of a work order (contracts §62.5): the main asset's, then the round's listed
 * ones, joined with `;` (empty without an asset).
 */
function assetCodes(view: ExportView, mainId: unknown, listed: readonly string[] | undefined) {
  const ids = [...(typeof mainId === "string" ? [mainId] : []), ...(listed ?? [])];
  return ids
    .map((id) => view.field("asset", id, "code"))
    .filter((code) => code !== "")
    .join(";");
}

/** The names of a work order's helpers, joined with `; ` (contracts §40). */
function helperNames(view: ExportView, fields: Readonly<Record<string, unknown>>): string {
  const ids = fields.helper_ids;
  if (!Array.isArray(ids)) return "";
  return ids
    .map((id) => view.field("person", id, "name"))
    .filter((name) => name !== "")
    .join("; ");
}

/**
 * The live custom field definitions of `entity`, by position then label (contracts §41): one CSV
 * column each, one key each on the JSON rows. A soft-deleted definition has no column; its values
 * stay in `everything.json`.
 */
export function customColumnsOf(view: ExportView, entity: "asset" | "work_order"): CustomColumn[] {
  return view
    .all("custom_field_def")
    .filter(
      (s) => s.cls === "editable" && s.fields.deleted_at == null && s.fields.entity === entity,
    )
    .map((s) => ({
      id: s.entity_id,
      key: str(s.fields, "key") ?? "",
      label: str(s.fields, "label") ?? "",
      kind: str(s.fields, "kind") ?? "text",
      position: num(s.fields, "position") ?? 0,
    }))
    .sort(
      (a, b) =>
        a.position - b.position || collator.compare(a.label, b.label) || (a.id < b.id ? -1 : 1),
    )
    .map(({ position: _position, ...column }) => column);
}

/** The live custom values of `entity`, `record id → (definition id → value)`. */
export function customValuesOf(
  view: ExportView,
  entity: string,
): Map<string, Map<string, unknown>> {
  const out = new Map<string, Map<string, unknown>>();
  for (const v of view.all("custom_field_value")) {
    if (v.cls !== "editable" || v.fields.deleted_at != null || v.fields.entity !== entity) continue;
    const recordId = str(v.fields, "entity_id");
    const defId = str(v.fields, "def_id");
    if (!recordId || !defId) continue;
    let byDef = out.get(recordId);
    if (!byDef) {
      byDef = new Map();
      out.set(recordId, byDef);
    }
    byDef.set(defId, v.fields.value ?? null);
  }
  return out;
}

/** A custom value as a CSV cell: a date as `YYYY-MM-DD` in the site's zone, a boolean as true/false. */
export function formatCustomValue(kind: string, value: unknown, timeZone: string): string {
  if (value === null || value === undefined) return "";
  if (kind === "date" && typeof value === "number") return dateInZone(value, timeZone);
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number") return formatNumber(value);
  return typeof value === "string" ? value : JSON.stringify(value);
}

function byNumber(key: string) {
  return (a: EntityState, b: EntityState): number =>
    (num(a.fields, key) ?? 0) - (num(b.fields, key) ?? 0) ||
    (a.entity_id < b.entity_id ? -1 : a.entity_id > b.entity_id ? 1 : 0);
}

/** A quantity as a CSV cell: plain digits, empty for none (contracts §59.3); money is `money`. */
function numText(value: number | null): string {
  return csvNumber(value);
}

/** The live movements of the view as the stock module reads them. */
function stockMovements(view: ExportView): StockMovement[] {
  const out: StockMovement[] = [];
  for (const m of view.all("inventory_movement")) {
    if (m.cls !== "row") continue;
    const partId = str(m.fields, "part_id");
    const roomId = str(m.fields, "storeroom_id");
    const delta = num(m.fields, "delta");
    if (!partId || !roomId || delta === null) continue;
    out.push({
      part_id: partId,
      storeroom_id: roomId,
      delta,
      retracts: str(m.fields, "retracts"),
      retracted_by: m.retracted_by,
    });
  }
  return out;
}

/**
 * The reservation lines of the view (contracts §105, §109.5, §114.4): the live reservations
 * projected over the live consumptions and returns naming a work order, a line per work order,
 * part and storeroom with what it reserved, issued and still holds.
 */
function reservationLinesOfView(view: ExportView): ReservationLine[] {
  const rows: ReservationRef[] = [];
  for (const r of view.all("part_reservation")) {
    if (r.cls !== "editable" || r.fields.deleted_at != null) continue;
    const wo = str(r.fields, "work_order_id");
    const part = str(r.fields, "part_id");
    const room = str(r.fields, "storeroom_id");
    const qty = num(r.fields, "qty");
    if (wo && part && room && qty !== null)
      rows.push({ id: r.entity_id, work_order_id: wo, part_id: part, storeroom_id: room, qty });
  }
  if (rows.length === 0) return [];
  const movements: ReservationMovement[] = [];
  for (const m of view.all("inventory_movement")) {
    if (!liveMovement(m)) continue;
    const part = str(m.fields, "part_id");
    const room = str(m.fields, "storeroom_id");
    const delta = num(m.fields, "delta");
    if (!part || !room || delta === null) continue;
    movements.push({
      part_id: part,
      storeroom_id: room,
      delta,
      reason: str(m.fields, "reason") ?? "",
      work_order_id: str(m.fields, "work_order_id"),
    });
  }
  return reservationLines(rows, movements, (id) => {
    const wo = view.get("work_order", id);
    if (wo?.cls !== "editable") return undefined;
    return { status: str(wo.fields, "status") ?? "open", deleted: wo.fields.deleted_at != null };
  });
}

/** What the open work orders of the view hold per part and storeroom (contracts §105, §109.5). */
function heldOfView(view: ExportView) {
  return heldByPart(reservationLinesOfView(view));
}

/** What the count datasets need of the view's count lines and `count` movements (contracts §114.4). */
interface CountFacts {
  /** The ids of the live lines that are their part's count in their session (§104.2). */
  latest: Set<string>;
  /** Per session, how many parts have a live line. */
  parts: Map<string, number>;
  /** Per session, what its close wrote: the live `count` movements and their value at cost. */
  applied: Map<string, { adjustments: number; value: number }>;
}

function countFactsOfView(view: ExportView): CountFacts {
  const best = new Map<string, CountLine>();
  const parts = new Map<string, number>();
  for (const l of view.all("stock_count_line")) {
    if (l.cls !== "row") continue;
    const count_id = str(l.fields, "count_id");
    const part_id = str(l.fields, "part_id");
    const qty = num(l.fields, "qty");
    const at = num(l.fields, "at");
    if (!count_id || !part_id || qty === null || at === null) continue;
    const line: CountLine = {
      id: l.entity_id,
      count_id,
      part_id,
      qty,
      by: str(l.fields, "by") ?? "",
      at,
      retracts: str(l.fields, "retracts"),
      retracted_by: l.retracted_by,
    };
    if (!isLiveLine(line)) continue;
    const key = `${count_id}|${part_id}`;
    const prev = best.get(key);
    if (!prev) parts.set(count_id, (parts.get(count_id) ?? 0) + 1);
    if (!prev || compareLines(prev, line) < 0) best.set(key, line);
  }
  const applied = new Map<string, { adjustments: number; value: number }>();
  for (const m of view.all("inventory_movement")) {
    if (!liveMovement(m) || str(m.fields, "reason") !== "count") continue;
    const count_id = str(m.fields, "count_id");
    const delta = num(m.fields, "delta");
    if (!count_id || delta === null) continue;
    const sum = applied.get(count_id) ?? { adjustments: 0, value: 0 };
    sum.adjustments += 1;
    const cost = num(m.fields, "unit_cost_at");
    if (cost !== null) sum.value = Math.round((sum.value + lineCost(delta, cost)) * 100) / 100;
    applied.set(count_id, sum);
  }
  return { latest: new Set([...best.values()].map((l) => l.id)), parts, applied };
}

/** True for a movement that counts: neither a retract row nor one a retract cancelled. */
function liveMovement(s: EntityState): boolean {
  return s.cls === "row" && s.retracted_by === null && str(s.fields, "retracts") === null;
}

// ----- GL codes (contracts §122) -----

/**
 * The four lookups a GL code is resolved from (`glCodeOf`) over the actor's view (contracts §122.2):
 * `glLookupFrom` of @lkup/schema, the code the web's screens use too.
 */
export function glLookupOf(view: ExportView): GlLookup {
  return glLookupFrom(view);
}

/** A GL code's code as a cell; empty for none or a code the view does not hold. */
export function glCodeText(view: ExportView, glId: string | null): string {
  return glId === null ? "" : view.field("gl_code", glId, "code");
}

/** The GL code (the text) of a cost: `glCodeOf` over the view; empty for none. */
export function glCodeOfSource(
  view: ExportView,
  source: GlSource,
  lookup = glLookupOf(view),
): string {
  return glCodeText(view, glCodeOf(source, lookup));
}

/**
 * The plain rows `spendLines` reads (contracts §122.5) from the view — `spendInputFrom` of
 * @lkup/schema, the adapter the web's Reports → Budget uses too, so the file adds up to the screen.
 */
export function spendInputOf(view: ExportView, lookup: GlLookup = glLookupOf(view)): SpendInput {
  return spendInputFrom(view, lookup);
}

/** The first live organization row's settings (the fiscal year's start month lives there). */
function orgSettingsOf(view: ExportView): unknown {
  for (const o of view.all("org")) {
    if (o.cls === "editable" && o.fields.deleted_at == null) return o.fields.settings;
  }
  return null;
}

/**
 * `costs-by-gl` (contracts §122.13): one row per spend line of the chosen sites with `at` in
 * `[from, to)`, by GL code (none last), date, id. `?deleted=1` changes nothing: a retracted cost is
 * no spend line, and the rows have no `deleted_at` of their own.
 */
function buildCostsByGl(view: ExportView, filters: ExportFilters): ExportTable {
  const sites = new Set(filters.siteIds);
  const lookup = glLookupOf(view);
  const start = fiscalStartMonthOf(orgSettingsOf(view));
  const lines = spendLines(spendInputOf(view, lookup)).filter(
    (l) =>
      sites.has(l.site_id) &&
      (filters.from === null || l.at >= filters.from) &&
      (filters.to === null || l.at < filters.to),
  );
  const codeOf = (l: SpendLine): string => glCodeText(view, l.gl_code_id);
  lines.sort(
    (a, b) =>
      Number(a.gl_code_id === null) - Number(b.gl_code_id === null) ||
      collator.compare(codeOf(a), codeOf(b)) ||
      a.at - b.at ||
      (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  );
  const rows: Array<Record<string, unknown>> = [];
  const records: string[][] = [];
  for (const l of lines) {
    const zone = zoneOf(view, l.site_id);
    const date = dateInZone(l.at, zone);
    const fiscalYear = fiscalYearOf(l.at, zone, start);
    const row = view.get(l.source, l.id);
    const f = row?.fields ?? {};
    const line = view.get("purchase_order_line", l.po_line_id);
    const po = view.get("purchase_order", line?.fields.purchase_order_id);
    // What the row is about: the person, the cost's label, the part's code.
    const item =
      l.kind === "labour"
        ? view.field("person", f.person_id, "name")
        : l.kind === "other"
          ? (str(f, "label") ?? "")
          : view.field("part", l.part_id, "code");
    // Labour in hours, a part in its own unit; another cost has no quantity.
    const quantity =
      l.kind === "labour" ? hoursOf(l.quantity ?? 0) : l.kind === "parts" ? l.quantity : null;
    const unit =
      l.kind === "labour"
        ? "h"
        : l.kind === "parts"
          ? view.field("part", l.part_id, "unit") || "pc"
          : "";
    const code = glCodeText(view, l.gl_code_id);
    const name = l.gl_code_id === null ? "" : view.field("gl_code", l.gl_code_id, "name");
    const currency = view.field("site", l.site_id, "currency");
    // Contracts §126.1: the caller's sites are cut by the route already; a line of a site without the
    // right keeps its row and loses its amount (a build over other sites is no leak either).
    const showsMoney = filters.moneyAt(l.site_id);
    const built: Record<string, unknown> = {
      date,
      fiscal_year: fiscalYear,
      site_id: l.site_id,
      currency,
      gl_code_id: l.gl_code_id,
      gl_code: code === "" ? null : code,
      kind: l.kind,
      amount: l.amount,
      work_order_id: l.work_order_id,
      po_line_id: l.po_line_id,
      part_id: l.part_id,
      quantity,
      source: l.source,
      id: l.id,
    };
    if (!showsMoney) for (const key of EXPORT_MONEY["costs-by-gl"].fields) delete built[key];
    rows.push(built);
    records.push([
      date,
      String(fiscalYear),
      view.field("site", l.site_id, "name"),
      currency,
      code,
      name,
      l.kind,
      showsMoney ? moneyText(l.amount) : "",
      view.field("work_order", l.work_order_id, "number"),
      po ? (str(po.fields, "number") ?? "") : "",
      po ? view.field("vendor", po.fields.vendor_id, "name") : "",
      item,
      numText(quantity),
      unit,
      l.source,
      l.id,
    ]);
  }
  return { rows, header: [...CSV_COLUMNS["costs-by-gl"]], records };
}

/** A record as JSON carries it: the id and the fields as stored (ids, unix ms). */
export function rawRow(s: EntityState): Record<string, unknown> {
  return s.cls === "row"
    ? { id: s.entity_id, ...s.fields, retracted_by: s.retracted_by }
    : { id: s.entity_id, ...s.fields };
}

/**
 * The dataset's rows for the actor's view and the filters, oldest first (assets and locations by
 * site, then code or path), with the CSV table beside the raw rows.
 */
export function buildDataset(
  view: ExportView,
  dataset: ExportDataset,
  filters: ExportFilters,
  now: number,
): ExportTable {
  // Contracts §122.13: built from three entities at once, before an entity is looked up.
  if (dataset === "costs-by-gl") return buildCostsByGl(view, filters);
  const entity = DATASET_ENTITY[dataset];
  const sites = new Set(filters.siteIds);
  // Contracts §122.13: the GL code (the text) closes six files; resolved when read.
  const glLookup = glLookupOf(view);
  const siteName = (id: unknown): string => view.field("site", id, "name");
  const inRange = (at: number | null): boolean =>
    (filters.from === null || (at !== null && at >= filters.from)) &&
    (filters.to === null || (at !== null && at < filters.to));

  // Soft-deleted records and retracted rows are left out unless asked for (`?deleted=1`). Failure
  // codes are org-wide (contracts §55): no site to filter by; a procedure for all sites (§58.5)
  // and an org-wide part (§76.5) go with every site.
  const orgWide = dataset === "failure-codes";
  let selected = view
    .all(entity)
    .filter(
      (s) =>
        orgWide ||
        sites.has(str(s.fields, "site_id") ?? "") ||
        ((dataset === "procedures" ||
          dataset === "parts" ||
          dataset === "vendors" ||
          dataset === "vendor-parts") &&
          s.fields.site_id == null),
    )
    .filter(
      (s) =>
        filters.deleted ||
        (s.cls === "row" ? s.retracted_by === null : s.fields.deleted_at == null),
    );
  // A movement that corrects another (a retract row) counts for nothing either (contracts §35).
  if (dataset === "movements") selected = selected.filter(liveMovement);

  let toRecord: (s: EntityState) => string[];
  switch (dataset) {
    case "components": {
      selected = selected.sort(
        (a, b) =>
          collator.compare(siteName(a.fields.site_id), siteName(b.fields.site_id)) ||
          collator.compare(str(a.fields, "serial") ?? "", str(b.fields, "serial") ?? "") ||
          collator.compare(str(a.fields, "name") ?? "", str(b.fields, "name") ?? "") ||
          (a.entity_id < b.entity_id ? -1 : 1),
      );
      toRecord = (s) => {
        const f = s.fields;
        return [
          str(f, "serial") ?? "",
          str(f, "name") ?? "",
          // The catalog part (contracts §35) once its table is in the projection; empty until then.
          view.field("part", f.part_id, "code"),
          str(f, "manufacturer") ?? "",
          str(f, "model") ?? "",
          str(f, "status") ?? "spare",
          view.field("asset", f.position_id, "code"),
          view.field("asset", f.position_id, "name"),
          isoInZone(num(f, "installed_at"), zoneOf(view, f.site_id)),
          siteName(f.site_id),
          s.entity_id,
        ];
      };
      break;
    }
    case "installations": {
      selected = selected.filter((s) => inRange(num(s.fields, "at"))).sort(byNumber("at"));
      toRecord = (s) => {
        const f = s.fields;
        return [
          isoInZone(num(f, "at"), zoneOf(view, f.site_id)),
          view.field("component_instance", f.instance_id, "serial"),
          str(f, "action") ?? "",
          view.field("asset", f.position_id, "code"),
          view.field("work_order", f.work_order_id, "number"),
          view.field("person", f.by, "name"),
          str(f, "note") ?? "",
          s.entity_id,
        ];
      };
      break;
    }
    case "assets": {
      selected = selected.sort(
        (a, b) =>
          collator.compare(siteName(a.fields.site_id), siteName(b.fields.site_id)) ||
          collator.compare(str(a.fields, "code") ?? "￿", str(b.fields, "code") ?? "￿") ||
          collator.compare(str(a.fields, "name") ?? "", str(b.fields, "name") ?? "") ||
          (a.entity_id < b.entity_id ? -1 : 1),
      );
      toRecord = (s) => {
        const f = s.fields;
        return [
          str(f, "code") ?? "",
          str(f, "name") ?? "",
          str(f, "kind") ?? "machine",
          str(f, "status") ?? "operational",
          str(f, "criticality") ?? "",
          view.field("category", f.category_id, "name"),
          locationPath(view, f.location_id),
          view.field("asset", f.parent_id, "code"),
          str(f, "manufacturer") ?? "",
          str(f, "model") ?? "",
          str(f, "serial") ?? "",
          siteName(f.site_id),
          view.field("vendor", f.vendor_id, "name"),
          typeof f.warranty_until === "number"
            ? dateInZone(f.warranty_until, zoneOf(view, f.site_id))
            : "",
          str(f, "purchase_date") ?? "",
          typeof f.purchase_cost === "number" ? moneyText(f.purchase_cost) : "",
          typeof f.expected_life_months === "number" ? String(f.expected_life_months) : "",
          s.entity_id,
        ];
      };
      break;
    }
    case "vendors": {
      // Contracts §84.1: the org-wide ones first, then by site and name.
      const siteLabel = (s: EntityState) =>
        s.fields.site_id == null ? "" : siteName(s.fields.site_id);
      selected = selected.sort(
        (a, b) =>
          Number(a.fields.site_id != null) - Number(b.fields.site_id != null) ||
          collator.compare(siteLabel(a), siteLabel(b)) ||
          collator.compare(str(a.fields, "name") ?? "", str(b.fields, "name") ?? "") ||
          (a.entity_id < b.entity_id ? -1 : 1),
      );
      toRecord = (s) => {
        const f = s.fields;
        return [
          str(f, "name") ?? "",
          f.site_id == null ? "All sites" : siteName(f.site_id),
          str(f, "contact") ?? "",
          str(f, "phone") ?? "",
          str(f, "email") ?? "",
          str(f, "website") ?? "",
          str(f, "note") ?? "",
          s.entity_id,
        ];
      };
      break;
    }
    case "locations": {
      const path = (s: EntityState) => locationPath(view, s.entity_id);
      selected = selected.sort(
        (a, b) =>
          collator.compare(siteName(a.fields.site_id), siteName(b.fields.site_id)) ||
          collator.compare(path(a), path(b)) ||
          (a.entity_id < b.entity_id ? -1 : 1),
      );
      toRecord = (s) => [
        str(s.fields, "code") ?? "",
        str(s.fields, "name") ?? "",
        path(s),
        siteName(s.fields.site_id),
        s.entity_id,
      ];
      break;
    }
    case "work-orders": {
      const closed = closings(view);
      const costs = costsOfWorkOrders(view);
      const rounds = roundAssetsOf(view);
      const scans = scansOf(view);
      const parents = parentsOf(view);
      selected = selected
        .filter((s) => inRange(num(s.fields, "created_at")))
        .sort(byNumber("created_at"));
      toRecord = (s) => {
        const f = s.fields;
        const zone = zoneOf(view, f.site_id);
        const status = str(f, "status") ?? "open";
        const finished = status === "done" || status === "closed";
        // The transitions tell when; `closed_at` (written by Done) when they are not in state.
        const times = closed.get(s.entity_id);
        const doneAt = finished ? (times?.done ?? num(f, "closed_at")) : null;
        const closedAt = status === "closed" ? (times?.closed ?? num(f, "closed_at")) : null;
        // Contracts §40: a column is empty while the work order has nothing of that kind.
        const t = costs.get(s.entity_id);
        const anyCost = t !== undefined && t.labor_entries + t.parts_lines + t.other_entries > 0;
        return [
          str(f, "number") ?? "",
          str(f, "title") ?? "",
          str(f, "type") ?? "corrective",
          status,
          str(f, "priority") ?? "medium",
          view.field("category", f.category_id, "name"),
          view.field("asset", f.asset_id, "code"),
          view.field("asset", f.asset_id, "name"),
          assetCodes(view, f.asset_id, rounds.get(s.entity_id)),
          view.field("person", f.assignee_id, "name"),
          isoInZone(num(f, "created_at"), zone),
          isoInZone(num(f, "due_at"), zone),
          isoInZone(doneAt, zone),
          isoInZone(closedAt, zone),
          str(f, "hold_reason") ?? "",
          str(f, "cause") ?? "",
          str(f, "action") ?? "",
          view.field("failure_code", f.problem_code_id, "code"),
          view.field("failure_code", f.cause_code_id, "code"),
          view.field("failure_code", f.action_code_id, "code"),
          view.field("request", f.source_request_id, "number"),
          view.field("pm_schedule", f.source_pm_id, "title"),
          procedureTitleOf(view, f),
          view.field("work_order", f.source_work_order_id, "number"),
          helperNames(view, f),
          t && t.labor_entries > 0 ? hoursOf(t.labor_minutes).toFixed(2) : "",
          num(f, "estimate_min")?.toString() ?? "",
          t && t.labor_entries > 0 ? moneyText(t.labor_cost) : "",
          t && t.parts_lines > 0 ? moneyText(t.parts_cost) : "",
          t && t.other_entries > 0 ? moneyText(t.other_cost) : "",
          anyCost ? moneyText(t.total) : "",
          view.field("team", f.team_id, "name"),
          view.field("work_order_template", f.template_id, "name"),
          holdReasonLabelOf(view, f),
          str(f, "external_ref") ?? "",
          isoInZone(num(f, "reported_at"), zone),
          scanCsv(scanVerdict(f, scans.get(s.entity_id) ?? [])),
          view.field("work_order", parents.get(s.entity_id), "number"),
          s.entity_id,
          glCodeText(view, glOfWorkOrder(s.entity_id, glLookup)),
          f.quick_fix === true || f.quick_fix === 1 ? "yes" : "",
        ];
      };
      break;
    }
    case "failure-codes": {
      const order = ["problem", "cause", "action"];
      const rank = (s: EntityState) => {
        const i = order.indexOf(str(s.fields, "kind") ?? "");
        return i < 0 ? order.length : i;
      };
      selected = selected.sort(
        (a, b) =>
          rank(a) - rank(b) ||
          collator.compare(str(a.fields, "code") ?? "", str(b.fields, "code") ?? "") ||
          (a.entity_id < b.entity_id ? -1 : 1),
      );
      toRecord = (s) => {
        const f = s.fields;
        return [
          str(f, "kind") ?? "",
          str(f, "code") ?? "",
          str(f, "name") ?? "",
          str(f, "description") ?? "",
          f.active === false ? "false" : "true",
          s.entity_id,
        ];
      };
      break;
    }
    case "procedures": {
      // Contracts §58.5: the ones for all sites first, then by site and title.
      const siteLabel = (s: EntityState) =>
        s.fields.site_id == null ? "" : siteName(s.fields.site_id);
      selected = selected.sort(
        (a, b) =>
          Number(a.fields.site_id != null) - Number(b.fields.site_id != null) ||
          collator.compare(siteLabel(a), siteLabel(b)) ||
          collator.compare(str(a.fields, "title") ?? "", str(b.fields, "title") ?? "") ||
          (a.entity_id < b.entity_id ? -1 : 1),
      );
      toRecord = (s) => {
        const f = s.fields;
        const site = f.site_id ?? filters.siteIds[0];
        return [
          str(f, "title") ?? "",
          f.site_id == null ? "All sites" : siteName(f.site_id),
          String(checklistItemCount(f.checklist)),
          f.active === false ? "false" : "true",
          isoInZone(num(f, "updated_at"), zoneOf(view, site)),
          s.entity_id,
        ];
      };
      break;
    }
    case "labor": {
      // Contracts §40: by the day worked, then by when it was written; a retract is a
      // cancellation, its row is never listed (`?deleted=1` brings the struck original back).
      selected = selected
        .filter((s) => !s.fields.retracts && inRange(num(s.fields, "worked_on")))
        .sort(
          (a, b) =>
            (num(a.fields, "worked_on") ?? 0) - (num(b.fields, "worked_on") ?? 0) ||
            (num(a.fields, "at") ?? 0) - (num(b.fields, "at") ?? 0) ||
            (a.entity_id < b.entity_id ? -1 : 1),
        );
      toRecord = (s) => {
        const f = s.fields;
        const minutes = num(f, "minutes");
        const rate = num(f, "rate_at");
        return [
          isoInZone(num(f, "worked_on"), zoneOf(view, f.site_id)),
          view.field("work_order", f.work_order_id, "number"),
          view.field("person", f.person_id, "name"),
          minutes === null ? "" : String(minutes),
          moneyText(rate),
          minutes === null ? "" : moneyText(laborCost(minutes, rate)),
          str(f, "note") ?? "",
          s.entity_id,
          glCodeOfSource(
            view,
            { kind: "labour", work_order_id: str(f, "work_order_id") ?? "" },
            glLookup,
          ),
        ];
      };
      break;
    }
    case "costs": {
      selected = selected
        .filter((s) => !s.fields.retracts && inRange(num(s.fields, "at")))
        .sort(byNumber("at"));
      toRecord = (s) => {
        const f = s.fields;
        return [
          isoInZone(num(f, "at"), zoneOf(view, f.site_id)),
          view.field("work_order", f.work_order_id, "number"),
          str(f, "label") ?? "",
          moneyText(num(f, "amount")),
          str(f, "note") ?? "",
          s.entity_id,
          glCodeOfSource(
            view,
            {
              kind: "other",
              work_order_id: str(f, "work_order_id") ?? "",
              gl_code_id: str(f, "gl_code_id") || null,
            },
            glLookup,
          ),
        ];
      };
      break;
    }
    case "requests": {
      selected = selected
        .filter((s) => inRange(num(s.fields, "created_at")))
        .sort(byNumber("created_at"));
      toRecord = (s) => {
        const f = s.fields;
        const zone = zoneOf(view, f.site_id);
        return [
          str(f, "number") ?? "",
          str(f, "title") ?? "",
          str(f, "status") ?? "new",
          str(f, "priority") ?? "medium",
          view.field("asset", f.asset_id, "code"),
          reporterOf(view, f),
          isoInZone(num(f, "created_at"), zone),
          isoInZone(num(f, "triaged_at"), zone),
          view.field("work_order", f.work_order_id, "number"),
          str(f, "reject_reason") ?? "",
          s.entity_id,
          str(f, "kind") === "remark" ? "remark" : "request",
        ];
      };
      break;
    }
    case "parts": {
      const stock = stockByPart(stockMovements(view));
      // Contracts §76.5: an org-wide part's stock is the exported sites' storerooms summed; its
      // `site` is empty (the importer reads an empty site back as the whole organization).
      const exportedRooms = new Set(
        view
          .all("storeroom")
          .filter((r) => sites.has(str(r.fields, "site_id") ?? ""))
          .map((r) => r.entity_id),
      );
      const stockNow = (s: EntityState): number => {
        if (s.fields.site_id != null) return stockOf(stock, s.entity_id);
        let sum = 0;
        for (const [room, qty] of stock.get(s.entity_id) ?? []) {
          if (exportedRooms.has(room)) sum += qty;
        }
        return Math.round(sum * 1e6) / 1e6;
      };
      // Contracts §109.5: what the open work orders hold, in the same scope as the stock.
      const held = heldOfView(view);
      const availableText = (s: EntityState): string => {
        const h = heldInRooms(held, s.entity_id, s.fields.site_id != null ? null : exportedRooms);
        return csvNumber(Math.round((stockNow(s) - h) * 1e6) / 1e6);
      };
      const compatible = new Map<string, string[]>();
      for (const c of view.all("part_compatibility")) {
        if (c.cls !== "editable" || c.fields.deleted_at != null) continue;
        const partId = str(c.fields, "part_id");
        const code = view.field("asset", c.fields.asset_id, "code");
        if (!partId || code === "") continue;
        const list = compatible.get(partId) ?? [];
        list.push(code);
        compatible.set(partId, list);
      }
      selected = selected.sort(
        (a, b) =>
          collator.compare(siteName(a.fields.site_id), siteName(b.fields.site_id)) ||
          collator.compare(str(a.fields, "code") ?? "￿", str(b.fields, "code") ?? "￿") ||
          collator.compare(str(a.fields, "name") ?? "", str(b.fields, "name") ?? "") ||
          (a.entity_id < b.entity_id ? -1 : 1),
      );
      toRecord = (s) => {
        const f = s.fields;
        return [
          str(f, "code") ?? "",
          str(f, "name") ?? "",
          str(f, "manufacturer") ?? "",
          str(f, "manufacturer_part_no") ?? "",
          str(f, "unit") ?? "pc",
          unitPriceText(num(f, "unit_cost")),
          numText(num(f, "min_qty")),
          numText(num(f, "max_qty")),
          str(f, "bin") ?? "",
          csvNumber(stockNow(s)),
          view.field("category", f.category_id, "name"),
          (compatible.get(s.entity_id) ?? []).sort(collator.compare).join(";"),
          f.site_id == null ? "" : siteName(f.site_id),
          s.entity_id,
          availableText(s),
          glCodeText(view, glOfPart(s.entity_id, glLookup)),
        ];
      };
      break;
    }
    case "part-storeroom-limits": {
      // Contracts §109.6: by site, storeroom code, part code.
      const roomCode = (s: EntityState) => view.field("storeroom", s.fields.storeroom_id, "code");
      const partCode = (s: EntityState) => view.field("part", s.fields.part_id, "code");
      selected = selected.sort(
        (a, b) =>
          collator.compare(siteName(a.fields.site_id), siteName(b.fields.site_id)) ||
          collator.compare(roomCode(a), roomCode(b)) ||
          collator.compare(partCode(a) || "\uffff", partCode(b) || "\uffff") ||
          (a.entity_id < b.entity_id ? -1 : 1),
      );
      toRecord = (s) => {
        const f = s.fields;
        return [
          partCode(s),
          view.field("part", f.part_id, "name"),
          siteName(f.site_id),
          roomCode(s),
          numText(num(f, "min_qty")),
          numText(num(f, "max_qty")),
          s.entity_id,
        ];
      };
      break;
    }
    case "part-reservations": {
      // Contracts §114.4: by site, work order number and part code, the rows made in the range.
      const lines = new Map<string, ReservationLine>();
      for (const l of reservationLinesOfView(view)) {
        lines.set(`${l.work_order_id}|${l.part_id}|${l.storeroom_id}`, l);
      }
      const woNumber = (s: EntityState) =>
        view.field("work_order", s.fields.work_order_id, "number");
      const partCode = (s: EntityState) => view.field("part", s.fields.part_id, "code");
      selected = selected
        .filter((s) => inRange(num(s.fields, "created_at")))
        .sort(
          (a, b) =>
            collator.compare(siteName(a.fields.site_id), siteName(b.fields.site_id)) ||
            collator.compare(woNumber(a) || "\uffff", woNumber(b) || "\uffff") ||
            collator.compare(partCode(a) || "\uffff", partCode(b) || "\uffff") ||
            (a.entity_id < b.entity_id ? -1 : 1),
        );
      toRecord = (s) => {
        const f = s.fields;
        const wo = view.get("work_order", f.work_order_id);
        const status =
          wo?.cls !== "editable"
            ? ""
            : wo.fields.deleted_at != null
              ? "removed"
              : (str(wo.fields, "status") ?? "open");
        // A released row holds nothing; the others show their line's figures (a line is normally
        // one row — two phones reserving at once make two, which share issued and held).
        const line =
          f.deleted_at != null
            ? undefined
            : lines.get(`${f.work_order_id}|${f.part_id}|${f.storeroom_id}`);
        return [
          woNumber(s),
          view.field("work_order", f.work_order_id, "title"),
          partCode(s),
          view.field("part", f.part_id, "name"),
          siteName(f.site_id),
          view.field("storeroom", f.storeroom_id, "code"),
          numText(num(f, "qty")),
          line ? numText(line.issued) : "",
          line ? numText(line.held) : "",
          status,
          str(f, "note") ?? "",
          isoInZone(num(f, "created_at"), zoneOf(view, f.site_id)),
          s.entity_id,
        ];
      };
      break;
    }
    case "stock-counts": {
      // Contracts §114.4: the sessions started in the range, oldest first.
      const facts = countFactsOfView(view);
      selected = selected
        .filter((s) => inRange(num(s.fields, "created_at")))
        .sort(byNumber("created_at"));
      toRecord = (s) => {
        const f = s.fields;
        const zone = zoneOf(view, f.site_id);
        const closed = str(f, "status") === "closed";
        const applied = facts.applied.get(s.entity_id);
        return [
          isoInZone(num(f, "created_at"), zone),
          siteName(f.site_id),
          view.field("storeroom", f.storeroom_id, "code"),
          str(f, "status") ?? "open",
          view.field("category", f.category_id, "name"),
          str(f, "bin_prefix") ?? "",
          f.blind === true ? "yes" : "",
          String(facts.parts.get(s.entity_id) ?? 0),
          closed ? String(applied?.adjustments ?? 0) : "",
          closed ? moneyText(applied?.value ?? 0) : "",
          view.field("person", f.started_by, "name"),
          isoInZone(num(f, "closed_at"), zone),
          view.field("person", f.closed_by, "name"),
          str(f, "note") ?? "",
          s.entity_id,
        ];
      };
      break;
    }
    case "stock-count-lines": {
      // Contracts §114.4: the lines counted in the range, oldest first. A correction row is no
      // line; the line it cancelled is listed only with ?deleted=1.
      const facts = countFactsOfView(view);
      selected = selected
        .filter((s) => str(s.fields, "retracts") === null)
        .filter((s) => inRange(num(s.fields, "at")))
        .sort(byNumber("at"));
      toRecord = (s) => {
        const f = s.fields;
        const session = view.get("stock_count", f.count_id);
        return [
          isoInZone(num(f, "at"), zoneOf(view, f.site_id)),
          siteName(f.site_id),
          view.field("storeroom", session?.fields.storeroom_id, "code"),
          view.field("part", f.part_id, "code"),
          view.field("part", f.part_id, "name"),
          numText(num(f, "qty")),
          view.field("person", f.by, "name"),
          facts.latest.has(s.entity_id) ? "yes" : "",
          str(f, "note") ?? "",
          str(f, "count_id") ?? "",
          s.entity_id,
        ];
      };
      break;
    }
    case "vendor-parts": {
      // Contracts §101.5: the org-wide offers first, then by site, part code and vendor.
      const siteLabel = (s: EntityState) =>
        s.fields.site_id == null ? "" : siteName(s.fields.site_id);
      const partCode = (s: EntityState) => view.field("part", s.fields.part_id, "code");
      const vendorName = (s: EntityState) => view.field("vendor", s.fields.vendor_id, "name");
      selected = selected.sort(
        (a, b) =>
          Number(a.fields.site_id != null) - Number(b.fields.site_id != null) ||
          collator.compare(siteLabel(a), siteLabel(b)) ||
          collator.compare(partCode(a) || "\uffff", partCode(b) || "\uffff") ||
          collator.compare(vendorName(a), vendorName(b)) ||
          (a.entity_id < b.entity_id ? -1 : 1),
      );
      toRecord = (s) => {
        const f = s.fields;
        const lead = num(f, "lead_time_days");
        return [
          view.field("part", f.part_id, "code"),
          view.field("part", f.part_id, "name"),
          view.field("vendor", f.vendor_id, "name"),
          f.site_id == null ? "All sites" : siteName(f.site_id),
          str(f, "vendor_part_no") ?? "",
          unitPriceText(num(f, "unit_price")),
          lead === null ? "" : String(lead),
          numText(num(f, "min_order_qty")),
          f.preferred === true ? "yes" : "",
          str(f, "note") ?? "",
          s.entity_id,
        ];
      };
      break;
    }
    case "bom": {
      // Contracts §80.4: the lines with a quantity (a row without one only fits), by machine
      // then part code.
      const assetCode = (s: EntityState) => view.field("asset", s.fields.asset_id, "code");
      const partCode = (s: EntityState) => view.field("part", s.fields.part_id, "code");
      selected = selected
        .filter((s) => num(s.fields, "qty") !== null)
        .sort(
          (a, b) =>
            collator.compare(assetCode(a) || "￿", assetCode(b) || "￿") ||
            collator.compare(
              view.field("asset", a.fields.asset_id, "name"),
              view.field("asset", b.fields.asset_id, "name"),
            ) ||
            collator.compare(partCode(a) || "￿", partCode(b) || "￿") ||
            (a.entity_id < b.entity_id ? -1 : 1),
        );
      toRecord = (s) => {
        const f = s.fields;
        return [
          view.field("asset", f.asset_id, "code"),
          view.field("asset", f.asset_id, "name"),
          view.field("part", f.part_id, "code"),
          view.field("part", f.part_id, "name"),
          numText(num(f, "qty")),
          view.field("part", f.part_id, "unit") || "pc",
          str(f, "note") ?? "",
        ];
      };
      break;
    }
    case "movements": {
      selected = selected.filter((s) => inRange(num(s.fields, "at"))).sort(byNumber("at"));
      toRecord = (s) => {
        const f = s.fields;
        const zone = zoneOf(view, f.site_id);
        return [
          isoInZone(num(f, "at"), zone),
          view.field("part", f.part_id, "code"),
          view.field("part", f.part_id, "name"),
          view.field("storeroom", f.storeroom_id, "name"),
          numText(num(f, "delta")),
          view.field("part", f.part_id, "unit") || "pc",
          str(f, "reason") ?? "",
          unitPriceText(num(f, "unit_cost_at")),
          view.field("work_order", f.work_order_id, "number"),
          view.field("person", f.by, "name"),
          str(f, "note") ?? "",
          s.entity_id,
          str(f, "transfer_id") ?? "",
          str(f, "count_id") ?? "",
          glCodeOfSource(
            view,
            {
              kind: "movement",
              reason: str(f, "reason") ?? "",
              part_id: str(f, "part_id") ?? "",
              work_order_id: str(f, "work_order_id") || null,
              po_line_id: str(f, "po_line_id") || null,
            },
            glLookup,
          ),
        ];
      };
      break;
    }
    case "downtime": {
      selected = selected
        .filter((s) => {
          const started = num(s.fields, "started_at");
          return (
            started !== null &&
            downtimeOverlaps(started, num(s.fields, "ended_at"), filters.from, filters.to, now)
          );
        })
        .sort(byNumber("started_at"));
      toRecord = (s) => {
        const f = s.fields;
        const zone = zoneOf(view, f.site_id);
        const started = num(f, "started_at") ?? 0;
        const ended = num(f, "ended_at");
        // Contracts §29 `durationMs`: an ongoing stop counts up to now; whole minutes.
        const minutes = Math.floor(Math.max(0, (ended ?? now) - started) / MINUTE);
        return [
          view.field("asset", f.asset_id, "code"),
          view.field("asset", f.asset_id, "name"),
          isoInZone(started, zone),
          isoInZone(ended, zone),
          String(minutes),
          downtimeReasonOf(f.reason),
          str(f, "note") ?? "",
          view.field("request", f.request_id, "number"),
          view.field("work_order", f.work_order_id, "number"),
          downtimeReasonLabelOf(view, f),
          s.entity_id,
        ];
      };
      break;
    }
    case "meters": {
      // The latest live reading of each meter (by `read_at`), for last_value / last_read_at.
      const latest = latestReadings(view);
      const assetCode = (s: EntityState) => view.field("asset", s.fields.asset_id, "code");
      selected = selected.sort(
        (a, b) =>
          collator.compare(siteName(a.fields.site_id), siteName(b.fields.site_id)) ||
          collator.compare(assetCode(a), assetCode(b)) ||
          collator.compare(str(a.fields, "name") ?? "", str(b.fields, "name") ?? "") ||
          (a.entity_id < b.entity_id ? -1 : 1),
      );
      toRecord = (s) => {
        const f = s.fields;
        const last = latest.get(s.entity_id);
        return [
          assetCode(s),
          str(f, "name") ?? "",
          str(f, "unit") ?? "",
          str(f, "kind") ?? "counter",
          last ? formatNumber(last.value) : "",
          last ? isoInZone(last.read_at, zoneOf(view, f.site_id)) : "",
          s.entity_id,
        ];
      };
      break;
    }
    case "meter-readings": {
      selected = selected
        .filter((s) => inRange(num(s.fields, "read_at")))
        .sort(byNumber("read_at"));
      toRecord = (s) => {
        const f = s.fields;
        const zone = zoneOf(view, f.site_id);
        const meter = view.get("meter", f.meter_id);
        return [
          isoInZone(num(f, "read_at"), zone),
          view.field("asset", meter?.fields.asset_id, "code"),
          meter ? (str(meter.fields, "name") ?? "") : "",
          formatNumber(num(f, "value")),
          meter ? (str(meter.fields, "unit") ?? "") : "",
          f.reset === true ? "true" : "false",
          view.field("work_order", f.work_order_id, "number"),
          readingBy(view, f),
          str(f, "note") ?? "",
          s.entity_id,
        ];
      };
      break;
    }
  }

  // Contracts §41: assets and work orders carry their custom fields, one column per live
  // definition after the built-in ones and before `id` (the label as the header), `custom: { key:
  // value }` in JSON.
  const custom =
    dataset === "assets" || dataset === "work-orders"
      ? {
          columns: customColumnsOf(view, entity as "asset" | "work_order"),
          values: customValuesOf(view, entity),
        }
      : null;
  const fixed = [...CSV_COLUMNS[dataset]];
  // The custom fields go before `id`; a later column (`gl_code`, contracts §122.13) follows it.
  const idAt = fixed.indexOf("id");
  const header = [...fixed];
  if (custom) header.splice(idAt, 0, ...custom.columns.map((c) => c.label));
  if (filters.deleted) header.push("deleted_at");
  // Contracts §126.1: where the money columns stand in the final header, past the custom fields; a
  // money cell of a row whose site the caller does not see money at is emptied, and its JSON row loses
  // the money keys. The rest of the row stays.
  const money = EXPORT_MONEY[dataset];
  const moneyAt = money.columns.map((name) => header.indexOf(name));
  const hides = (s: EntityState): boolean =>
    moneyAt.length > 0 && !filters.moneyAt(s.fields.site_id);
  const records = selected.map((s) => {
    const record = toRecord(s);
    if (custom) {
      const zone = zoneOf(view, s.fields.site_id);
      const byDef = custom.values.get(s.entity_id);
      record.splice(
        idAt,
        0,
        ...custom.columns.map((c) => formatCustomValue(c.kind, byDef?.get(c.id), zone)),
      );
    }
    if (filters.deleted) {
      record.push(isoInZone(num(s.fields, "deleted_at"), zoneOf(view, s.fields.site_id)));
    }
    if (hides(s)) for (const at of moneyAt) record[at] = "";
    return record;
  });
  const rows = selected.map((s) => {
    const raw = rawRow(s);
    const row = hides(s) ? withoutMoney(entity, raw) : raw;
    if (!custom) return row;
    const byDef = custom.values.get(s.entity_id);
    const values: Record<string, unknown> = {};
    for (const c of custom.columns) values[c.key] = byDef?.get(c.id) ?? null;
    return { ...row, custom: values };
  });
  return { rows, header, records };
}

/** Fields that name a blob: `blob_sha` (attachments, document revisions), `photo_blob_sha`. */
function isBlobField(key: string): boolean {
  return key === "blob_sha" || key.endsWith("_blob_sha");
}

/**
 * `everything.json`'s body without the blob sizes: every synced entity (tables added later are
 * included by the registry, empty ones as `[]`), soft-deleted and retracted rows too, and the
 * hashes of the blobs they reference.
 */
export function buildEverything(view: ExportView): {
  entities: Record<string, Array<Record<string, unknown>>>;
  blobShas: string[];
  rows: number;
} {
  const entities: Record<string, Array<Record<string, unknown>>> = {};
  const shas = new Set<string>();
  let rows = 0;
  for (const entity of SYNCED_ENTITIES) {
    const list = [...view.all(entity)].sort((a, b) =>
      a.entity_id < b.entity_id ? -1 : a.entity_id > b.entity_id ? 1 : 0,
    );
    entities[entity] = list.map(rawRow);
    rows += list.length;
    for (const s of list) {
      for (const [key, value] of Object.entries(s.fields)) {
        if (isBlobField(key) && typeof value === "string" && value !== "") shas.add(value);
      }
    }
  }
  return { entities, blobShas: [...shas].sort(), rows };
}

// ----- routes ---------------------------------------------------------------------------------

export interface ExportRouteOptions {
  /** Oldest client accepted (contracts §7); default `MIN_CLIENT_VERSION`. */
  minClientVersion?: string;
  clientIp?: ClientIp;
}

function atLeast(role: Role | null, minimum: Role): boolean {
  return role !== null && ROLES.indexOf(role) >= ROLES.indexOf(minimum);
}

/**
 * The files whose every row is a cost (contracts §40, §122.13, review M1 of §122): they carry only the
 * sites where the caller sees money. The other files with a money column (`work-orders`, `assets`,
 * `parts`, `movements`, `vendor-parts`, `stock-counts`) are about something else and keep all the caller's
 * sites; their money cells are emptied per row instead (contracts §126.1, `EXPORT_MONEY`).
 */
export const MONEY_DATASETS: ReadonlySet<ExportDataset> = new Set<ExportDataset>([
  "costs-by-gl",
  "labor",
  "costs",
]);

/**
 * The sites an export request carries (contracts §68.2, §118.5, §122.7), from the caller's memberships
 * and the optional `?site=`. A site outside the caller's is refused (`site`). A money file keeps only
 * the sites where `seesCosts` holds — «All sites» is those sites — and refuses a chosen site where it
 * does not (`costs`): the role gate on the highest role alone let a manager at one site, an operator at
 * another, read the second one's labour and costs.
 */
export function exportSites(
  actor: Actor,
  dataset: ExportDataset,
  site: string | undefined,
): { ok: true; siteIds: string[] } | { ok: false; detail: "site" | "costs" } {
  const chosen = site !== undefined && site !== "";
  if (chosen && !actor.site_ids.includes(site)) return { ok: false, detail: "site" };
  if (!MONEY_DATASETS.has(dataset))
    return { ok: true, siteIds: chosen ? [site] : [...actor.site_ids] };
  if (chosen)
    return seesCosts(actor, site) ? { ok: true, siteIds: [site] } : { ok: false, detail: "costs" };
  return { ok: true, siteIds: moneySiteIds(actor) };
}

function isDataset(value: string): value is ExportDataset {
  return (EXPORT_DATASETS as readonly string[]).includes(value);
}

function isFormat(value: string): value is ExportFormat {
  return (EXPORT_FORMATS as readonly string[]).includes(value);
}

/** `?from=` / `?to=`: a unix-ms integer, absent = open; undefined when malformed. */
function parseTime(raw: string | undefined): number | null | undefined {
  if (raw === undefined || raw === "") return null;
  return /^\d{1,15}$/.test(raw) ? Number(raw) : undefined;
}

/** `?deleted=`: `1` / `true` include the soft-deleted rows; undefined when malformed. */
function parseDeleted(raw: string | undefined): boolean | undefined {
  if (raw === undefined || raw === "" || raw === "0" || raw === "false") return false;
  if (raw === "1" || raw === "true") return true;
  return undefined;
}

export function registerExportRoutes(
  app: Hono,
  runtime: SyncRuntime,
  opts: ExportRouteOptions = {},
): void {
  const r = new Hono<SyncEnv>();
  r.use("/api/export/*", async (c, next) => {
    if (runtime.restoring) return c.json({ error: "restoring" }, 503);
    await next();
  });
  r.use("/api/export/*", clientVersionGate<SyncEnv>(opts.minClientVersion ?? MIN_CLIENT_VERSION));
  r.use("/api/export/*", requireSession(runtime));
  const ipOf = (c: Context): string | null => opts.clientIp?.(c) ?? null;

  /**
   * The session's actor with the live role, sites and role per site. Contracts §68.2: the export
   * stays "a manager at some site" and carries what the person reads (the projection is per
   * site already), not narrowed further to the sites they manage.
   */
  const actorOf = (c: Context<SyncEnv>): Actor | null => sessionActor(c.get("session"));

  const viewFor = (c: Context<SyncEnv>): ExportView => {
    const s = c.get("session");
    const actor = runtime.authority.getActor(s.person_id);
    return new ExportView(actor ? runtime.authority.projectionFor(actor) : []);
  };

  const audit = (c: Context<SyncEnv>, dataset: string, format: ExportFormat, rows: number) => {
    const s = c.get("session");
    runtime.audit({
      who: s.person_id,
      what: "export",
      node: s.node_id,
      ip: ipOf(c),
      detail: { dataset, format, rows },
    });
  };

  const send = (
    c: Context<SyncEnv>,
    body: string,
    format: "csv" | "json",
    name: string,
    detail: { dataset: string; rows: number },
  ): Response => {
    audit(c, detail.dataset, format, detail.rows);
    c.header(
      "Content-Type",
      format === "csv" ? "text/csv; charset=utf-8" : "application/json; charset=utf-8",
    );
    c.header("Content-Disposition", `attachment; filename="${name}"`);
    c.header("Cache-Control", "no-store");
    return c.body(body);
  };

  // Administrators: every synced entity they read, raw, and the blob list (plan 7).
  r.get("/api/export/everything.json", (c) => {
    const actor = actorOf(c);
    if (actor?.role !== "admin") return c.json({ error: "forbidden" }, 403);
    const view = viewFor(c);
    const now = runtime.now();
    const { entities, blobShas, rows } = buildEverything(view);
    const blobs = blobShas.flatMap((sha) => {
      const row = getBlobRow(runtime.db, sha);
      return row ? [{ sha256: row.sha256, size: row.size, mime: row.mime }] : [];
    });
    const body = JSON.stringify({
      exported_at: now,
      dataset: "everything",
      site_ids: [...actor.site_ids],
      entities,
      blobs,
    });
    const zone = zoneOf(view, actor.site_ids[0]);
    return send(c, body, "json", `lkup-everything-${dateInZone(now, zone)}.json`, {
      dataset: "everything",
      rows,
    });
  });

  r.get("/api/export/:file", (c) => {
    const file = c.req.param("file");
    const dot = file.lastIndexOf(".");
    const dataset = dot > 0 ? file.slice(0, dot) : "";
    const format = dot > 0 ? file.slice(dot + 1) : "";
    if (!isDataset(dataset) || !isFormat(format)) return c.json({ error: "not_found" }, 404);
    const actor = actorOf(c);
    if (!actor || !atLeast(actor.role, "manager")) return c.json({ error: "forbidden" }, 403);

    const sites = exportSites(actor, dataset, c.req.query("site"));
    if (!sites.ok) return c.json({ error: "forbidden", detail: sites.detail }, 403);
    const from = parseTime(c.req.query("from"));
    const to = parseTime(c.req.query("to"));
    const deleted = parseDeleted(c.req.query("deleted"));
    if (from === undefined || to === undefined || deleted === undefined) {
      return c.json({ error: "invalid" }, 400);
    }
    if (from !== null && to !== null && from > to) {
      return c.json({ error: "invalid", detail: "from after to" }, 400);
    }

    const { siteIds } = sites;
    const view = viewFor(c);
    const now = runtime.now();
    const table = buildDataset(
      view,
      dataset,
      { siteIds, from, to, deleted, moneyAt: moneyAtOf(actor) },
      now,
    );
    if (format === "xlsx") {
      // Contracts §70.3: the CSV's header and records, the numbers as number cells.
      const bytes = xlsxBytes(
        { name: dataset, columns: xlsxColumnsOf(dataset, table.header), rows: table.records },
        now,
      );
      const zone = zoneOf(view, siteIds[0]);
      audit(c, dataset, format, table.rows.length);
      return new Response(bytes as Uint8Array<ArrayBuffer>, {
        status: 200,
        headers: {
          "Content-Type": XLSX_TYPE,
          "Content-Disposition": `attachment; filename="lkup-${dataset}-${dateInZone(now, zone)}.xlsx"`,
          "Cache-Control": "no-store",
        },
      });
    }
    const body =
      format === "csv"
        ? formatExportCsv(table.header, table.records)
        : JSON.stringify({ exported_at: now, dataset, site_ids: siteIds, rows: table.rows });
    const zone = zoneOf(view, siteIds[0]);
    return send(c, body, format, `lkup-${dataset}-${dateInZone(now, zone)}.${format}`, {
      dataset,
      rows: table.rows.length,
    });
  });

  app.route("/", r);
}
