// `/downtime/import` (contracts §143): the plant's downtime history from a spreadsheet — one row
// per stop with the machine, when it started and when it ended (or how long it lasted), why, a
// note and the work order that fixed it. Pure: the header matched to fields (EN + ES), each row
// read and checked against the plant (its machines, reasons, work orders and the stops already
// recorded), then the plan's writes. Dates as the work order import reads them (§82): `YYYY-MM-DD`
// (the start of that day; the end of it for `ended`) or `YYYY-MM-DD HH:MM[:SS]`, in the site's
// zone. A stop without an end is ongoing — one per machine, and none where the machine is already
// down. Contracts §71: the update mode finds a stop by its machine and start; the start itself is
// never changed by an import.

import {
  DEFAULT_DOWNTIME_REASON,
  DOWNTIME_NOTE_MAX,
  DOWNTIME_REASON_LABEL_MAX,
  DOWNTIME_REASONS,
  type DowntimeReason,
} from "@lkup/schema";
import { autoMap, normalizeWord } from "./asset-import.ts";
import { isBlankRow } from "./csv.ts";
import type { FieldChange, ImportMode, RowAction } from "./import-upsert.ts";
import { readWhen, sameWhen, type WhenCell } from "./wo-import.ts";

export const DOWNTIME_IMPORT_FIELDS = [
  "asset",
  "started",
  "ended",
  "minutes",
  "hours",
  "reason",
  "note",
  "work_order",
  "site",
] as const;
export type DowntimeImportField = (typeof DOWNTIME_IMPORT_FIELDS)[number];
/** One entry per column: the field it fills, or null (ignored). */
export type DowntimeColumnMapping = Array<DowntimeImportField | null>;

const HEADERS: Record<DowntimeImportField, readonly string[]> = {
  asset: [
    "asset",
    "asset code",
    "machine",
    "equipment",
    "code",
    "activo",
    "codigo del activo",
    "codigo",
    "maquina",
    "equipo",
  ],
  started: [
    "started",
    "start",
    "started at",
    "start time",
    "from",
    "down since",
    "stopped",
    "stopped at",
    "inicio",
    "desde",
    "comienzo",
    "parada",
    "paro",
  ],
  ended: [
    "ended",
    "end",
    "ended at",
    "end time",
    "to",
    "until",
    "running again",
    "restarted",
    "fin",
    "hasta",
    "termino",
    "reinicio",
  ],
  minutes: [
    "minutes",
    "duration",
    "duration minutes",
    "minutes down",
    "downtime minutes",
    "min",
    "minutos",
    "duracion",
  ],
  hours: ["hours", "hours down", "downtime hours", "duration hours", "horas"],
  reason: ["reason", "cause", "why", "motivo", "causa", "razon"],
  note: [
    "note",
    "notes",
    "comment",
    "comments",
    "description",
    "details",
    "nota",
    "notas",
    "comentario",
    "descripcion",
  ],
  work_order: [
    "work order",
    "wo",
    "work order ref",
    "external ref",
    "orden",
    "orden de trabajo",
    "ot",
  ],
  site: ["site", "planta", "sitio", "plant"],
};

/** Matches header cells to fields by their English or Spanish names (any case, accents or punctuation). */
export function autoMapDowntimeColumns(header: readonly string[]): DowntimeColumnMapping {
  return autoMap(header, HEADERS);
}

/** The words of the built-in reasons (EN + ES), besides the codes themselves. */
const REASON_WORDS: Record<string, DowntimeReason> = {
  "not specified": "unspecified",
  unspecified: "unspecified",
  unknown: "unspecified",
  "sin especificar": "unspecified",
  desconocido: "unspecified",
  desconocida: "unspecified",
  breakdown: "breakdown",
  failure: "breakdown",
  fault: "breakdown",
  unplanned: "breakdown",
  averia: "breakdown",
  falla: "breakdown",
  fallo: "breakdown",
  planned: "planned",
  "planned stop": "planned",
  maintenance: "planned",
  planificado: "planned",
  planificada: "planned",
  "parada planificada": "planned",
  mantenimiento: "planned",
  changeover: "changeover",
  "change over": "changeover",
  setup: "changeover",
  cambio: "changeover",
  "cambio de formato": "changeover",
  ajuste: "changeover",
  "no operator": "no_operator",
  "sin operador": "no_operator",
  "no material": "no_material",
  "sin material": "no_material",
  "operator error": "operator_error",
  operator: "operator_error",
  "error del operador": "operator_error",
  "error de operador": "operator_error",
  "bad material": "bad_material",
  "defective material": "bad_material",
  "material defectuoso": "bad_material",
  "mal material": "bad_material",
  other: "other",
  otro: "other",
  otra: "other",
};

