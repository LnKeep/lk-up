// CSV import of PM schedules (contracts §38), the pure part: English and Spanish headers matched
// to fields, each row read and checked (the asset by code, the interval, the mode, the first due
// date, the priority, the assignee by name or email, the lead days, the checklist in its
// mini-syntax), and the writes: one `pm_schedule` create per clean row. Only clean rows are
// imported; every other row carries its problems. The generator picks the schedules up as usual.
//
// The checklist column: items separated by `|`, pass/fail by default; `#unit:min:max` after an
// item makes it a number (`Heater temperature#°C:150:180`; the unit and either bound may be
// empty: `Pressure#bar::7`, `Count#:10:`); a leading `!` makes it required; a leading `@` makes it
// a photo (`!@Sealing plate`, in either order). Items get the ids `i1`, `i2`, … in order.
//
// Contracts §58.4 (wave 8): every new form starts with `#`, which a 0.13.0 file could not hold at
// the start of an item (an empty label, `item_empty`), so every file valid for 0.13.0 imports
// exactly as before. `#section Safety` is a heading, `#text What was done` a text answer,
// `#sign Technician` a signature (`!#sign …` required); `#if fail: <item>` shows the item only
// while the nearest pass/fail item above it is Fail (`#if pass:` on Pass, `#if 2 fail:` names item
// 2 of the cell); Spanish works too (`#seccion`, `#texto`, `#firma`, `#si falla:`). A row with a
// Meter column is a meter schedule (§54): a counter of the row's asset by name, Meter every, and
// optionally Meter first due and Meter lead; it ignores the calendar columns. A Procedure column
// names a procedure by title, of the row's site or for all sites. An optional Require scan column
// (contracts §96.4, §89) sets what the schedule's work orders ask for: none, start, close, both
// (or their words in English and Spanish); empty = none.

import {
  CHECKLIST_ITEMS_MAX,
  type ChecklistItem,
  PM_INTERVAL_MAX,
  PM_INTERVAL_UNITS,
  PM_LEAD_DAYS_DEFAULT,
  PM_LEAD_DAYS_MAX,
  PM_MODES,
  type PmIntervalUnit,
  type PmMode,
  PRIORITIES,
  type Priority,
  parsePayload,
  REQUIRE_SCAN,
  type RequireScan,
  UNIT_MAX,
} from "@lkup/schema";
import { autoMap, normalizeWord } from "./asset-import.ts";
import { codeKey } from "./asset-qr.ts";
import { fold, type SiteRow } from "./asset-tree.ts";
import { isBlankRow } from "./csv.ts";
import { cleanItem } from "./pm.ts";
import { parseAmount } from "./pm-meter.ts";
import { dateInZone, endOfDayMs } from "./wo-form.ts";

export const PM_IMPORT_FIELDS = [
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
  // contracts §58.4
  "meter",
  "meter_every",
  "meter_first_due",
  "meter_lead",
  "procedure",
  // contracts §96.4 (optional)
  "require_scan",
] as const;
export type PmImportField = (typeof PM_IMPORT_FIELDS)[number];

/** One entry per CSV column: the field it fills, or null (ignored). */
export type PmColumnMapping = Array<PmImportField | null>;

