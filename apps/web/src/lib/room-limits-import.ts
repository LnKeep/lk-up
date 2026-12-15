// CSV import of storeroom limits (plan 6.1 П3; contracts §109.6), the pure part: English and
// Spanish headers matched to fields; the part by its code (the row's site first, then the
// organization's shared parts); the site by name or code (empty = the part's site; an org-wide part
// needs one); the storeroom by code or name among the site's live storerooms; and the §71 upsert: a
// row naming an existing live `part_storeroom_limits` row of that part and storeroom updates the
// non-empty cells that differ, any other creates one. An empty cell keeps what is stored (clearing
// is the part page's Clear). The maximum never below the minimum once merged with what is stored;
// whole numbers for a count unit; a manager at the site. Two rows for one part and storeroom keep
// both out. `part-storeroom-limits.csv` of Settings → Export imports back without a change.

import { isCountUnit } from "@lkup/schema";
import { autoMap } from "./asset-import.ts";
import { fold, type SiteRow } from "./asset-tree.ts";
import { isBlankRow } from "./csv.ts";
import type { RowAction } from "./import-upsert.ts";
import type { PartRoomLimitsRow, StoreroomRow } from "./parts.tsx";
import { readAmount } from "./vendor-parts.ts";

export const ROOM_LIMITS_IMPORT_FIELDS = [
  "part_code",
  "part",
  "site",
  "storeroom",
  "min_qty",
  "max_qty",
] as const;
export type RoomLimitsImportField = (typeof ROOM_LIMITS_IMPORT_FIELDS)[number];

const HEADERS: Record<RoomLimitsImportField, readonly string[]> = {
  part_code: ["part code", "part_code", "codigo de pieza", "codigo", "code", "part no"],
  part: ["part", "pieza", "part name", "nombre de pieza"],
  site: ["site", "sitio", "planta", "plant"],
  storeroom: ["storeroom", "almacen", "store room", "stores", "crib", "storeroom code"],
  min_qty: ["min qty", "min_qty", "minimum", "min", "minimo"],
  max_qty: ["max qty", "max_qty", "maximum", "max", "maximo"],
};

export function autoMapRoomLimitsColumns(
  header: readonly string[],
): Array<RoomLimitsImportField | null> {
  return autoMap(header, HEADERS);
}

export type RoomLimitsRowProblem =
  | { kind: "part_missing" }
  | { kind: "part_not_found"; value: string }
  | { kind: "part_ambiguous"; value: string }
  | { kind: "unknown_site"; value: string }
  | { kind: "site_missing" }
  | { kind: "out_of_scope" }
  | { kind: "storeroom_missing" }
  | { kind: "storeroom_not_found"; value: string }
  | { kind: "not_allowed" }
  | { kind: "invalid"; field: "min_qty" | "max_qty" }
  | { kind: "not_whole"; field: "min_qty" | "max_qty"; unit: string }
  | { kind: "max_below_min" }
  | { kind: "no_limits" }
  | { kind: "duplicate_row"; rows: number[] };

export interface RoomLimitsImportPart {
  id: string;
  site_id: string | null;
  code: string | null;
  unit: string;
  deleted?: boolean;
}

export interface PlannedRoomLimitsWrite {
  kind: "create" | "update";
  /** Null for a create (the runner gives it an id). */
  entity_id: string | null;
  payload: Record<string, unknown>;
}

export interface PlannedRoomLimitsRow {
  /** The row number a spreadsheet shows: the header is row 1. */
  row: number;
  part_code: string;
  storeroom: string;
  site_id: string | null;
  action: RowAction;
  problems: RoomLimitsRowProblem[];
  changes: string[];
  writes: PlannedRoomLimitsWrite[];
}

export interface RoomLimitsImportContext {
  parts: readonly RoomLimitsImportPart[];
  /** Every storeroom of the device (removed ones are skipped). */
  storerooms: readonly StoreroomRow[];
  limits: readonly PartRoomLimitsRow[];
  /** The sites the person sees (names and codes for the `site` column). */
  sites: readonly SiteRow[];
  /** Whether the person may write limits at the site (a manager there). */
  mayWrite: (siteId: string) => boolean;
}

/** A cell as the person meant it: trimmed, without the export's formula guard `'`. */
function cell(row: readonly string[], index: number): string {
  const v = index < 0 ? "" : (row[index] ?? "").trim();
  return /^'[=+\-@]/.test(v) ? v.slice(1) : v;
}

const codeKey = (c: string) => c.trim().toLowerCase();

function findSite(value: string, sites: readonly SiteRow[]): SiteRow | undefined {
  return sites.find(
    (s) => fold(s.name.trim()) === fold(value) || (s.code !== null && fold(s.code) === fold(value)),
  );
}

/** The part a row names by code: the site's own first, then a shared one. */
function findPart(
  code: string,
  siteId: string | null,
  parts: readonly RoomLimitsImportPart[],
): RoomLimitsImportPart | "not_found" | "ambiguous" | "out_of_scope" {
  const live = parts.filter(
    (p) => !p.deleted && p.code !== null && codeKey(p.code) === codeKey(code),
  );
  const shared = live.find((p) => p.site_id === null);
  if (siteId !== null) {
    return (
      live.find((p) => p.site_id === siteId) ??
      shared ??
      (live.length > 0 ? "out_of_scope" : "not_found")
    );
  }
  if (live.length === 1) return live[0] as RoomLimitsImportPart;
  if (live.length === 0) return "not_found";
  return live.every((p) => p.site_id === null) ? (shared as RoomLimitsImportPart) : "ambiguous";
}