function builtinReason(raw: string): DowntimeReason | null {
  const w = normalizeWord(raw);
  const direct = DOWNTIME_REASONS.find((r) => normalizeWord(r) === w);
  return direct ?? REASON_WORDS[w] ?? null;
}

export interface DowntimeAssetRef {
  id: string;
  site_id: string;
  code: string | null;
  name: string;
}

export interface DowntimeReasonDefRef {
  id: string;
  /** Null = the whole organization. */
  site_id: string | null;
  label: string;
}

export interface DowntimeWorkOrderRef {
  id: string;
  site_id: string;
  number: string | null;
  external_ref: string | null;
}

/** A stop of the replica the plan compares with (deleted ones are left out). */
export interface ExistingDowntime {
  id: string;
  site_id: string;
  asset_id: string;
  started_at: number;
  ended_at: number | null;
  reason: string;
  reason_def_id: string | null;
  note: string | null;
  work_order_id: string | null;
}

export interface DowntimeImportContext {
  /** The sites the actor may write (contracts §68.2). */
  sites: readonly { id: string; name: string }[];
  defaultSiteId: string;
  /** Every site, for the `site` column (name or code). */
  knownSites: readonly { id: string; name: string; code?: string | null }[];
  assets: readonly DowntimeAssetRef[];
  /** The live configurable reasons (contracts §86.1). */
  reasonDefs: readonly DowntimeReasonDefRef[];
  workOrders: readonly DowntimeWorkOrderRef[];
  events: readonly ExistingDowntime[];
  /** The IANA zone of each site. */
  zones: ReadonlyMap<string, string>;
  mode?: ImportMode;
  now?: number;
}

/** An existing reason, or one the import creates (by its site and folded label). */
export type DowntimeReasonRef = { id: string } | { key: string };

export interface DowntimeRowValues {
  site_id: string | null;
  asset_id: string | null;
  asset_text: string;
  started: WhenCell | null;
  ended: WhenCell | null;
  reason: DowntimeReason;
  reason_def: DowntimeReasonRef | null;
  /** The reason as the file names it, for the preview. */
  reason_text: string;
  note: string | null;
  work_order_id: string | null;
  work_order_text: string;
}

export type DowntimeRowProblem =
  | { kind: "asset_missing" }
  | { kind: "asset_not_found"; value: string }
  | { kind: "started_missing" }
  | { kind: "date_invalid"; field: "started" | "ended"; value: string }
  | { kind: "date_in_future"; field: "started" | "ended" }
  | { kind: "end_before_start" }
  | { kind: "duration_invalid"; value: string }
  | { kind: "too_long"; field: "note" | "reason" }
  | { kind: "unknown_value"; field: "site"; value: string }
  | { kind: "work_order_not_found"; value: string }
  /** An open stop for a machine that is already down (in the plant, or earlier in the file). */
  | { kind: "already_down"; asset: string }
  | { kind: "duplicate_in_file"; rows: number[] }
  /** Contracts §71: the report mode and a stop of the same machine at the same start. */
  | { kind: "exists" }
  | { kind: "not_allowed"; site: string };

export type DowntimeChangeField = "ended" | "reason" | "note" | "work_order";

export interface PlannedDowntimeRow {
  /** The row number a spreadsheet shows: the header is row 1. */
  row: number;
  values: DowntimeRowValues;
  problems: DowntimeRowProblem[];
  /** Contracts §71.3: New / Update / Unchanged / Problem. */
  action: RowAction;
  changes: FieldChange<DowntimeChangeField>[];
  /** The stop an update row changes. */
  existing_id?: string;
}

export interface NewDowntimeReasonDef {
  key: string;
  site_id: string;
  label: string;
}

export interface NewDowntimeEvent {
  site_id: string;
  asset_id: string;
  started_at: number;
  ended_at: number | null;
  reason: DowntimeReason;
  reason_def: DowntimeReasonRef | null;
  note: string | null;
  work_order_id: string | null;
}

export interface DowntimeUpdate {
  id: string;
  ended_at?: number | null;
  reason?: DowntimeReason;
  reason_def?: DowntimeReasonRef | null;
  note?: string | null;
  work_order_id?: string | null;
}

