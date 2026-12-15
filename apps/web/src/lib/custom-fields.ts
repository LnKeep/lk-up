// Custom fields on screen (contracts §41) as pure functions: the definitions and values as the
// replica holds them, an input's text ↔ a stored value per kind, the op an edit writes (a create
// when the record has no value row, else a patch of `value`), the required close fields of the
// org and which of them a work order still lacks — the mirror of the authority's
// `close_fields_missing`, so the Done sheet blocks exactly where the server would refuse.

import {
  type CustomFieldKind,
  type CustomValue,
  missingCloseFields,
  parseCloseRef,
  requiredCloseFieldsOf,
  valueFitsKind,
} from "@lkup/schema";
import type { EntityState, LocalWrite } from "@lkup/sync";

/** Contracts §41; requests since §65.2. */
export type CustomEntity = "asset" | "work_order" | "request";

export interface CustomFieldDef {
  id: string;
  entity: CustomEntity;
  key: string;
  label: string;
  kind: CustomFieldKind;
  options: string[];
  required_on_close: boolean;
  position: number;
  deleted: boolean;
  /** Request fields (contracts §65.2): shown on the public `/report` page. */
  on_report: boolean;
  /** Request fields (contracts §65.2): a new request waits for a value. */
  required: boolean;
}

export interface CustomValueRow {
  id: string;
  site_id: string;
  entity: CustomEntity;
  entity_id: string;
  def_id: string;
  value: CustomValue;
}

const KINDS: readonly string[] = ["text", "number", "date", "boolean", "select"];

export function isCustomEntity(value: unknown): value is CustomEntity {
  return value === "asset" || value === "work_order" || value === "request";
}

function str(value: unknown): string {
  return typeof value === "string" ? value : "";
}

/** The definitions in the replica, deleted ones included; unreadable rows are skipped. */
export function defsOf(states: Iterable<EntityState>): CustomFieldDef[] {
  const out: CustomFieldDef[] = [];
  for (const s of states) {
    if (s.cls !== "editable") continue;
    const f = s.fields;
    if (!isCustomEntity(f.entity) || !KINDS.includes(String(f.kind))) continue;
    out.push({
      id: s.entity_id,
      entity: f.entity,
      key: str(f.key),
      label: str(f.label),
      kind: f.kind as CustomFieldKind,
      options: Array.isArray(f.options)
        ? f.options.filter((o): o is string => typeof o === "string")
        : [],
      required_on_close: f.required_on_close === true,
      position: typeof f.position === "number" ? f.position : 0,
      deleted: f.deleted_at != null,
      on_report: f.on_report === true,
      required: f.required === true,
    });
  }
  return out;
}

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