/** Plans an import: `rows` are the parsed CSV records with the header first. */
export function planRoomLimitsImport(
  rows: readonly (readonly string[])[],
  mapping: ReadonlyArray<RoomLimitsImportField | null>,
  ctx: RoomLimitsImportContext,
): PlannedRoomLimitsRow[] {
  const at = (field: RoomLimitsImportField) => mapping.indexOf(field);
  const planned: PlannedRoomLimitsRow[] = [];
  const byKey = new Map<string, PlannedRoomLimitsRow[]>();
  rows.forEach((raw, index) => {
    if (index === 0 || isBlankRow(raw)) return;
    const code = cell(raw, at("part_code"));
    const roomText = cell(raw, at("storeroom"));
    const p: PlannedRoomLimitsRow = {
      row: index + 1,
      part_code: code,
      storeroom: roomText,
      site_id: null,
      action: "problem",
      problems: [],
      changes: [],
      writes: [],
    };
    planned.push(p);
    if (code === "") p.problems.push({ kind: "part_missing" });
    if (roomText === "") p.problems.push({ kind: "storeroom_missing" });
    const siteText = cell(raw, at("site"));
    const named = siteText === "" ? undefined : findSite(siteText, ctx.sites);
    if (siteText !== "" && !named) p.problems.push({ kind: "unknown_site", value: siteText });
    if (p.problems.length > 0) return;
    const part = findPart(code, named?.id ?? null, ctx.parts);
    if (part === "out_of_scope") {
      p.problems.push({ kind: "out_of_scope" });
      return;
    }
    if (part === "not_found" || part === "ambiguous") {
      p.problems.push({
        kind: part === "not_found" ? "part_not_found" : "part_ambiguous",
        value: code,
      });
      return;
    }
    const siteId = named?.id ?? part.site_id;
    if (siteId === null) {
      p.problems.push({ kind: "site_missing" });
      return;
    }
    p.site_id = siteId;
    if (part.site_id !== null && part.site_id !== siteId) {
      p.problems.push({ kind: "out_of_scope" });
      return;
    }
    const rooms = ctx.storerooms.filter((r) => r.site_id === siteId && !r.deleted);
    const room =
      rooms.find((r) => r.code !== null && fold(r.code) === fold(roomText)) ??
      rooms.find((r) => fold(r.name.trim()) === fold(roomText));
    if (!room) {
      p.problems.push({ kind: "storeroom_not_found", value: roomText });
      return;
    }
    if (!ctx.mayWrite(siteId)) {
      p.problems.push({ kind: "not_allowed" });
      return;
    }
    const values: { min_qty?: number; max_qty?: number } = {};
    for (const field of ["min_qty", "max_qty"] as const) {
      const v = readAmount(cell(raw, at(field)));
      if (v === "bad" || (v !== null && v < 0)) p.problems.push({ kind: "invalid", field });
      else if (v !== null && isCountUnit(part.unit) && !Number.isInteger(v))
        p.problems.push({ kind: "not_whole", field, unit: part.unit });
      else if (v !== null) values[field] = v;
    }
    if (p.problems.length > 0) return;
    const key = `${part.id}\u0000${room.id}`;
    const keep = () => byKey.set(key, [...(byKey.get(key) ?? []), p]);
    const existing = ctx.limits.find((l) => l.part_id === part.id && l.storeroom_id === room.id);
    const min = values.min_qty ?? existing?.min_qty ?? null;
    const max = values.max_qty ?? existing?.max_qty ?? null;
    if (min !== null && max !== null && max < min) {
      p.problems.push({ kind: "max_below_min" });
      return;
    }
    if (existing) {
      const patch: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(values)) {
        if ((existing[k as "min_qty" | "max_qty"] ?? null) !== v) {
          patch[k] = v;
          p.changes.push(k);
        }
      }
      keep();
      if (p.changes.length === 0) {
        p.action = "unchanged";
        return;
      }
      p.action = "update";
      p.writes.push({ kind: "update", entity_id: existing.id, payload: patch });
      return;
    }
    if (values.min_qty === undefined && values.max_qty === undefined) {
      p.problems.push({ kind: "no_limits" });
      return;
    }
    keep();
    p.action = "new";
    p.writes.push({
      kind: "create",
      entity_id: null,
      payload: {
        site_id: siteId,
        part_id: part.id,
        storeroom_id: room.id,
        min_qty: values.min_qty ?? null,
        max_qty: values.max_qty ?? null,
      },
    });
  });
  // one part and storeroom twice in the file: neither row (which one would win?)
  for (const list of byKey.values()) {
    if (list.length < 2) continue;
    for (const p of list) {
      p.problems.push({ kind: "duplicate_row", rows: list.map((x) => x.row) });
      p.action = "problem";
      p.writes = [];
      p.changes = [];
    }
  }
  return planned;
}

/** The CSV header the import panel shows as an example (the export's, without `id`). */
export const ROOM_LIMITS_PLACEHOLDER = "part_code,part,site,storeroom,min_qty,max_qty";