export interface DowntimeImportPlan {
  rows: PlannedDowntimeRow[];
  reasonDefs: NewDowntimeReasonDef[];
  creates: NewDowntimeEvent[];
  updates: DowntimeUpdate[];
}

function cell(
  raw: readonly string[],
  mapping: DowntimeColumnMapping,
  field: DowntimeImportField,
): string {
  const i = mapping.indexOf(field);
  return i < 0 ? "" : (raw[i] ?? "").trim();
}

function reasonKey(siteId: string, label: string): string {
  return `${siteId}|${normalizeWord(label)}`;
}

function sameRef(a: DowntimeReasonRef | null, b: DowntimeReasonRef | null): boolean {
  if (a === null || b === null) return a === b;
  if ("id" in a && "id" in b) return a.id === b.id;
  if ("key" in a && "key" in b) return a.key === b.key;
  return false;
}

/** Reads a number cell (a decimal comma too). */
function readNumber(raw: string): number | null {
  const text = raw.trim().replace(/\s/g, "").replace(",", ".");
  if (text === "" || !/^\d+(\.\d+)?$/.test(text)) return null;
  const n = Number(text);
  return Number.isFinite(n) ? n : null;
}

/** The plan of an import: every row read and checked, the stops to create or update, the reasons to add. */
export function planDowntimeImport(
  rows: readonly (readonly string[])[],
  mapping: DowntimeColumnMapping,
  ctx: DowntimeImportContext,
): DowntimeImportPlan {
  const mode = ctx.mode ?? "report";
  const now = ctx.now ?? Date.now();
  const writable = new Set(ctx.sites.map((s) => s.id));
  const newDefs = new Map<string, NewDowntimeReasonDef>();
  const planned: PlannedDowntimeRow[] = [];
  /** Machines already down in the plant: asset id → the open stop's id. */
  const openInPlant = new Map<string, string>();
  for (const e of ctx.events) if (e.ended_at === null) openInPlant.set(e.asset_id, e.id);
  const openInFile = new Set<string>();
  const seen = new Map<string, number[]>();

  rows.forEach((raw, index) => {
    if (index === 0 || isBlankRow(raw)) return;
    const row = index + 1;
    const problems: DowntimeRowProblem[] = [];
    const values: DowntimeRowValues = {
      site_id: null,
      asset_id: null,
      asset_text: cell(raw, mapping, "asset"),
      started: null,
      ended: null,
      // An empty cell is a stop nobody gave a reason (contracts §144).
      reason: DEFAULT_DOWNTIME_REASON,
      reason_def: null,
      reason_text: cell(raw, mapping, "reason"),
      note: null,
      work_order_id: null,
      work_order_text: cell(raw, mapping, "work_order"),
    };

    // The site: named, else the one chosen on the page.
    const siteText = cell(raw, mapping, "site");
    let siteId = ctx.defaultSiteId;
    if (siteText !== "") {
      const w = normalizeWord(siteText);
      const found = ctx.knownSites.find(
        (s) => normalizeWord(s.name) === w || (s.code ? normalizeWord(s.code) === w : false),
      );
      if (!found) problems.push({ kind: "unknown_value", field: "site", value: siteText });
      else if (!writable.has(found.id)) problems.push({ kind: "not_allowed", site: found.name });
      else siteId = found.id;
    }
    values.site_id = siteId;
    const zone = ctx.zones.get(siteId) ?? "UTC";

    // The machine, by code first, then by name, on the row's site.
    if (values.asset_text === "") problems.push({ kind: "asset_missing" });
    else {
      const w = normalizeWord(values.asset_text);
      const onSite = ctx.assets.filter((a) => a.site_id === siteId);
      const asset =
        onSite.find((a) => a.code !== null && normalizeWord(a.code) === w) ??
        onSite.find((a) => normalizeWord(a.name) === w);
      if (!asset) problems.push({ kind: "asset_not_found", value: values.asset_text });
      else values.asset_id = asset.id;
    }

    // When it stopped and when it ran again.
    const startedText = cell(raw, mapping, "started");
    if (startedText === "") problems.push({ kind: "started_missing" });
    else {
      const started = readWhen(startedText, zone);
      if (!started) problems.push({ kind: "date_invalid", field: "started", value: startedText });
      else if (started.ms > now) problems.push({ kind: "date_in_future", field: "started" });
      else values.started = started;
    }
    const endedText = cell(raw, mapping, "ended");
    if (endedText !== "") {
      const ended = readWhen(endedText, zone, true);
      if (!ended) problems.push({ kind: "date_invalid", field: "ended", value: endedText });
      else values.ended = ended;
    } else {
      const minutesText = cell(raw, mapping, "minutes");
      const hoursText = cell(raw, mapping, "hours");
      const durationText = minutesText !== "" ? minutesText : hoursText;
      if (durationText !== "") {
        const n = readNumber(durationText);
        if (n === null) problems.push({ kind: "duration_invalid", value: durationText });
        else if (values.started) {
          const ms = Math.round(n * (minutesText !== "" ? 60_000 : 3_600_000));
          values.ended = { ms: values.started.ms + ms, dayOnly: false };
        }
      }
    }
    if (values.started && values.ended) {
      if (values.ended.ms < values.started.ms) problems.push({ kind: "end_before_start" });
      else if (values.ended.ms > now) problems.push({ kind: "date_in_future", field: "ended" });
    }

    // The reason: a built-in word, an existing reason of the site or the organization, or a new one.
    if (values.reason_text !== "") {
      const builtin = builtinReason(values.reason_text);
      if (builtin) values.reason = builtin;
      else if (values.reason_text.length > DOWNTIME_REASON_LABEL_MAX) {
        problems.push({ kind: "too_long", field: "reason" });
      } else {
        const w = normalizeWord(values.reason_text);
        const def = ctx.reasonDefs.find(
          (d) => (d.site_id === null || d.site_id === siteId) && normalizeWord(d.label) === w,
        );
        values.reason = "other";
        if (def) values.reason_def = { id: def.id };
        else {
          const key = reasonKey(siteId, values.reason_text);
          if (!newDefs.has(key))
            newDefs.set(key, { key, site_id: siteId, label: values.reason_text });
          values.reason_def = { key };
        }
      }
    }

    const note = cell(raw, mapping, "note");
    if (note.length > DOWNTIME_NOTE_MAX) problems.push({ kind: "too_long", field: "note" });
    else values.note = note === "" ? null : note;

    if (values.work_order_text !== "") {
      const w = normalizeWord(values.work_order_text);
      const wo = ctx.workOrders.find(
        (o) =>
          o.site_id === siteId &&
          ((o.external_ref !== null && normalizeWord(o.external_ref) === w) ||
            (o.number !== null && normalizeWord(o.number) === w)),
      );
      if (!wo) problems.push({ kind: "work_order_not_found", value: values.work_order_text });
      else values.work_order_id = wo.id;
    }

    // The same machine at the same start, earlier in the file.
    if (values.asset_id && values.started) {
      const key = `${values.asset_id}|${values.started.ms}`;
      seen.set(key, [...(seen.get(key) ?? []), row]);
    }

    planned.push({ row, values, problems, action: "problem", changes: [] });
  });

  // Duplicates in the file, then each row against the plant.
  for (const r of planned) {
    const v = r.values;
    if (v.asset_id && v.started) {
      const rows = seen.get(`${v.asset_id}|${v.started.ms}`) ?? [];
      if (rows.length > 1) r.problems.push({ kind: "duplicate_in_file", rows });
    }
  }

  const creates: NewDowntimeEvent[] = [];
  const updates: DowntimeUpdate[] = [];
  const usedDefs = new Set<string>();
  for (const r of planned) {
    const v = r.values;
    if (r.problems.length === 0 && v.asset_id && v.started && v.site_id) {
      const zone = ctx.zones.get(v.site_id) ?? "UTC";
      const started = v.started;
      const existing = ctx.events.find(
        (e) =>
          e.site_id === v.site_id &&
          e.asset_id === v.asset_id &&
          sameWhen(e.started_at, started, zone),
      );
      if (existing && mode === "report") r.problems.push({ kind: "exists" });
      else if (existing) {
        const changes: FieldChange<DowntimeChangeField>[] = [];
        const update: DowntimeUpdate = { id: existing.id };
        const endedMs = v.ended?.ms ?? null;
        if (
          endedMs !== existing.ended_at &&
          !(v.ended && sameWhen(existing.ended_at, v.ended, zone))
        ) {
          changes.push({
            field: "ended",
            from: existing.ended_at === null ? "" : String(existing.ended_at),
            to: endedMs === null ? "" : String(endedMs),
          });
          update.ended_at = endedMs;
        }
        const existingRef: DowntimeReasonRef | null = existing.reason_def_id
          ? { id: existing.reason_def_id }
          : null;
        if (
          v.reason_text !== "" &&
          (existing.reason !== v.reason || !sameRef(existingRef, v.reason_def))
        ) {
          changes.push({ field: "reason", from: existing.reason, to: v.reason_text });
          update.reason = v.reason;
          update.reason_def = v.reason_def;
        }
        if (v.note !== null && v.note !== existing.note) {
          changes.push({ field: "note", from: existing.note ?? "", to: v.note });
          update.note = v.note;
        }
        if (v.work_order_id !== null && v.work_order_id !== existing.work_order_id) {
          changes.push({
            field: "work_order",
            from: existing.work_order_id ?? "",
            to: v.work_order_text,
          });
          update.work_order_id = v.work_order_id;
        }
        r.existing_id = existing.id;
        r.changes = changes;
        r.action = changes.length ? "update" : "unchanged";
        if (changes.length) {
          updates.push(update);
          if (v.reason_def && "key" in v.reason_def && update.reason_def)
            usedDefs.add(v.reason_def.key);
        }
        continue;
      } else if (v.ended === null) {
        // An open stop: one per machine, none where the machine is already down.
        if (openInPlant.has(v.asset_id) || openInFile.has(v.asset_id)) {
          r.problems.push({ kind: "already_down", asset: v.asset_text });
        } else openInFile.add(v.asset_id);
      }
    }
    if (r.problems.length) {
      r.action = "problem";
      continue;
    }
    if (!v.asset_id || !v.started || !v.site_id) {
      r.action = "problem";
      continue;
    }
    r.action = "new";
    if (v.reason_def && "key" in v.reason_def) usedDefs.add(v.reason_def.key);
    creates.push({
      site_id: v.site_id,
      asset_id: v.asset_id,
      started_at: v.started.ms,
      ended_at: v.ended?.ms ?? null,
      reason: v.reason,
      reason_def: v.reason_def,
      note: v.note,
      work_order_id: v.work_order_id,
    });
  }
  return {
    rows: planned,
    reasonDefs: [...newDefs.values()].filter((d) => usedDefs.has(d.key)),
    creates,
    updates,
  };
}

