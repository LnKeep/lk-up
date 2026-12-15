// CSV import of work orders (contracts §82), the pure part: English and Spanish headers matched to
// fields, each row read and checked, and the writes. One row makes one work order: its custom
// values, one labour entry of the row's hours at the assignee's rate (split into days of at most
// 24 h — a labour entry is at most a day, §40), and one additional cost line each for the money
// columns («Imported parts», «Imported other»). Imported history writes no stock movement and no
// status transition: a row may be `done` or `closed` only with an `external_ref`
// (`import_status_needs_ref` on the authority), with its `closed_at` and `reported_at` in the
// past. Contracts §71: in the update mode a row whose `external_ref` a live work order of its site
// holds updates it — only the columns the file has, only non-empty cells, only fields that differ,
// one `update` op; the status, the labour and the money of an existing work order never change by
// import (they change on the card).
//
// Dates: `YYYY-MM-DD` (the reported and closed time is the start of that day, the due time its
// end, as the form writes it, in the site's zone), `YYYY-MM-DD HH:MM[:SS]` (the site's wall
// clock) or ISO 8601 with `T` and an offset (`2026-09-27T10:00:00-07:00`, as the export writes
// it). Other spellings are a source's business (`import-sources.ts` turns US dates into ISO).

import {
  type CustomValue,
  EXTERNAL_REF_MAX,
  IMPORT_FILE_MAX,
  instantOf,
  LABOR_MINUTES_MAX,
  PRIORITIES,
  type Priority,
  parsePayload,
  pmZone,
  WO_TYPES,
  type WoType,
} from "@lkup/schema";
import { autoMap, normalizeWord } from "./asset-import.ts";
import { codeKey } from "./asset-qr.ts";
import { fold, nameKey, type SiteRow } from "./asset-tree.ts";
import { isBlankRow } from "./csv.ts";
import {
  type CurrentValue,
  type CustomCellProblem,
  type CustomColumn,
  customChanges,
  customColumn,
  customText,
  customValueWrite,
  defIdOf,
  type FieldChange,
  type ImportCustomDef,
  type ImportMode,
  isCustomColumn,
  type PlannedCustomValue,
  type RowAction,
  readCustomCell,
} from "./import-upsert.ts";
import { dateInZone, endOfDayMs } from "./wo-form.ts";

export const WO_CSV_FIELDS = [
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
  "site",
] as const;
export type WoCsvField = (typeof WO_CSV_FIELDS)[number];

/** What a column can fill: a built-in field or a work-order custom field (`cf:<id>`, §71.2). */
export type WoMappingEntry = WoCsvField | CustomColumn;
export type WoColumnMapping = Array<WoMappingEntry | null>;

/**
 * The header words of each field (normalised: lower case, no accents, punctuation as spaces).
 * `created` and `id` are not here on purpose: in the work-orders export they are this system's
 * creation time and record id, never the old system's (`reported_at`, `external_ref`).
 */
const HEADERS: Record<WoCsvField, readonly string[]> = {
  external_ref: [
    "external ref",
    "external id",
    "external reference",
    "old id",
    "legacy id",
    "referencia externa",
    "id externo",
    "id anterior",
  ],
  title: ["title", "titulo", "name", "nombre", "summary", "resumen", "work order title", "task"],
  asset_code: [
    "asset code",
    "asset",
    "activo",
    "codigo del activo",
    "equipment",
    "equipo",
    "machine",
    "maquina",
  ],
  type: ["type", "tipo", "work type", "tipo de trabajo", "maintenance type"],
  priority: ["priority", "prioridad"],
  status: ["status", "estado"],
  reported_at: [
    "reported at",
    "reported",
    "reported on",
    "requested on",
    "fecha de reporte",
    "reportado",
    "reportado el",
  ],
  due_at: [
    "due at",
    "due",
    "due date",
    "vence",
    "vencimiento",
    "fecha de vencimiento",
    "fecha limite",
  ],
  closed_at: [
    "closed at",
    "done at",
    "closed",
    "closed on",
    "completed",
    "completed on",
    "completed at",
    "completion date",
    "cerrado",
    "cerrada",
    "fecha de cierre",
    "completado",
    "terminado",
  ],
  assignee: [
    "assignee",
    "assignee email",
    "assigned to",
    "asignado",
    "asignado a",
    "responsable",
    "technician",
    "tecnico",
  ],
  category: ["category", "categoria"],
  description: ["description", "descripcion", "notes", "notas", "details", "detalle"],
  cause: ["cause", "causa"],
  action: ["action", "accion", "action taken", "accion tomada", "resolution", "solucion"],
  labour_hours: [
    "labour hours",
    "labor hours",
    "hours",
    "horas",
    "horas de trabajo",
    "time spent",
    "tiempo",
  ],
  parts_cost: ["parts cost", "costo de piezas", "coste de piezas", "costo de repuestos"],
  other_cost: ["other cost", "other costs", "otros costos", "otro costo", "otros gastos"],
  site: ["site", "planta", "sitio", "plant"],
};