const HEADERS: Record<PmImportField, readonly string[]> = {
  title: ["title", "titulo", "name", "nombre", "schedule", "plan", "task", "tarea"],
  asset: [
    "asset",
    "activo",
    "asset code",
    "codigo del activo",
    "codigo",
    "code",
    "equipment",
    "equipo",
  ],
  every: ["every", "cada", "interval", "intervalo", "count", "cantidad", "frequency", "frecuencia"],
  unit: ["unit", "unidad", "interval unit", "unidad del intervalo", "period", "periodo"],
  mode: ["mode", "modo", "type", "tipo", "schedule type", "tipo de plan"],
  first_due: [
    "first due",
    "first due date",
    "primera fecha",
    "primer vencimiento",
    "primera vez",
    "start",
    "inicio",
    "due",
    "vence",
  ],
  priority: ["priority", "prioridad"],
  assignee: ["assignee", "asignado", "asignado a", "responsable", "technician", "tecnico"],
  lead_days: ["lead days", "lead", "dias de aviso", "aviso", "dias antes", "lead time"],
  checklist: ["checklist", "lista", "lista de verificacion", "items", "puntos", "pasos"],
  description: ["description", "descripcion", "notes", "notas"],
  site: ["site", "planta", "sitio", "plant"],
  meter: ["meter", "medidor", "meter name", "nombre del medidor"],
  meter_every: [
    "meter every",
    "every meter",
    "meter interval",
    "medidor cada",
    "cada medidor",
    "intervalo del medidor",
  ],
  meter_first_due: [
    "meter first due",
    "meter due",
    "first due at",
    "medidor primer vencimiento",
    "primer vencimiento del medidor",
    "vencimiento del medidor",
  ],
  meter_lead: ["meter lead", "open early by", "medidor aviso", "aviso del medidor", "abrir antes"],
  procedure: ["procedure", "procedimiento", "procedure title", "titulo del procedimiento"],
  require_scan: [
    "require scan",
    "require_scan",
    "scan",
    "scan at the machine",
    "requiere escaneo",
    "escaneo",
    "escaneo en la maquina",
  ],
};

/** Matches header cells to fields by their English or Spanish names (any case, accents). */
export function autoMapPmColumns(header: readonly string[]): PmColumnMapping {
  return autoMap(header, HEADERS);
}

const UNIT_WORDS: Record<string, PmIntervalUnit> = {
  day: "day",
  days: "day",
  d: "day",
  dia: "day",
  dias: "day",
  daily: "day",
  diario: "day",
  week: "week",
  weeks: "week",
  w: "week",
  semana: "week",
  semanas: "week",
  weekly: "week",
  semanal: "week",
  month: "month",
  months: "month",
  m: "month",
  mes: "month",
  meses: "month",
  monthly: "month",
  mensual: "month",
  year: "year",
  years: "year",
  y: "year",
  ano: "year",
  anos: "year",
  yearly: "year",
  annual: "year",
  anual: "year",
};

const MODE_WORDS: Record<string, PmMode> = {
  fixed: "fixed",
  fijo: "fixed",
  fija: "fixed",
  calendar: "fixed",
  calendario: "fixed",
  floating: "floating",
  flotante: "floating",
  "after done": "floating",
};

const PRIORITY_WORDS: Record<string, Priority> = {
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

/** Contracts §96.4: the words of the `require_scan` column (EN + ES), the codes themselves too. */
const SCAN_WORDS: Record<string, RequireScan> = {
  no: "none",
  "not required": "none",
  ninguno: "none",
  "no requerido": "none",
  "before start": "start",
  inicio: "start",
  "antes de iniciar": "start",
  done: "close",
  "before done": "close",
  cierre: "close",
  "antes de terminar": "close",
  "start and done": "both",
  "before start and done": "both",
  ambos: "both",
};

function enumValue<T extends string>(
  raw: string,
  values: readonly T[],
  words: Record<string, T>,
): T | null {
  const w = normalizeWord(raw);
  return values.find((v) => normalizeWord(v) === w) ?? words[w] ?? null;
}

/** `DD/MM/YYYY`, `MM/DD/YYYY` are ambiguous: only ISO `YYYY-MM-DD` (or `YYYY/MM/DD`) is taken. */
function isoDate(raw: string): string | null {
  const m = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})$/.exec(raw.trim());
  if (!m) return null;
  const date = `${m[1]}-${String(m[2]).padStart(2, "0")}-${String(m[3]).padStart(2, "0")}`;
  return endOfDayMs(date, "UTC") === null ? null : date;
}

export type ChecklistSpecProblem =
  | { kind: "item_empty"; index: number }
  | { kind: "item_too_long"; index: number }
  | { kind: "unit_too_long"; index: number }
  | { kind: "limit_invalid"; index: number; text: string }
  | { kind: "limits_reversed"; index: number }
  | { kind: "too_many_items" }
  // contracts §58.4: `#if` without pass or fail, or without an earlier pass/fail item to follow
  | { kind: "condition_invalid"; index: number }
  // contracts §58.4: a section is only a heading (no `!`, no `#if`)
  | { kind: "section_invalid"; index: number };