export function compareDefs(a: CustomFieldDef, b: CustomFieldDef): number {
  return (
    a.position - b.position ||
    collator.compare(a.label, b.label) ||
    (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
  );
}

/** The live definitions of an entity in their order. */
export function liveDefs(defs: readonly CustomFieldDef[], entity: CustomEntity): CustomFieldDef[] {
  return defs.filter((d) => d.entity === entity && !d.deleted).sort(compareDefs);
}

/** The live value rows of one record, by definition id (the newest row wins a tie). */
export function valuesOf(
  states: Iterable<EntityState>,
  entity: CustomEntity,
  entityId: string,
): Map<string, CustomValueRow> {
  const out = new Map<string, CustomValueRow>();
  for (const s of states) {
    if (s.cls !== "editable" || s.fields.deleted_at != null) continue;
    const f = s.fields;
    if (f.entity !== entity || f.entity_id !== entityId || typeof f.def_id !== "string") continue;
    const row: CustomValueRow = {
      id: s.entity_id,
      site_id: str(f.site_id),
      entity,
      entity_id: entityId,
      def_id: f.def_id,
      value: isCustomValue(f.value) ? f.value : null,
    };
    const existing = out.get(f.def_id);
    if (!existing || existing.id < row.id) out.set(f.def_id, row);
  }
  return out;
}

export function isCustomValue(value: unknown): value is CustomValue {
  return (
    value === null ||
    typeof value === "string" ||
    typeof value === "boolean" ||
    (typeof value === "number" && Number.isFinite(value))
  );
}

// ----- an input's text ↔ a value -----

/** What an input holds: text for everything, `"true"` / `""` for a checkbox. */
export type CustomDraft = string;

const pad = (n: number) => String(n).padStart(2, "0");

/** `YYYY-MM-DD` of the instant in the device's zone (what `<input type="date">` holds). */
export function dateDraft(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** Noon of the day in the device's zone: a date that stays on its day in every zone nearby. */
export function dateFromDraft(text: string): number | null {
  const m = DATE.exec(text.trim());
  if (!m) return null;
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 12, 0, 0, 0);
  const ms = d.getTime();
  return Number.isFinite(ms) && d.getDate() === Number(m[3]) ? ms : null;
}

/** The input's text for a stored value. */
export function draftOf(def: Pick<CustomFieldDef, "kind">, value: CustomValue | undefined): string {
  if (value === null || value === undefined) return "";
  switch (def.kind) {
    case "boolean":
      return value === true ? "true" : "";
    case "date":
      return typeof value === "number" ? dateDraft(value) : "";
    case "number":
      return typeof value === "number" ? String(value) : "";
    default:
      return typeof value === "string" ? value : String(value);
  }
}

export type DraftProblem = "number" | "date" | "option";

export type FromDraft = { ok: true; value: CustomValue } | { ok: false; problem: DraftProblem };

/** The stored value for an input's text: empty is null (the field is cleared), else per kind. */
export function valueFromDraft(
  def: Pick<CustomFieldDef, "kind" | "options">,
  draft: string,
): FromDraft {
  const text = draft.trim();
  switch (def.kind) {
    case "boolean":
      return { ok: true, value: text === "true" };
    case "number": {
      if (text === "") return { ok: true, value: null };
      const n = Number(text.replace(",", "."));
      return Number.isFinite(n) ? { ok: true, value: n } : { ok: false, problem: "number" };
    }
    case "date": {
      if (text === "") return { ok: true, value: null };
      const ms = dateFromDraft(text);
      return ms === null ? { ok: false, problem: "date" } : { ok: true, value: ms };
    }
    case "select":
      if (text === "") return { ok: true, value: null };
      return def.options.includes(text)
        ? { ok: true, value: text }
        : { ok: false, problem: "option" };
    default:
      return { ok: true, value: text === "" ? null : draft.trim() };
  }
}

/** Whether two values are the same field content (an empty text equals null). */
export function sameValue(a: CustomValue | undefined, b: CustomValue | undefined): boolean {
  const norm = (v: CustomValue | undefined) => (v === undefined || v === "" ? null : v);
  return norm(a) === norm(b);
}

/**
 * The op that gives the record this value (contracts §41: patches, never whole forms): a
 * `custom_field_value` create when the record has no live row for the definition (nothing when
 * the value is empty), else an update of `value` alone; null when nothing changes.
 */
export function valueWrite(
  record: { entity: CustomEntity; id: string; site_id: string },
  def: Pick<CustomFieldDef, "id">,
  current: CustomValueRow | undefined,
  value: CustomValue,
): LocalWrite | null {
  if (current) {
    if (sameValue(current.value, value)) return null;
    return {
      entity: "custom_field_value",
      entity_id: current.id,
      kind: "update",
      payload: { value },
    };
  }
  // Nothing to record yet: no row for an empty field, nor for an unticked box (a row holding
  // `false` is written only over an earlier `true`).
  if (value === null || value === "" || value === false) return null;
  return {
    entity: "custom_field_value",
    kind: "create",
    payload: {
      site_id: record.site_id,
      entity: record.entity,
      entity_id: record.id,
      def_id: def.id,
      value,
    },
  };
}

/**
 * The writes of a form's custom drafts (every live definition of the entity): the changed ones
 * only, in the definitions' order; problems per definition id when a draft cannot be read.
 */
export function draftWrites(
  record: { entity: CustomEntity; id: string; site_id: string },
  defs: readonly CustomFieldDef[],
  current: ReadonlyMap<string, CustomValueRow>,
  drafts: Readonly<Record<string, CustomDraft>>,
): { writes: LocalWrite[]; problems: Record<string, DraftProblem> } {
  const writes: LocalWrite[] = [];
  const problems: Record<string, DraftProblem> = {};
  for (const def of defs) {
    const draft = drafts[def.id];
    if (draft === undefined) continue;
    const parsed = valueFromDraft(def, draft);
    if (!parsed.ok) {
      problems[def.id] = parsed.problem;
      continue;
    }
    const write = valueWrite(record, def, current.get(def.id), parsed.value);
    if (write) writes.push(write);
  }
  return { writes, problems };
}

/**
 * The required request fields (contracts §65.2) a new request's drafts leave empty, in the
 * definitions' order: nothing, a blank text, an unticked box.
 */
export function missingRequired(
  defs: readonly CustomFieldDef[],
  drafts: Readonly<Record<string, CustomDraft>>,
): CustomFieldDef[] {
  return defs.filter((def) => {
    if (!def.required) return false;
    const parsed = valueFromDraft(def, drafts[def.id] ?? "");
    return !parsed.ok || parsed.value === null || parsed.value === false || parsed.value === "";
  });
}

/**
 * Accept (contracts §65.2): the request's values copied into the work order's fields with the same
 * key and kind — a live work-order definition each, the value fitting its options — as
 * `custom_field_value` creates for the new work order. Empty values are not copied.
 */
export function copyToWorkOrder(
  defs: readonly CustomFieldDef[],
  requestValues: ReadonlyMap<string, CustomValueRow>,
  workOrder: { id: string; site_id: string },
): LocalWrite[] {
  const byId = new Map(defs.map((d) => [d.id, d]));
  const targets = liveDefs(defs, "work_order");
  const writes: LocalWrite[] = [];
  for (const row of requestValues.values()) {
    const source = byId.get(row.def_id);
    if (source?.entity !== "request") continue;
    if (row.value === null || row.value === "" || row.value === false) continue;
    const target = targets.find((d) => d.key === source.key && d.kind === source.kind);
    if (!target || !valueFitsKind(target.kind, target.options, row.value)) continue;
    const write = valueWrite(
      { entity: "work_order", id: workOrder.id, site_id: workOrder.site_id },
      target,
      undefined,
      row.value,
    );
    if (write) writes.push(write);
  }
  return writes;
}

/** The drafts a form starts from: the record's values, empty for the rest. */
export function draftsOf(
  defs: readonly CustomFieldDef[],
  current: ReadonlyMap<string, CustomValueRow>,
): Record<string, CustomDraft> {
  const out: Record<string, CustomDraft> = {};
  for (const def of defs) out[def.id] = draftOf(def, current.get(def.id)?.value);
  return out;
}

// ----- the required close fields (contracts §41) -----

export const REQUIRED_CLOSE_BUILTIN_ORDER = [
  "cause",
  "action",
  "category_id",
  "asset_id",
  "assignee_id",
  // Contracts §55: the failure codes, shown in the Done sheet by `DoneCodes`.
  "problem_code_id",
  "cause_code_id",
  "action_code_id",
] as const;

/** The names the org requires before Done, from `org.settings`. */
export function requiredCloseNames(orgSettings: unknown): string[] {
  return requiredCloseFieldsOf(orgSettings);
}

/** The work-order definitions the org requires, in the definitions' order. */
export function requiredCloseDefs(
  names: readonly string[],
  defs: readonly CustomFieldDef[],
): CustomFieldDef[] {
  const wanted = new Set<string>();
  for (const name of names) {
    const ref = parseCloseRef(name);
    if (ref?.kind === "custom") wanted.add(ref.def_id);
  }
  return liveDefs(defs, "work_order").filter((d) => wanted.has(d.id));
}

/** The built-in fields the org requires, in the fixed order. */
export function requiredCloseBuiltins(names: readonly string[]): string[] {
  return REQUIRED_CLOSE_BUILTIN_ORDER.filter((f) => names.includes(f));
}

/**
 * What the Done sheet still lacks (the authority's rule): the built-ins from the work order as it
 * will be after the sheet's patch, the custom fields from the sheet's drafts (falling back to the
 * stored value when the sheet holds no draft for one).
 */
export function missingOnDone(
  names: readonly string[],
  record: Readonly<Record<string, unknown>>,
  defs: readonly CustomFieldDef[],
  current: ReadonlyMap<string, CustomValueRow>,
  drafts: Readonly<Record<string, CustomDraft>>,
): string[] {
  const byId = new Map(defs.map((d) => [d.id, d]));
  return missingCloseFields(
    names,
    record,
    (id) => byId.get(id),
    (id) => {
      const def = byId.get(id);
      if (!def) return undefined;
      const draft = drafts[id];
      if (draft !== undefined) {
        const parsed = valueFromDraft(def, draft);
        return parsed.ok ? parsed.value : null;
      }
      return current.get(id)?.value ?? null;
    },
  );
}

/** Toggles a name in the org's list, keeping the order of what stays. */
export function toggleCloseName(names: readonly string[], name: string, on: boolean): string[] {
  const without = names.filter((n) => n !== name);
  return on ? [...without, name] : without;
}