/**
 * Matches header cells to fields by their English or Spanish names; a column named like a live
 * work-order custom field (its label or key) fills it (contracts §71.2).
 */
export function autoMapWoColumns(
  header: readonly string[],
  customFields: readonly ImportCustomDef[] = [],
): WoColumnMapping {
  const mapping: WoColumnMapping = autoMap(header, HEADERS);
  const used = new Set<string>();
  header.forEach((cell, i) => {
    if (mapping[i] !== null) return;
    const w = normalizeWord(cell);
    if (w === "") return;
    const def = customFields.find(
      (d) => !used.has(d.id) && (normalizeWord(d.label) === w || normalizeWord(d.key) === w),
    );
    if (def) {
      used.add(def.id);
      mapping[i] = customColumn(def.id);
    }
  });
  return mapping;
}

/** The statuses a row may give: what is still to do imports as `open` (a create is born open). */
export type WoImportStatus = "open" | "done" | "closed";

const STATUS_WORDS: Record<string, WoImportStatus> = {
  open: "open",
  abierto: "open",
  abierta: "open",
  new: "open",
  nuevo: "open",
  nueva: "open",
  "in progress": "open",
  "en curso": "open",
  "en progreso": "open",
  "on hold": "open",
  "en espera": "open",
  waiting: "open",
  done: "done",
  hecho: "done",
  hecha: "done",
  complete: "done",
  completed: "done",
  completado: "done",
  completada: "done",
  terminado: "done",
  terminada: "done",
  finished: "done",
  closed: "closed",
  cerrado: "closed",
  cerrada: "closed",
};

const PRIORITY_WORDS: Record<string, Priority> = {
  none: "low",
  ninguna: "low",
  low: "low",
  baja: "low",
  bajo: "low",
  medium: "medium",
  media: "medium",
  medio: "medium",
  normal: "medium",
  high: "high",
  alta: "high",
  alto: "high",
  critical: "critical",
  critica: "critical",
  critico: "critical",
  urgent: "critical",
  urgente: "critical",
};

const TYPE_WORDS: Record<string, WoType> = {
  corrective: "corrective",
  correctivo: "corrective",
  correctiva: "corrective",
  reactive: "corrective",
  reactivo: "corrective",
  breakdown: "corrective",
  repair: "corrective",
  reparacion: "corrective",
  preventive: "preventive",
  preventivo: "preventive",
  preventiva: "preventive",
  pm: "preventive",
  inspection: "inspection",
  inspeccion: "inspection",
  other: "other",
  otro: "other",
  otra: "other",
};

function enumValue<T extends string>(
  raw: string,
  values: readonly T[],
  words: Record<string, T>,
): T | null {
  const w = normalizeWord(raw);
  return values.find((v) => normalizeWord(v) === w) ?? words[w] ?? null;
}

// ----- dates, hours and money -----

/** A date cell read: the instant, and whether the cell named only a day. */
export interface WhenCell {
  ms: number;
  dayOnly: boolean;
}

const DAY_ONLY = /^(\d{4})-(\d{1,2})-(\d{1,2})$/;
const WITH_TIME =
  /^(\d{4})-(\d{1,2})-(\d{1,2})[T ](\d{1,2}):(\d{2})(?::(\d{2})(?:\.\d{1,3})?)?\s*(Z|[+-]\d{2}:?\d{2})?$/i;

function validDay(y: number, mo: number, d: number): boolean {
  if (mo < 1 || mo > 12 || d < 1) return false;
  const t = new Date(0);
  t.setUTCFullYear(y, mo, 0);
  return d <= t.getUTCDate();
}

/**
 * Reads a date cell in the site's zone: a day alone is its start (`end` = its last millisecond,
 * the due date's rule); a wall-clock time is the site's; an offset or `Z` is taken as it is.
 * Null when the cell is not one of those spellings.
 */