/** `#section`, `#text`, `#sign` and their Spanish words (contracts §58.4). */
const ITEM_KEYWORDS: Record<string, "section" | "text" | "signature"> = {
  section: "section",
  seccion: "section",
  text: "text",
  texto: "text",
  sign: "signature",
  signature: "signature",
  firma: "signature",
};
const IF_WORDS: ReadonlySet<string> = new Set(["if", "si"]);
const VERDICT_WORDS: Record<string, "pass" | "fail"> = {
  pass: "pass",
  pasa: "pass",
  fail: "fail",
  falla: "fail",
  fallo: "fail",
};

/** A keyword right after a leading `#`: `#section Safety` → `["section", "Safety"]`. */
function keywordOf(text: string): [string, string] | null {
  const m = /^#\s*(\p{L}+)(?:\s+([\s\S]*))?$/u.exec(text);
  return m?.[1] ? [normalizeWord(m[1]), (m[2] ?? "").trim()] : null;
}

/** `#if fail: …`, `#if 2 pass: …`, `#si falla: …`: the condition and what follows it. */
function conditionOf(
  part: string,
): { target: number | null; answer: "pass" | "fail" | null; rest: string } | null {
  const head = /^#\s*(\p{L}+)(?=[\s:]|$)/u.exec(part);
  if (!head?.[1] || !IF_WORDS.has(normalizeWord(head[1]))) return null;
  const m = /^#\s*\p{L}+\s+(?:(\d+)\s+)?(\p{L}+)\s*:([\s\S]*)$/u.exec(part);
  if (!m?.[2]) {
    const colon = part.indexOf(":");
    return { target: null, answer: null, rest: colon < 0 ? "" : part.slice(colon + 1).trim() };
  }
  return {
    target: m[1] ? Number(m[1]) : null,
    answer: VERDICT_WORDS[normalizeWord(m[2])] ?? null,
    rest: (m[3] ?? "").trim(),
  };
}

/**
 * Reads the checklist column into items (`i1`, `i2`, …). Markers: a leading `!` = required, a
 * leading `@` = photo, `#unit:min:max` after the label = a number; contracts §58.4: `#section`,
 * `#text`, `#sign` items and `#if [n] pass|fail:` conditions (the header of this file).
 */
