// Upsert import (contracts §71), the parts the asset, part and people imports share: the mode
// ("report an existing record as a problem" — the default, the behaviour before §71 — or "update
// it from the file"), the action of each row of the preview (New / Update / Unchanged / Problem)
// with the fields an update changes, the counts line, and custom field columns (§41): a column
// whose header is a live definition's label or key, its cells read per kind, and the value op an
// update or a new record needs. An update carries only the columns the file has, in them only the
// non-empty cells, and of those only the fields that differ: an import never clears a field and
// never writes a field it does not carry.

import { CUSTOM_VALUE_TEXT_MAX, type CustomFieldKind, type CustomValue } from "@lkup/schema";
import type { EntityState, LocalWrite } from "@lkup/sync";
import {
  type CustomValueRow,
  dateFromDraft,
  isCustomValue,
  sameValue,
  valueWrite,
} from "./custom-fields.ts";
import { dateInZone } from "./wo-form.ts";

/** What an import does with a row whose key matches an existing record (contracts §71.1). */
export type ImportMode = "report" | "update";

export type RowAction = "new" | "update" | "unchanged" | "problem";

/** One field an update changes, as the preview shows it: the stored text → the file's text. */
export interface FieldChange<F extends string = string> {
  field: F;
  from: string;
  to: string;
}

export interface ActionCounts {
  new: number;
  update: number;
  unchanged: number;
  problem: number;
}

/** The counts line «12 new, 30 updated, 58 unchanged, 2 problems». */
export function countActions(rows: readonly { action: RowAction }[]): ActionCounts {
  const counts: ActionCounts = { new: 0, update: 0, unchanged: 0, problem: 0 };
  for (const r of rows) counts[r.action] += 1;
  return counts;
}

// ----- custom field columns (contracts §41, §71.2) -----

/** A mapping entry that fills a custom field: `cf:<definition id>`. */
export type CustomColumn = `cf:${string}`;

export function customColumn(defId: string): CustomColumn {
  return `cf:${defId}`;
}

export function isCustomColumn(value: unknown): value is CustomColumn {
  return typeof value === "string" && value.startsWith("cf:") && value.length > 3;
}

export function defIdOf(column: CustomColumn): string {
  return column.slice(3);
}

/** A live definition as the import needs it. */
export interface ImportCustomDef {
  id: string;
  key: string;
  label: string;
  kind: CustomFieldKind;
  options: readonly string[];
}

export type CustomCellProblem = "number" | "date" | "option" | "boolean" | "too_long";

const TRUE_WORDS = new Set(["true", "yes", "y", "1", "si", "sí", "x", "verdadero"]);
const FALSE_WORDS = new Set(["false", "no", "n", "0", "falso"]);

/**
 * A custom field cell read per kind: an empty cell is `null` (no change, never a clear); a date
 * is `YYYY-MM-DD` (as the export writes it), a number takes a decimal comma, a select one of the
 * options in any case, a boolean true/false/yes/no/sí/1/0.
 */
export function readCustomCell(
  def: Pick<ImportCustomDef, "kind" | "options">,
  raw: string,
): { ok: true; value: CustomValue | null } | { ok: false; problem: CustomCellProblem } {
  const text = raw.trim();
  if (text === "") return { ok: true, value: null };
  switch (def.kind) {
    case "text":
      return text.length > CUSTOM_VALUE_TEXT_MAX
        ? { ok: false, problem: "too_long" }
        : { ok: true, value: text };
    case "number": {
      const compact = text.replace(/[\s ]/g, "");
      if (!/^[-+]?(\d+([.,]\d*)?|[.,]\d+)$/.test(compact)) return { ok: false, problem: "number" };
      const n = Number(compact.replace(",", "."));
      return Number.isFinite(n) ? { ok: true, value: n } : { ok: false, problem: "number" };
    }
    case "date": {
      const ms = dateFromDraft(text);
      return ms === null ? { ok: false, problem: "date" } : { ok: true, value: ms };
    }
    case "boolean": {
      const w = text.toLowerCase();
      if (TRUE_WORDS.has(w)) return { ok: true, value: true };
      if (FALSE_WORDS.has(w)) return { ok: true, value: false };
      return { ok: false, problem: "boolean" };
    }
    case "select": {
      const w = text.toLowerCase();
      const option = def.options.find((o) => o.trim().toLowerCase() === w);
      return option === undefined ? { ok: false, problem: "option" } : { ok: true, value: option };
    }
  }
}