export interface DowntimeImportWrite {
  entity: "downtime_reason_def" | "downtime_event";
  entity_id: string;
  kind: "create" | "update";
  payload: Record<string, unknown>;
}

/** The writes of a plan in order: the new reasons, then every stop, then the updates. */
export function downtimeImportWrites(
  plan: DowntimeImportPlan,
  newId: () => string,
): DowntimeImportWrite[] {
  const writes: DowntimeImportWrite[] = [];
  const defIds = new Map<string, string>();
  for (const d of plan.reasonDefs) {
    const id = newId();
    defIds.set(d.key, id);
    writes.push({
      entity: "downtime_reason_def",
      entity_id: id,
      kind: "create",
      payload: { site_id: d.site_id, label: d.label, planned: false },
    });
  }
  const defId = (ref: DowntimeReasonRef | null | undefined): string | null =>
    !ref ? null : "id" in ref ? ref.id : (defIds.get(ref.key) ?? null);
  for (const c of plan.creates) {
    const payload: Record<string, unknown> = {
      site_id: c.site_id,
      asset_id: c.asset_id,
      started_at: c.started_at,
      ended_at: c.ended_at,
      reason: c.reason,
    };
    const def = defId(c.reason_def);
    if (def) payload.reason_def_id = def;
    if (c.note !== null) payload.note = c.note;
    if (c.work_order_id !== null) payload.work_order_id = c.work_order_id;
    writes.push({ entity: "downtime_event", entity_id: newId(), kind: "create", payload });
  }
  for (const u of plan.updates) {
    const payload: Record<string, unknown> = {};
    if ("ended_at" in u) payload.ended_at = u.ended_at;
    if (u.reason !== undefined) {
      payload.reason = u.reason;
      payload.reason_def_id = defId(u.reason_def);
    }
    if (u.note !== undefined) payload.note = u.note;
    if (u.work_order_id !== undefined) payload.work_order_id = u.work_order_id;
    writes.push({ entity: "downtime_event", entity_id: u.id, kind: "update", payload });
  }
  return writes;
}