export function parseChecklistSpec(text: string): {
  items: ChecklistItem[];
  problems: ChecklistSpecProblem[];
} {
  const items: ChecklistItem[] = [];
  const problems: ChecklistSpecProblem[] = [];
  const parts = text
    .split("|")
    .map((s) => s.trim())
    .filter((s) => s !== "");
  if (parts.length > CHECKLIST_ITEMS_MAX) problems.push({ kind: "too_many_items" });
  parts.forEach((part, i) => {
    const index = i + 1;
    const condition = conditionOf(part);
    let rest = condition ? condition.rest : part;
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
    // `#section`, `#text`, `#sign` (never after `@`: a photo's label is taken as it is)
    const keyword = photo ? null : keywordOf(rest);
    const kind = keyword ? ITEM_KEYWORDS[keyword[0]] : undefined;
    const hash = rest.indexOf("#");
    if (keyword && kind) {
      let label = keyword[1];
      while (label.startsWith("!")) {
        required = true;
        label = label.slice(1).trim();
      }
      item.kind = kind;
      item.label = label;
      if (kind === "section" && (required || condition)) {
        problems.push({ kind: "section_invalid", index });
      }
    } else if (hash >= 0 && !photo) {
      item.label = rest.slice(0, hash).trim();
      const [unit = "", minText = "", maxText = ""] = rest
        .slice(hash + 1)
        .split(":")
        .map((s) => s.trim());
      item.kind = "number";
      if (unit !== "") {
        if (unit.length > UNIT_MAX) problems.push({ kind: "unit_too_long", index });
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
    if (required && item.kind !== "section") item.required = true;
    if (condition && item.kind !== "section") {
      // the named item, else the nearest pass/fail item above: an earlier pass/fail one
      let target = condition.target;
      if (target === null) {
        for (let j = items.length - 1; j >= 0; j -= 1) {
          if (items[j]?.kind === "pass_fail") {
            target = j + 1;
            break;
          }
        }
      }
      const named = target === null ? undefined : items[target - 1];
      if (condition.answer === null || !named || named.kind !== "pass_fail") {
        problems.push({ kind: "condition_invalid", index });
      } else {
        item.show_if = { item: named.id, answer: condition.answer };
      }
    }
    if (item.label === "") problems.push({ kind: "item_empty", index });
    else if (item.label.length > 200) problems.push({ kind: "item_too_long", index });
    items.push(cleanItem(item));
  });
  return { items, problems };
}

export type PmRowProblem =
  | { kind: "title_missing" }
  | { kind: "title_too_long" }
  | { kind: "asset_missing" }
  | { kind: "asset_not_found"; code: string }
  | { kind: "interval_invalid"; value: string }
  | { kind: "unit_unknown"; value: string }
  | { kind: "mode_unknown"; value: string }
  | { kind: "first_due_missing" }
  | { kind: "first_due_invalid"; value: string }
  | { kind: "priority_unknown"; value: string }
  | { kind: "assignee_not_found"; value: string }
  | { kind: "lead_invalid"; value: string }
  | { kind: "site_unknown"; value: string }
  | { kind: "checklist"; problem: ChecklistSpecProblem }
  // contracts §58.4: the meter trigger and the procedure
  | { kind: "meter_missing" }
  | { kind: "meter_not_found"; name: string }
  | { kind: "meter_not_counter"; name: string }
  | { kind: "meter_interval_missing" }
  | { kind: "meter_interval_invalid"; value: string }
  | { kind: "meter_due_invalid"; value: string }
  | { kind: "meter_lead_invalid"; value: string }
  | { kind: "procedure_not_found"; value: string }
  // contracts §96.4
  | { kind: "scan_unknown"; value: string }
  | { kind: "invalid"; reason: string };

/** A meter schedule's trigger as the row gives it (contracts §54, §58.4). */
export interface PmRowMeter {
  /** The meter's name as typed. */
  name: string;
  /** The counter of the row's asset it names; null when there is none. */
  id: string | null;
  unit: string;
  /** "Every N": in the meter's unit, > 0; null when missing or unreadable. */
  interval: number | null;
  /** The first due value; null = the server sets it after the next reading. */
  due: number | null;
  lead: number;
}

export interface PmRowValues {
  title: string;
  asset_code: string | null;
  asset_id: string | null;
  interval_count: number;
  interval_unit: PmIntervalUnit;
  mode: PmMode;
  first_due: string | null;
  priority: Priority;
  assignee: string | null;
  assignee_id: string | null;
  lead_days: number;
  items: ChecklistItem[];
  description: string | null;
  site_id: string | null;
  /** Contracts §58.4: a meter schedule (the Meter column filled), else null. */
  meter: PmRowMeter | null;
  /** Contracts §58.4: the procedure the row names, by title; `id` null when none fits. */
  procedure: { name: string; id: string | null } | null;
  /** Contracts §96.4: the label scan its work orders ask for (`none` when the column is empty). */
  require_scan: RequireScan;
}

export interface PlannedPmRow {
  /** The row number a spreadsheet shows: the header is row 1. */
  row: number;
  values: PmRowValues;
  problems: PmRowProblem[];
}

export interface NewPmSchedule {
  row: number;
  payload: Record<string, unknown>;
}

export interface PmImportPlan {
  rows: PlannedPmRow[];
  /** The clean rows, in file order. */
  schedules: NewPmSchedule[];
}

export interface PmImportAsset {
  id: string;
  site_id: string;
  code: string | null;
  name: string;
}

export interface PmImportPerson {
  id: string;
  name: string;
  email: string | null;
  site_ids: readonly string[];
}

/** A live meter (contracts §54, §58.4). */
export interface PmImportMeter {
  id: string;
  asset_id: string;
  name: string;
  unit: string;
  kind: string;
}

/** A live, active procedure (contracts §53, §58.4): `site_id` null = for all sites. */
export interface PmImportProcedure {
  id: string;
  site_id: string | null;
  title: string;
}

export interface PmImportContext {
  /** The sites the importing person may plan on. */
  sites: readonly SiteRow[];
  /** Where rows without a site column go. */
  defaultSiteId: string;
  assets: readonly PmImportAsset[];
  people: readonly PmImportPerson[];
  /** The IANA zone of a site (due dates are the end of the day there). */
  zoneOf: (siteId: string) => string;
  /** Contracts §58.4: the live meters (for meter schedules); none = no meter row imports. */
  meters?: readonly PmImportMeter[];
  /** Contracts §58.4: the live, active procedures; none = no procedure is found. */
  procedures?: readonly PmImportProcedure[];
  /** Now (a meter schedule's ignored calendar starts today); `Date.now()` by default. */
  now?: number;
}

function cell(row: readonly string[], index: number): string {
  return (row[index] ?? "").trim();
}

function siteFor(value: string, sites: readonly SiteRow[]): string | null {
  const w = fold(value.trim());
  const byName = sites.find((s) => fold(s.name.trim()) === w);
  if (byName) return byName.id;
  const byCode = sites.find((s) => s.code && codeKey(s.code) === codeKey(value));
  return byCode?.id ?? null;
}

function readRow(
  raw: readonly string[],
  mapping: PmColumnMapping,
  ctx: PmImportContext,
): { values: PmRowValues; problems: PmRowProblem[] } {
  const get = (field: PmImportField): string => {
    const index = mapping.indexOf(field);
    return index < 0 ? "" : cell(raw, index);
  };
  const problems: PmRowProblem[] = [];
  const title = get("title");
  if (title === "") problems.push({ kind: "title_missing" });
  else if (title.length > 200) problems.push({ kind: "title_too_long" });

  const siteRaw = get("site");
  let site_id: string | null = ctx.defaultSiteId;
  if (siteRaw !== "") {
    site_id = siteFor(siteRaw, ctx.sites);
    if (!site_id) problems.push({ kind: "site_unknown", value: siteRaw });
  }

  const assetCode = get("asset");
  let asset_id: string | null = null;
  if (assetCode === "") problems.push({ kind: "asset_missing" });
  else {
    const key = codeKey(assetCode);
    const found = ctx.assets.find(
      (a) => a.code !== null && codeKey(a.code) === key && (!site_id || a.site_id === site_id),
    );
    if (found) {
      asset_id = found.id;
      if (!site_id) site_id = found.site_id;
    } else problems.push({ kind: "asset_not_found", code: assetCode });
  }

  // Contracts §58.4: a row that names a meter is a meter schedule; the calendar columns are
  // ignored (a meter schedule keeps them filled and unused, §54).
  const modeRaw = get("mode");
  const meterWord = ["meter", "medidor"].includes(normalizeWord(modeRaw));
  const meterName = get("meter");
  const meterEvery = get("meter_every");
  const meterDue = get("meter_first_due");
  const meterLead = get("meter_lead");
  let meter: PmRowMeter | null = null;
  const meterMeant = meterWord || meterEvery !== "" || meterDue !== "" || meterLead !== "";
  if (meterName === "") {
    if (meterMeant) problems.push({ kind: "meter_missing" });
  } else {
    const key = fold(meterName.trim());
    const found = asset_id
      ? (ctx.meters ?? []).find((m) => m.asset_id === asset_id && fold(m.name.trim()) === key)
      : undefined;
    meter = { name: meterName, id: null, unit: "", interval: null, due: null, lead: 0 };
    if (!found) {
      // an unknown asset is its own problem; the meter is looked up on a known one only
      if (asset_id) problems.push({ kind: "meter_not_found", name: meterName });
    } else if (found.kind !== "counter") {
      problems.push({ kind: "meter_not_counter", name: meterName });
    } else {
      meter.id = found.id;
      meter.unit = found.unit;
    }
    if (meterEvery === "") problems.push({ kind: "meter_interval_missing" });
    else {
      const interval = parseAmount(meterEvery);
      if (interval === null || interval <= 0) {
        problems.push({ kind: "meter_interval_invalid", value: meterEvery });
      } else meter.interval = interval;
    }
    if (meterDue !== "") {
      const due = parseAmount(meterDue);
      if (due === null) problems.push({ kind: "meter_due_invalid", value: meterDue });
      else meter.due = due;
    }
    if (meterLead !== "") {
      const lead = parseAmount(meterLead);
      if (lead === null || lead < 0) {
        problems.push({ kind: "meter_lead_invalid", value: meterLead });
      } else meter.lead = lead;
    }
  }
  // a row meant as a meter schedule is not judged as a calendar one
  const calendar = meter === null && !meterMeant;

  const everyRaw = calendar ? get("every") : "";
  let interval_count = 1;
  if (everyRaw !== "") {
    interval_count = /^\d+$/.test(everyRaw) ? Number(everyRaw) : Number.NaN;
    if (
      !Number.isInteger(interval_count) ||
      interval_count < 1 ||
      interval_count > PM_INTERVAL_MAX
    ) {
      problems.push({ kind: "interval_invalid", value: everyRaw });
      interval_count = 1;
    }
  }
  const unitRaw = calendar ? get("unit") : "";
  let interval_unit: PmIntervalUnit = calendar ? "month" : "year";
  if (unitRaw !== "") {
    const u = enumValue(unitRaw, PM_INTERVAL_UNITS, UNIT_WORDS);
    if (u) interval_unit = u;
    else problems.push({ kind: "unit_unknown", value: unitRaw });
  }
  let mode: PmMode = "fixed";
  if (calendar && modeRaw !== "" && !meterWord) {
    const m = enumValue(modeRaw, PM_MODES, MODE_WORDS);
    if (m) mode = m;
    else problems.push({ kind: "mode_unknown", value: modeRaw });
  }
  const dueRaw = calendar ? get("first_due") : "";
  let first_due: string | null = null;
  if (!calendar) {
    // a meter schedule's calendar is ignored: it starts today
  } else if (dueRaw === "") problems.push({ kind: "first_due_missing" });
  else {
    first_due = isoDate(dueRaw);
    if (first_due === null) problems.push({ kind: "first_due_invalid", value: dueRaw });
  }
  const priorityRaw = get("priority");
  let priority: Priority = "medium";
  if (priorityRaw !== "") {
    const p = enumValue(priorityRaw, PRIORITIES, PRIORITY_WORDS);
    if (p) priority = p;
    else problems.push({ kind: "priority_unknown", value: priorityRaw });
  }
  const assigneeRaw = get("assignee");
  let assignee_id: string | null = null;
  if (assigneeRaw !== "") {
    const w = fold(assigneeRaw);
    const found = ctx.people.find(
      (p) =>
        (fold(p.name) === w || (p.email !== null && p.email.toLowerCase() === w)) &&
        (!site_id || p.site_ids.includes(site_id)),
    );
    if (found) assignee_id = found.id;
    else problems.push({ kind: "assignee_not_found", value: assigneeRaw });
  }
  const leadRaw = calendar ? get("lead_days") : "";
  let lead_days = PM_LEAD_DAYS_DEFAULT;
  if (leadRaw !== "") {
    lead_days = /^\d+$/.test(leadRaw) ? Number(leadRaw) : Number.NaN;
    if (!Number.isInteger(lead_days) || lead_days < 0 || lead_days > PM_LEAD_DAYS_MAX) {
      problems.push({ kind: "lead_invalid", value: leadRaw });
      lead_days = PM_LEAD_DAYS_DEFAULT;
    }
  }
  const spec = parseChecklistSpec(get("checklist"));
  for (const problem of spec.problems) problems.push({ kind: "checklist", problem });
  const description = get("description");
  // Contracts §58.4: a procedure by title, the row's site's before one for all sites
  const procedureRaw = get("procedure");
  let procedure: PmRowValues["procedure"] = null;
  if (procedureRaw !== "") {
    const key = fold(procedureRaw.trim());
    const fits = (ctx.procedures ?? []).filter(
      (p) => fold(p.title.trim()) === key && (p.site_id === null || p.site_id === site_id),
    );
    const found = fits.find((p) => p.site_id !== null) ?? fits[0];
    procedure = { name: procedureRaw, id: found?.id ?? null };
    if (!found) problems.push({ kind: "procedure_not_found", value: procedureRaw });
  }
  // Contracts §96.4: an optional column; empty = none
  const scanRaw = get("require_scan");
  let require_scan: RequireScan = "none";
  if (scanRaw !== "") {
    const r = enumValue(scanRaw, REQUIRE_SCAN, SCAN_WORDS);
    if (r) require_scan = r;
    else problems.push({ kind: "scan_unknown", value: scanRaw });
  }
  return {
    values: {
      title,
      asset_code: assetCode === "" ? null : assetCode,
      asset_id,
      interval_count,
      interval_unit,
      mode,
      first_due,
      priority,
      assignee: assigneeRaw === "" ? null : assigneeRaw,
      assignee_id,
      lead_days,
      items: spec.items,
      description: description === "" ? null : description,
      site_id,
      meter,
      procedure,
      require_scan,
    },
    problems,
  };
}

/**
 * The `pm_schedule` create payload of a clean row. A meter schedule (contracts §54, §58.4) keeps
 * the calendar fields filled and ignored — every 1 year from the end of today, as the form writes
 * them — and carries the meter, the interval, the lead and the first due value when given.
 */
export function pmPayloadOf(
  v: PmRowValues,
  zone: string,
  now: number = Date.now(),
): Record<string, unknown> {
  const meter = v.meter;
  const payload: Record<string, unknown> = {
    site_id: v.site_id,
    asset_id: v.asset_id,
    title: v.title,
    priority: v.priority,
    interval_count: meter ? 1 : v.interval_count,
    interval_unit: meter ? "year" : v.interval_unit,
    mode: meter ? "meter" : v.mode,
    start_at: meter
      ? endOfDayMs(dateInZone(now, zone), zone)
      : v.first_due === null
        ? 0
        : endOfDayMs(v.first_due, zone),
    lead_days: v.lead_days,
    active: true,
  };
  if (meter) {
    payload.meter_id = meter.id;
    payload.meter_interval = meter.interval;
    payload.meter_lead = meter.lead;
    if (meter.due !== null) payload.meter_due = meter.due;
  }
  if (v.assignee_id) payload.assignee_id = v.assignee_id;
  if (v.description) payload.description = v.description;
  if (v.items.length > 0) payload.checklist = { version: 1, items: v.items };
  if (v.procedure?.id) payload.procedure_id = v.procedure.id;
  // as the PM form writes it: only a scan that is asked for
  if (v.require_scan !== "none") payload.require_scan = v.require_scan;
  return payload;
}

/**
 * Plans an import: `rows` are the parsed CSV records with the header first, `mapping` says which
 * column fills which field. Blank rows are skipped. The plan lists every data row with its
 * problems and the clean rows as `pm_schedule` create payloads.
 */
export function planPmImport(
  rows: readonly (readonly string[])[],
  mapping: PmColumnMapping,
  ctx: PmImportContext,
): PmImportPlan {
  const planned: PlannedPmRow[] = [];
  rows.forEach((raw, index) => {
    if (index === 0 || isBlankRow(raw)) return;
    const { values, problems } = readRow(raw, mapping, ctx);
    planned.push({ row: index + 1, values, problems });
  });
  const schedules: NewPmSchedule[] = [];
  for (const p of planned) {
    if (p.problems.length > 0 || !p.values.site_id) continue;
    const payload = pmPayloadOf(p.values, ctx.zoneOf(p.values.site_id), ctx.now);
    // The payload must pass the schema the server checks (a last guard; normally silent).
    const check = parsePayload("pm_schedule", "create", {
      id: "00000000000000000000000000",
      created_at: 0,
      updated_at: 0,
      ...payload,
    });
    if (!check.ok) {
      p.problems.push({ kind: "invalid", reason: check.reason });
      continue;
    }
    schedules.push({ row: p.row, payload });
  }
  return { rows: planned, schedules };
}

/** One write of the import, in the shape `useSync().write` takes. */
export interface PmImportWrite {
  entity: "pm_schedule";
  entity_id: string;
  kind: "create";
  payload: Record<string, unknown>;
}

export function pmImportWrites(plan: PmImportPlan, newId: () => string): PmImportWrite[] {
  return plan.schedules.map((s) => ({
    entity: "pm_schedule",
    entity_id: newId(),
    kind: "create",
    payload: s.payload,
  }));
}