/** The stored value of a record's field, as the import compares it: the row and its value. */
export type CurrentValue = Pick<CustomValueRow, "id" | "value">;

/**
 * Whether the file's value changes the stored one. A date compares by its day in the record's
 * site zone — the export's `YYYY-MM-DD` — with the cell's day (`text`), so a stored value at
 * any hour of that day is no change; an unticked box over no row is no change (no row is written
 * for it, contracts §41).
 */
export function customChanges(
  def: Pick<ImportCustomDef, "kind">,
  current: CurrentValue | undefined,
  value: CustomValue,
  zone: string,
  text?: string,
): boolean {
  if (def.kind === "date" && typeof value === "number" && typeof current?.value === "number") {
    const day = text?.trim() ?? dateInZone(value, zone);
    return dateInZone(current.value, zone) !== day;
  }
  if (!current) return !(value === null || value === "" || value === false);
  return !sameValue(current.value, value);
}

/**
 * The live values of every record of an entity: record id → definition id → the value row (the
 * newest row wins a tie, as `valuesOf` reads one record).
 */
export function customValuesByRecord(
  states: Iterable<EntityState>,
  entity: "asset" | "work_order",
): Map<string, Map<string, CurrentValue>> {
  const out = new Map<string, Map<string, CurrentValue>>();
  for (const s of states) {
    if (s.cls !== "editable" || s.fields.deleted_at != null) continue;
    const f = s.fields;
    if (f.entity !== entity || typeof f.entity_id !== "string" || typeof f.def_id !== "string") {
      continue;
    }
    const byDef = out.get(f.entity_id) ?? new Map<string, CurrentValue>();
    const before = byDef.get(f.def_id);
    if (!before || before.id < s.entity_id) {
      byDef.set(f.def_id, { id: s.entity_id, value: isCustomValue(f.value) ? f.value : null });
    }
    out.set(f.entity_id, byDef);
  }
  return out;
}

/** A custom value an import writes: on a new record (no current row) or over the stored one. */
export interface PlannedCustomValue {
  def_id: string;
  value: CustomValue;
  current?: CurrentValue;
}

/**
 * The op of a planned value for the record (its id known at write time); an asset's by default,
 * a work order's for the work order import (contracts §82.1).
 */
export function customValueWrite(
  record: { id: string; site_id: string },
  planned: PlannedCustomValue,
  newId: () => string,
  entity: "asset" | "work_order" = "asset",
): (LocalWrite & { entity_id: string; kind: "create" | "update" }) | null {
  const current: CustomValueRow | undefined = planned.current
    ? {
        id: planned.current.id,
        site_id: record.site_id,
        entity,
        entity_id: record.id,
        def_id: planned.def_id,
        value: planned.current.value,
      }
    : undefined;
  const write = valueWrite(
    { entity, id: record.id, site_id: record.site_id },
    { id: planned.def_id },
    current,
    planned.value,
  );
  if (!write) return null;
  return {
    ...write,
    entity_id: write.entity_id ?? newId(),
    kind: write.kind === "update" ? "update" : "create",
  };
}

/** The text a stored value shows in the preview's old → new. */
export function customText(kind: CustomFieldKind, value: CustomValue | undefined, zone: string) {
  if (value === null || value === undefined) return "";
  if (kind === "date" && typeof value === "number") return dateInZone(value, zone);
  if (typeof value === "boolean") return value ? "true" : "false";
  return String(value);
}

/** The device's zone: where a site without a known zone reads its dates. */
export function deviceZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone ?? "UTC";
}