export function readWhen(raw: string, zone: string, end = false): WhenCell | null {
  const text = raw.trim();
  const z = pmZone(zone);
  let m = DAY_ONLY.exec(text);
  if (m) {
    const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
    if (!validDay(y, mo, d)) return null;
    const day = `${m[1]}-${String(mo).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
    const ms = end ? endOfDayMs(day, z) : instantOf({ y, mo, d, h: 0, mi: 0, s: 0, ms: 0 }, z);
    return ms === null ? null : { ms, dayOnly: true };
  }
  m = WITH_TIME.exec(text);
  if (!m) return null;
  const [y, mo, d, h, mi, s] = [1, 2, 3, 4, 5, 6].map((i) => Number(m?.[i] ?? 0)) as [
    number,
    number,
    number,
    number,
    number,
    number,
  ];
  if (!validDay(y, mo, d) || h > 23 || mi > 59 || s > 59) return null;
  const offset = m[7];
  if (!offset) return { ms: instantOf({ y, mo, d, h, mi, s, ms: 0 }, z), dayOnly: false };
  const utc = Date.UTC(y, mo - 1, d, h, mi, s);
  if (offset.toUpperCase() === "Z") return { ms: utc, dayOnly: false };
  const om = /^([+-])(\d{2}):?(\d{2})$/.exec(offset);
  if (!om) return null;
  const minutes = Number(om[2]) * 60 + Number(om[3]);
  return { ms: utc - (om[1] === "-" ? -1 : 1) * minutes * 60_000, dayOnly: false };
}

/** Whether a stored instant equals the cell: the same day for a day alone, else the same second. */
export function sameWhen(stored: number | null, cell: WhenCell, zone: string): boolean {
  if (stored === null) return false;
  if (cell.dayOnly) return dateInZone(stored, zone) === dateInZone(cell.ms, zone);
  return Math.floor(stored / 1000) === Math.floor(cell.ms / 1000);
}

/**
 * Hours as a cell gives them: `1.5`, `1,5`, `1:30` (hours and minutes), `1h 30m`; the minutes
 * they make (rounded), or null when the cell is not one of those or not above zero.
 */
export function readHours(raw: string): number | null {
  const text = raw.trim().toLowerCase();
  if (text === "") return null;
  let minutes: number | null = null;
  const clock = /^(\d+)\s*:\s*(\d{1,2})$/.exec(text);
  const units = /^(?:(\d+(?:[.,]\d+)?)\s*h)?\s*(?:(\d+)\s*m(?:in)?)?$/.exec(text);
  if (clock) {
    if (Number(clock[2]) > 59) return null;
    minutes = Number(clock[1]) * 60 + Number(clock[2]);
  } else if (/^\d+(?:[.,]\d+)?$/.test(text)) {
    minutes = Math.round(Number(text.replace(",", ".")) * 60);
  } else if (units) {
    minutes = Math.round(Number((units[1] ?? "0").replace(",", ".")) * 60) + Number(units[2] ?? 0);
  }
  return minutes !== null && Number.isFinite(minutes) && minutes > 0 ? minutes : null;
}

/** The most labour one row brings: ten entries of a day (contracts §40: an entry is ≤ 24 h). */
export const IMPORT_LABOUR_MAX_MINUTES = 10 * LABOR_MINUTES_MAX;

/**
 * Money as a cell gives it, to the cent (contracts §67): a currency sign and spaces dropped;
 * `1250.50`, `1250,50`; with both separators the last one is the decimal point (`1,250.50`,
 * `1.250,50`). Null when it is not an amount of zero or more.
 */
export function readMoney(raw: string): number | null {
  let text = raw
    .trim()
    .replace(/[\s ]/g, "")
    .replace(/^[^\d.,-]+|[^\d.,]+$/g, "");
  if (text === "" || text.startsWith("-")) return null;
  const lastDot = text.lastIndexOf(".");
  const lastComma = text.lastIndexOf(",");
  if (lastDot >= 0 && lastComma >= 0) {
    const decimal = lastDot > lastComma ? "." : ",";
    const thousands = decimal === "." ? "," : ".";
    text = text.split(thousands).join("").replace(decimal, ".");
  } else if (lastComma >= 0) {
    text = text.replace(",", ".");
  }
  if (!/^\d+(\.\d+)?$/.test(text)) return null;
  const n = Number(text);
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : null;
}

// ----- rows -----

export type WoRowProblem =
  | { kind: "title_missing" }
  | { kind: "too_long"; field: WoCsvField }
  | { kind: "unknown_value"; field: "type" | "priority" | "status" | "site"; value: string }
  | { kind: "asset_not_found"; value: string }
  | { kind: "assignee_not_found"; value: string }
  | { kind: "date_invalid"; field: "reported_at" | "due_at" | "closed_at"; value: string }
  | { kind: "date_in_future"; field: "reported_at" | "closed_at" }
  | { kind: "closed_before_reported" }
  /** A done or closed row without the old system's id (the authority's `import_status_needs_ref`). */
  | { kind: "status_needs_ref" }
  | { kind: "closed_at_missing" }
  | { kind: "labour_invalid"; value: string }
  | { kind: "labour_too_long" }
  | { kind: "labour_needs_assignee" }
  | { kind: "money_invalid"; field: "parts_cost" | "other_cost"; value: string }
  | { kind: "duplicate_ref"; ref: string; rows: number[] }
  /** The report mode: a live work order of the site holds the ref (`external_ref_taken`). */
  | { kind: "ref_exists"; ref: string }
  | { kind: "not_allowed"; site: string }
  | { kind: "custom_value"; label: string; value: string; problem: CustomCellProblem }
  | { kind: "invalid"; reason: string };

export type WoChangeField = WoCsvField | CustomColumn;

export interface WoRowValues {
  external_ref: string | null;
  title: string;
  asset_code: string | null;
  asset_id: string | null;
  type: WoType;
  priority: Priority;
  status: WoImportStatus;
  reported_at: WhenCell | null;
  due_at: WhenCell | null;
  closed_at: WhenCell | null;
  assignee: string | null;
  assignee_id: string | null;
  category: string | null;
  description: string | null;
  cause: string | null;
  action: string | null;
  /** Labour of the row in minutes (0 = none). */
  labour_minutes: number;
  parts_cost: number | null;
  other_cost: number | null;
  site_id: string | null;
}

export interface PlannedWoRow {
  /** The row number a spreadsheet shows: the header is row 1. */
  row: number;
  values: WoRowValues;
  problems: WoRowProblem[];
  /** Contracts §71.3: New / Update / Unchanged / Problem. */
  action: RowAction;
  changes: FieldChange<WoChangeField>[];
}

/** An existing work-order category, or one the import creates (by its folded name). */
export type WoCategoryRef = { id: string } | { key: string };

export interface NewWoCategory {
  key: string;
  name: string;
}

export interface NewWorkOrder {
  row: number;
  site_id: string;
  category: WoCategoryRef | null;
  payload: Record<string, unknown>;
  custom: PlannedCustomValue[];
  /** The assignee's labour: minutes, the rate, the day it is dated (unix ms of its start). */
  labour: { person_id: string; minutes: number; rate: number | null; day: number } | null;
  parts_cost: number | null;
  other_cost: number | null;
}

export interface WoUpdate {
  row: number;
  id: string;
  site_id: string;
  patch: Record<string, unknown>;
  category?: WoCategoryRef;
  custom: PlannedCustomValue[];
}

export interface WoImportPlan {
  rows: PlannedWoRow[];
  categories: NewWoCategory[];
  creates: NewWorkOrder[];
  updates: WoUpdate[];
}

/** A work order of the replica the update mode compares with (deleted ones are left out). */
export interface ExistingWo {
  id: string;
  site_id: string;
  external_ref: string | null;
  title?: string;
  type?: string;
  priority?: string;
  status?: string;
  description?: string | null;
  cause?: string | null;
  action?: string | null;
  asset_id?: string | null;
  assignee_id?: string | null;
  category_id?: string | null;
  reported_at?: number | null;
  due_at?: number | null;
  closed_at?: number | null;
}

export interface WoImportPerson {
  id: string;
  name: string;
  email: string | null;
  site_ids: readonly string[];
  hourly_rate: number | null;
}

export interface WoImportAsset {
  id: string;
  site_id: string;
  code: string | null;
  name: string;
}

export interface WoImportContext {
  /** The sites the importing person may write work orders on (manager and up). */
  sites: readonly SiteRow[];
  /** Where rows without a site go. */
  defaultSiteId: string;
  /** Every live site the person sees: a row naming one they may not write is `not_allowed`. */
  knownSites?: readonly SiteRow[];
  assets: readonly WoImportAsset[];
  people: readonly WoImportPerson[];
  /** Live work-order categories. */
  categories?: readonly { id: string; name: string }[];
  /** Live work orders of those sites (the update mode's matches, the report mode's refs). */
  workOrders?: readonly ExistingWo[];
  mode?: ImportMode;
  customFields?: readonly ImportCustomDef[];
  customValues?: ReadonlyMap<string, ReadonlyMap<string, CurrentValue>>;
  /** The IANA zone of a site. */
  zoneOf: (siteId: string) => string;
  /** The file the rows came from (the card's «Imported from …»); null for pasted rows. */
  fileName?: string | null;
  /** The permission matrix (`canWrite` with the person's actor); absent = allowed. */
  mayWrite?: (
    action: "create" | "update",
    row: Readonly<Record<string, unknown>>,
    patch?: Record<string, unknown>,
  ) => boolean;
  now?: number;
}

const MAX_TEXT = 200;

function cell(row: readonly string[], index: number): string {
  return (row[index] ?? "").trim();
}

function siteFor(value: string, sites: readonly SiteRow[]): string | null {
  const w = fold(value.trim());
  const byName = sites.find((s) => fold(s.name.trim()) === w);
  if (byName) return byName.id;
  return sites.find((s) => s.code && codeKey(s.code) === codeKey(value))?.id ?? null;
}

interface CustomCell {
  def: ImportCustomDef;
  value: CustomValue | null;
  text: string;
}

function readRow(
  raw: readonly string[],
  mapping: WoColumnMapping,
  ctx: WoImportContext,
): {
  values: WoRowValues;
  problems: WoRowProblem[];
  filled: Set<WoCsvField>;
  custom: CustomCell[];
} {
  const filled = new Set<WoCsvField>();
  const get = (field: WoCsvField): string => {
    const index = mapping.indexOf(field);
    const value = index < 0 ? "" : cell(raw, index);
    if (value !== "") filled.add(field);
    return value;
  };
  const problems: WoRowProblem[] = [];
  const now = ctx.now ?? Date.now();

  const siteRaw = get("site");
  let site_id: string | null = ctx.defaultSiteId || null;
  if (siteRaw !== "") {
    site_id = siteFor(siteRaw, ctx.sites);
    if (!site_id) {
      const known = siteFor(siteRaw, ctx.knownSites ?? []);
      if (known) problems.push({ kind: "not_allowed", site: siteRaw });
      else problems.push({ kind: "unknown_value", field: "site", value: siteRaw });
    }
  }
  const zone = site_id ? ctx.zoneOf(site_id) : "UTC";

  const text = (field: WoCsvField, max = MAX_TEXT): string | null => {
    const value = get(field);
    if (value === "") return null;
    if (value.length > max) problems.push({ kind: "too_long", field });
    return value;
  };
  const external_ref = text("external_ref", EXTERNAL_REF_MAX);
  const title = get("title");
  if (title === "") problems.push({ kind: "title_missing" });
  else if (title.length > MAX_TEXT) problems.push({ kind: "too_long", field: "title" });

  const assetRaw = get("asset_code");
  let asset_id: string | null = null;
  if (assetRaw !== "") {
    // the code on the site first, else one asset of the site with that name (other systems'
    // exports name the asset)
    const onSite = ctx.assets.filter((a) => !site_id || a.site_id === site_id);
    const byCode = onSite.find((a) => a.code !== null && codeKey(a.code) === codeKey(assetRaw));
    const byName = onSite.filter((a) => nameKey(a.name) === nameKey(assetRaw));
    const found = byCode ?? (byName.length === 1 ? byName[0] : undefined);
    if (found) asset_id = found.id;
    else problems.push({ kind: "asset_not_found", value: assetRaw });
  }

  const typeRaw = get("type");
  let type: WoType = "corrective";
  if (typeRaw !== "") {
    const v = enumValue(typeRaw, WO_TYPES, TYPE_WORDS);
    if (v) type = v;
    else problems.push({ kind: "unknown_value", field: "type", value: typeRaw });
  }
  const priorityRaw = get("priority");
  let priority: Priority = "medium";
  if (priorityRaw !== "") {
    const v = enumValue(priorityRaw, PRIORITIES, PRIORITY_WORDS);
    if (v) priority = v;
    else problems.push({ kind: "unknown_value", field: "priority", value: priorityRaw });
  }

  const when = (field: "reported_at" | "due_at" | "closed_at"): WhenCell | null => {
    const value = get(field);
    if (value === "") return null;
    const read = readWhen(value, zone, field === "due_at");
    if (!read) problems.push({ kind: "date_invalid", field, value });
    return read;
  };
  const reported_at = when("reported_at");
  const due_at = when("due_at");
  const closed_at = when("closed_at");
  for (const [field, w] of [
    ["reported_at", reported_at],
    ["closed_at", closed_at],
  ] as const) {
    // a day alone is in the future only from tomorrow on
    const future = w
      ? w.dayOnly
        ? dateInZone(w.ms, zone) > dateInZone(now, zone)
        : w.ms > now
      : false;
    if (future) problems.push({ kind: "date_in_future", field });
  }
  if (reported_at && closed_at) {
    // a day alone is compared as a day
    const early =
      reported_at.dayOnly || closed_at.dayOnly
        ? dateInZone(closed_at.ms, zone) < dateInZone(reported_at.ms, zone)
        : closed_at.ms < reported_at.ms;
    if (early) problems.push({ kind: "closed_before_reported" });
  }

  const statusRaw = get("status");
  // a row with a closed date and no status is closed history
  let status: WoImportStatus = statusRaw === "" && closed_at ? "closed" : "open";
  if (statusRaw !== "") {
    const v = STATUS_WORDS[normalizeWord(statusRaw)];
    if (v) status = v;
    else problems.push({ kind: "unknown_value", field: "status", value: statusRaw });
  }
  if (status !== "open") {
    if (external_ref === null) problems.push({ kind: "status_needs_ref" });
    if (closed_at === null && !problems.some((p) => p.kind === "date_invalid")) {
      problems.push({ kind: "closed_at_missing" });
    }
  }

  const assigneeRaw = get("assignee");
  let assignee_id: string | null = null;
  if (assigneeRaw !== "") {
    const w = fold(assigneeRaw.trim());
    const found = ctx.people.find(
      (p) =>
        ((p.email !== null && p.email.toLowerCase() === assigneeRaw.toLowerCase()) ||
          fold(p.name.trim()) === w) &&
        (!site_id || p.site_ids.includes(site_id)),
    );
    if (found) assignee_id = found.id;
    else problems.push({ kind: "assignee_not_found", value: assigneeRaw });
  }

  const labourRaw = get("labour_hours");
  let labour_minutes = 0;
  if (labourRaw !== "") {
    const minutes = readHours(labourRaw);
    if (minutes === null) problems.push({ kind: "labour_invalid", value: labourRaw });
    else if (minutes > IMPORT_LABOUR_MAX_MINUTES) problems.push({ kind: "labour_too_long" });
    else labour_minutes = minutes;
  }
  const money = (field: "parts_cost" | "other_cost"): number | null => {
    const value = get(field);
    if (value === "") return null;
    const amount = readMoney(value);
    if (amount === null) problems.push({ kind: "money_invalid", field, value });
    return amount;
  };
  const parts_cost = money("parts_cost");
  const other_cost = money("other_cost");

  const custom: CustomCell[] = [];
  mapping.forEach((entry, i) => {
    if (!isCustomColumn(entry)) return;
    const def = ctx.customFields?.find((d) => d.id === defIdOf(entry));
    const value = cell(raw, i);
    if (!def || value === "") return;
    const read = readCustomCell(def, value);
    if (!read.ok) {
      problems.push({ kind: "custom_value", label: def.label, value, problem: read.problem });
      return;
    }
    custom.push({ def, value: read.value, text: value });
  });

  return {
    values: {
      external_ref,
      title,
      asset_code: assetRaw === "" ? null : assetRaw,
      asset_id,
      type,
      priority,
      status,
      reported_at,
      due_at,
      closed_at,
      assignee: assigneeRaw === "" ? null : assigneeRaw,
      assignee_id,
      category: text("category", 80),
      description: text("description", 20_000),
      cause: text("cause", 20_000),
      action: text("action", 20_000),
      labour_minutes,
      parts_cost,
      other_cost,
      site_id,
    },
    problems,
    filled,
    custom,
  };
}

function refKey(siteId: string, ref: string): string {
  return `${siteId}\u0000${ref.trim().toLowerCase()}`;
}

/** The `work_order` create of a clean new row. */
function createPayload(
  v: WoRowValues,
  fileName: string | null | undefined,
): Record<string, unknown> {
  const payload: Record<string, unknown> = {
    site_id: v.site_id,
    title: v.title,
    type: v.type,
    priority: v.priority,
    status: v.status,
  };
  if (v.external_ref) payload.external_ref = v.external_ref;
  if (v.reported_at) payload.reported_at = v.reported_at.ms;
  if (v.due_at) payload.due_at = v.due_at.ms;
  if (v.status !== "open" && v.closed_at) payload.closed_at = v.closed_at.ms;
  if (v.asset_id) payload.asset_id = v.asset_id;
  if (v.assignee_id) payload.assignee_id = v.assignee_id;
  if (v.description) payload.description = v.description;
  if (v.cause) payload.cause = v.cause;
  if (v.action) payload.action = v.action;
  const file = fileName?.trim();
  if (v.external_ref && file) payload.import_file = file.slice(0, IMPORT_FILE_MAX);
  return payload;
}

/** The day labour is dated: its closing day, else the reported one, else today (the site's). */
function labourDay(v: WoRowValues, zone: string, now: number): number {
  const at = v.closed_at?.ms ?? v.reported_at?.ms ?? now;
  const w = readWhen(dateInZone(at, zone), zone);
  return w?.ms ?? at;
}

/**
 * Plans an import: `rows` are the parsed CSV records with the header first. The plan lists every
 * data row with its problems and action, the categories to create, the work orders to create
 * and, in the update mode, the existing ones the file changes.
 */
export function planWoImport(
  rows: readonly (readonly string[])[],
  mapping: WoColumnMapping,
  ctx: WoImportContext,
): WoImportPlan {
  const mode = ctx.mode ?? "report";
  const now = ctx.now ?? Date.now();
  const planned: Array<PlannedWoRow & { filled: Set<WoCsvField>; custom: CustomCell[] }> = [];
  rows.forEach((raw, index) => {
    if (index === 0 || isBlankRow(raw)) return;
    const { values, problems, filled, custom } = readRow(raw, mapping, ctx);
    planned.push({
      row: index + 1,
      values,
      problems,
      action: "new",
      changes: [],
      filled,
      custom,
    });
  });

  // the same ref twice in the file (on one site)
  const byRef = new Map<string, number[]>();
  for (const p of planned) {
    if (!p.values.external_ref || !p.values.site_id) continue;
    const key = refKey(p.values.site_id, p.values.external_ref);
    byRef.set(key, [...(byRef.get(key) ?? []), p.row]);
  }
  for (const p of planned) {
    if (!p.values.external_ref || !p.values.site_id) continue;
    const list = byRef.get(refKey(p.values.site_id, p.values.external_ref)) ?? [];
    if (list.length > 1) {
      p.problems.push({ kind: "duplicate_ref", ref: p.values.external_ref, rows: list });
    }
  }

  const live = new Map<string, ExistingWo>();
  for (const w of ctx.workOrders ?? []) {
    if (w.external_ref) live.set(refKey(w.site_id, w.external_ref), w);
  }

  const categoryByKey = new Map((ctx.categories ?? []).map((c) => [nameKey(c.name), c.id]));
  const newCategories = new Map<string, NewWoCategory>();
  const categoryOf = (name: string | null): WoCategoryRef | null => {
    if (name === null) return null;
    const key = nameKey(name);
    const id = categoryByKey.get(key);
    if (id) return { id };
    if (!newCategories.has(key)) newCategories.set(key, { key, name: name.trim() });
    return { key };
  };

  const creates: NewWorkOrder[] = [];
  const updates: WoUpdate[] = [];
  for (const p of planned) {
    const v = p.values;
    const site = v.site_id;
    const match = site && v.external_ref ? live.get(refKey(site, v.external_ref)) : undefined;
    if (match && mode === "report") {
      p.problems.push({ kind: "ref_exists", ref: v.external_ref ?? "" });
    }
    if (p.problems.length > 0 || !site) {
      p.action = "problem";
      continue;
    }
    const zone = ctx.zoneOf(site);
    if (match) {
      const update = diffWo(p, match, zone, ctx);
      if (update === null) {
        p.action = p.problems.length > 0 ? "problem" : "unchanged";
        continue;
      }
      if (ctx.mayWrite && !ctx.mayWrite("update", storedRow(match), update.patch)) {
        p.problems.push({ kind: "not_allowed", site: siteName(ctx, site) });
        p.action = "problem";
        continue;
      }
      if (update.category && "key" in update.category) categoryOf(v.category);
      p.action = "update";
      updates.push(update);
      continue;
    }
    // labour of a new work order goes to its assignee (an existing one's never changes)
    if (v.labour_minutes > 0 && v.assignee === null) {
      p.problems.push({ kind: "labour_needs_assignee" });
      p.action = "problem";
      continue;
    }
    const payload = createPayload(v, ctx.fileName);
    if (ctx.mayWrite && !ctx.mayWrite("create", payload)) {
      p.problems.push({ kind: "not_allowed", site: siteName(ctx, site) });
      p.action = "problem";
      continue;
    }
    // The payload must pass the schema the server checks (a last guard; normally silent).
    const check = parsePayload("work_order", "create", {
      id: "00000000000000000000000000",
      created_at: 0,
      updated_at: 0,
      ...payload,
    });
    if (!check.ok) {
      p.problems.push({ kind: "invalid", reason: check.reason });
      p.action = "problem";
      continue;
    }
    const assignee = ctx.people.find((x) => x.id === v.assignee_id);
    creates.push({
      row: p.row,
      site_id: site,
      category: categoryOf(v.category),
      payload,
      custom: p.custom.flatMap((c) =>
        c.value === null ? [] : [{ def_id: c.def.id, value: c.value as CustomValue }],
      ),
      labour:
        v.labour_minutes > 0 && assignee
          ? {
              person_id: assignee.id,
              minutes: v.labour_minutes,
              rate: assignee.hourly_rate,
              day: labourDay(v, zone, now),
            }
          : null,
      parts_cost: v.parts_cost,
      other_cost: v.other_cost,
    });
    p.action = "new";
  }
  // only the categories the written rows need
  const needed = new Set<string>();
  for (const c of creates) if (c.category && "key" in c.category) needed.add(c.category.key);
  for (const u of updates) if (u.category && "key" in u.category) needed.add(u.category.key);
  return {
    rows: planned.map(({ filled: _f, custom: _c, ...row }) => row),
    categories: [...newCategories.values()].filter((c) => needed.has(c.key)),
    creates,
    updates,
  };
}

function siteName(ctx: WoImportContext, siteId: string): string {
  return ctx.sites.find((s) => s.id === siteId)?.name ?? siteId;
}

function storedRow(w: ExistingWo): Record<string, unknown> {
  return {
    id: w.id,
    site_id: w.site_id,
    external_ref: w.external_ref,
    title: w.title ?? "",
    type: w.type ?? "corrective",
    priority: w.priority ?? "medium",
    status: w.status ?? "open",
    description: w.description ?? null,
    cause: w.cause ?? null,
    action: w.action ?? null,
    asset_id: w.asset_id ?? null,
    assignee_id: w.assignee_id ?? null,
    category_id: w.category_id ?? null,
    reported_at: w.reported_at ?? null,
    due_at: w.due_at ?? null,
    closed_at: w.closed_at ?? null,
  };
}

/**
 * The update of a matched row (contracts §71.2): the differing fields of the columns the file
 * fills; never the status, the labour or the money; `closed_at` only on a finished work order.
 * Null when nothing differs.
 */
function diffWo(
  p: PlannedWoRow & { filled: Set<WoCsvField>; custom: CustomCell[] },
  m: ExistingWo,
  zone: string,
  ctx: WoImportContext,
): WoUpdate | null {
  const v = p.values;
  const stored = storedRow(m);
  const patch: Record<string, unknown> = {};
  const changes: FieldChange<WoChangeField>[] = [];
  const plain = (field: "title" | "type" | "priority" | "description" | "cause" | "action") => {
    if (!p.filled.has(field)) return;
    const value = v[field];
    if (value === null || value === stored[field]) return;
    patch[field] = value;
    changes.push({ field, from: String(stored[field] ?? ""), to: String(value) });
  };
  for (const f of ["title", "type", "priority", "description", "cause", "action"] as const) {
    plain(f);
  }
  const finished = stored.status === "done" || stored.status === "closed";
  for (const field of ["reported_at", "due_at", "closed_at"] as const) {
    const w = v[field];
    if (!w || (field === "closed_at" && !finished)) continue;
    const before = stored[field] as number | null;
    if (sameWhen(before, w, zone)) continue;
    patch[field] = w.ms;
    changes.push({
      field,
      from: before === null ? "" : dateInZone(before, zone),
      to: dateInZone(w.ms, zone),
    });
  }
  if (v.asset_id && v.asset_id !== stored.asset_id) {
    patch.asset_id = v.asset_id;
    const from = ctx.assets.find((a) => a.id === stored.asset_id);
    changes.push({
      field: "asset_code",
      from: from?.code ?? from?.name ?? "",
      to: v.asset_code ?? "",
    });
  }
  if (v.assignee_id && v.assignee_id !== stored.assignee_id) {
    patch.assignee_id = v.assignee_id;
    const from = ctx.people.find((x) => x.id === stored.assignee_id);
    changes.push({ field: "assignee", from: from?.name ?? "", to: v.assignee ?? "" });
  }
  const out: WoUpdate = { row: p.row, id: m.id, site_id: m.site_id, patch, custom: [] };
  if (v.category !== null) {
    const key = nameKey(v.category);
    const existing = (ctx.categories ?? []).find((c) => nameKey(c.name) === key);
    if (!existing || existing.id !== stored.category_id) {
      out.category = existing ? { id: existing.id } : { key };
      const from = (ctx.categories ?? []).find((c) => c.id === stored.category_id)?.name ?? "";
      changes.push({ field: "category", from, to: v.category });
    }
  }
  const values = ctx.customValues?.get(m.id);
  for (const c of p.custom) {
    const value = c.value as CustomValue;
    const current = values?.get(c.def.id);
    if (!customChanges(c.def, current, value, zone, c.text)) continue;
    out.custom.push(current ? { def_id: c.def.id, value, current } : { def_id: c.def.id, value });
    changes.push({
      field: customColumn(c.def.id),
      from: customText(c.def.kind, current?.value, zone),
      to: c.def.kind === "date" ? c.text : customText(c.def.kind, value, zone),
    });
  }
  p.changes = changes;
  return changes.length === 0 ? null : out;
}

/** One write of the import, in the shape `useSync().writeMany` takes. */
export interface WoImportWrite {
  entity: "category" | "work_order" | "custom_field_value" | "labor_entry" | "additional_cost";
  entity_id: string;
  kind: "create" | "update" | "append";
  payload: Record<string, unknown>;
}

/** The labels of the imported money lines, in the importer's language. */
export interface WoImportLabels {
  parts: string;
  other: string;
}

/**
 * The writes of a plan in order: the new work-order categories, then per new work order its
 * create, its custom values, its labour entries (a day at most each) and its cost lines; then the
 * updates and their custom values. Ids are minted with `newId`.
 */
export function woImportWrites(
  plan: WoImportPlan,
  newId: () => string,
  labels: WoImportLabels = { parts: "Imported parts", other: "Imported other" },
): WoImportWrite[] {
  const writes: WoImportWrite[] = [];
  const categoryIds = new Map<string, string>();
  for (const c of plan.categories) {
    const id = newId();
    categoryIds.set(c.key, id);
    writes.push({
      entity: "category",
      entity_id: id,
      kind: "create",
      payload: { name: c.name, applies_to: "work_order" },
    });
  }
  const categoryId = (ref: WoCategoryRef | null | undefined): string | null =>
    !ref ? null : "id" in ref ? ref.id : (categoryIds.get(ref.key) ?? null);
  const customWrites = (record: { id: string; site_id: string }, custom: PlannedCustomValue[]) => {
    for (const c of custom) {
      const w = customValueWrite(record, c, newId, "work_order");
      if (!w) continue;
      writes.push({
        entity: "custom_field_value",
        entity_id: w.entity_id,
        kind: w.kind,
        payload: w.payload as Record<string, unknown>,
      });
    }
  };
  for (const c of plan.creates) {
    const id = newId();
    const payload = { ...c.payload };
    const category = categoryId(c.category);
    if (category) payload.category_id = category;
    writes.push({ entity: "work_order", entity_id: id, kind: "create", payload });
    customWrites({ id, site_id: c.site_id }, c.custom);
    if (c.labour) {
      let left = c.labour.minutes;
      while (left > 0) {
        const minutes = Math.min(left, LABOR_MINUTES_MAX);
        left -= minutes;
        writes.push({
          entity: "labor_entry",
          entity_id: newId(),
          kind: "append",
          payload: {
            site_id: c.site_id,
            work_order_id: id,
            person_id: c.labour.person_id,
            minutes,
            rate_at: c.labour.rate,
            worked_on: c.labour.day,
          },
        });
      }
    }
    for (const [amount, label] of [
      [c.parts_cost, labels.parts],
      [c.other_cost, labels.other],
    ] as const) {
      // nothing spent writes no line (exports list 0.00 for every work order)
      if (amount === null || amount === 0) continue;
      writes.push({
        entity: "additional_cost",
        entity_id: newId(),
        kind: "append",
        payload: { site_id: c.site_id, work_order_id: id, amount, label },
      });
    }
  }
  for (const u of plan.updates) {
    const payload = { ...u.patch };
    const category = categoryId(u.category);
    if (category) payload.category_id = category;
    if (Object.keys(payload).length > 0) {
      writes.push({ entity: "work_order", entity_id: u.id, kind: "update", payload });
    }
    customWrites({ id: u.id, site_id: u.site_id }, u.custom);
  }
  return writes;
}
