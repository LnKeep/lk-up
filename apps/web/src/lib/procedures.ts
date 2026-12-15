// The procedure library (plan 6.1 П1; contracts §53) as pure functions: form values ↔ payload, the
// patch an edit sends (the checklist's version +1 when the items change), the checks before the
// schema, who may write, which procedures a work order or a schedule of a site may take, how many
// schedules use one, and the copy a work order carries (`procedureCopyOf` of `@lkup/schema`, the
// server generator's own).

import {
  type Actor,
  CHECK_MISSED_MIN_MAX,
  CHECK_MISSED_MIN_MIN,
  CHECK_MOMENTS,
  CHECKLIST_ITEMS_MAX,
  type ChecklistItem,
  type CheckMoment,
  canWrite,
  checkWhenOf,
  PROCEDURE_TITLE_MAX,
  type ProcedureCheckKind,
  parsePayload,
  procedureCopyOf,
  procedureUsable,
  type Row,
  UNIT_MAX,
} from "@lkup/schema";
import { type EntityState, type Payload, type ProcedureUse, procedureUse } from "@lkup/sync";
import { useMemo } from "react";
import { useStore } from "../sync/replica.ts";
import { checklistOf, cleanItem, ITEM_LABEL_MAX } from "./pm.ts";

export { PROCEDURE_TITLE_MAX };
export const PROCEDURE_DESCRIPTION_MAX = 20_000;

/** What the inputs hold; `site_id` `""` = org-wide ("All sites"). */
export interface ProcedureFormValues {
  title: string;
  description: string;
  site_id: string;
  /** Contracts §170.2: the manager's switch **Operator check** (the site's operators answer it from the scan). */
  operator_check: boolean;
  /**
   * Contracts §172.2: **Use it as** — `washdown` = a washdown checklist the crew answers on Washdown
   * done; null = the machine's check. Meaningful only while the switch is on.
   */
  check_kind: ProcedureCheckKind | null;
  /**
   * Contracts §171.2: **When to ask** — the moments the check is asked at besides by hand, in the
   * editor's order (`CHECK_MOMENTS`); none = by hand only.
   */
  check_moments: CheckMoment[];
  /** N (`check_when.missed_min`, contracts §171.2): **Count a check missed after N min**. Null = the default (60). */
  check_missed_min: number | null;
  /** `check_when.since` as stored, kept through a save that does not change the moments. Null = none stored. */
  check_since: number | null;
  items: ChecklistItem[];
}

export function emptyProcedureForm(siteId = ""): ProcedureFormValues {
  return {
    title: "",
    description: "",
    site_id: siteId,
    operator_check: false,
    check_kind: null,
    check_moments: [],
    check_missed_min: null,
    check_since: null,
    items: [],
  };
}

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

/** The form prefilled from a procedure (`/procedures/:id`). */
export function formFromProcedure(fields: Readonly<Record<string, unknown>>): ProcedureFormValues {
  const when = checkWhenOf(fields.check_when);
  return {
    title: text(fields.title),
    description: text(fields.description),
    site_id: text(fields.site_id),
    operator_check: fields.operator_check === true,
    check_kind: fields.check_kind === "washdown" ? "washdown" : null,
    check_moments: when?.moments ?? [],
    check_missed_min: when?.missed_min ?? null,
    check_since: when?.since ?? null,
    items: checklistOf(fields.checklist)?.items ?? [],
  };
}

/** A set of moments in the editor's order, each once. */
export function momentsInOrder(moments: readonly CheckMoment[]): CheckMoment[] {
  return CHECK_MOMENTS.filter((m) => moments.includes(m));
}

/**
 * `check_when` for the form's moments with `since` (contracts §171.2): `since` = now when the set
 * changed, so a moment turned on does not report a week of misses, and the stored one when only N
 * did; N is written when it was set. Null when no moment is asked.
 */
function checkWhenFor(values: ProcedureFormValues, since: number): Payload | null {
  const moments = momentsInOrder(values.check_moments);
  if (moments.length === 0) return null;
  const when: Payload = { moments, since };
  if (values.check_missed_min !== null) when.missed_min = values.check_missed_min;
  return when;
}

/**
 * The form of a copy of a procedure (contracts §59.2 "Make a copy"): the same description and
 * checklist, the title the caller words ("Guard check (copy)"), the same site to start from — the
 * manager picks the other one. One create through the normal form.
 */
export function copyForm(
  fields: Readonly<Record<string, unknown>>,
  title: (original: string) => string,
): ProcedureFormValues {
  const form = formFromProcedure(fields);
  return { ...form, title: title(form.title), items: form.items.map(cleanItem) };
}

/** The checklist's version, 1 when unknown. */
export function procedureVersion(fields: Readonly<Record<string, unknown>>): number {
  return checklistOf(fields.checklist)?.version ?? 1;
}

/** The `procedure` create payload. */
export function createProcedurePayload(
  values: ProcedureFormValues,
  personId: string,
  now: number = Date.now(),
): Payload {
  const payload: Payload = {
    site_id: values.site_id === "" ? null : values.site_id,
    title: values.title.trim(),
    checklist: { version: 1, items: values.items.map(cleanItem) },
    active: true,
  };
  const description = values.description.trim();
  if (description !== "") payload.description = description;
  // Contracts §170.2: written only when on (the column's default is off), so an older server that
  // does not know it is never sent it for a procedure that is not a check.
  if (values.operator_check) payload.operator_check = true;
  // Contracts §172.2: a create writes the kind only for a list (and only with the switch).
  if (values.operator_check && values.check_kind === "washdown") payload.check_kind = "washdown";
  // Contracts §171.2: written only when a moment is on (a procedure that asks at none sends what it did before).
  const when = checkWhenFor(values, now);
  if (when !== null) payload.check_when = when;
  if (personId !== "") payload.created_by = personId;
  return payload;
}

function sameItems(a: readonly ChecklistItem[], b: readonly ChecklistItem[]): boolean {
  return JSON.stringify(a.map(cleanItem)) === JSON.stringify(b.map(cleanItem));
}

/**
 * The update an edit sends: only what changed; a changed list of items is the next version of the
 * checklist (contracts §53: the version lives in the checklist). Empty = nothing to write.
 */
export function procedurePatchFor(
  before: ProcedureFormValues,
  after: ProcedureFormValues,
  version: number,
  now: number = Date.now(),
): Payload {
  const patch: Payload = {};
  if (before.title.trim() !== after.title.trim()) patch.title = after.title.trim();
  if (before.description.trim() !== after.description.trim()) {
    patch.description = after.description.trim() === "" ? null : after.description.trim();
  }
  if (before.site_id !== after.site_id) patch.site_id = after.site_id === "" ? null : after.site_id;
  if (before.operator_check !== after.operator_check) patch.operator_check = after.operator_check;
  if (before.check_kind !== after.check_kind) patch.check_kind = after.check_kind;
  // Contracts §171.2: a changed set of moments is written with `since` = now; a changed N alone keeps
  // the stored `since`; an unchanged pair is not written.
  if (momentsInOrder(before.check_moments).join() !== momentsInOrder(after.check_moments).join()) {
    patch.check_when = checkWhenFor(after, now);
  } else if (
    after.check_moments.length > 0 &&
    (before.check_missed_min ?? null) !== (after.check_missed_min ?? null)
  ) {
    patch.check_when = checkWhenFor(after, after.check_since ?? now);
  }
  if (!sameItems(before.items, after.items)) {
    patch.checklist = { version: version + 1, items: after.items.map(cleanItem) };
  }
  return patch;
}

export type ProcedureFormProblem =
  | "title_required"
  | "title_too_long"
  | "description_too_long"
  | "missed_min_invalid"
  | "items_required"
  | "too_many_items"
  | "item_label_required"
  | "item_label_too_long"
  | "item_unit_too_long"
  | "item_limits_invalid";

export interface ProcedureFormErrors {
  fields: Partial<Record<keyof ProcedureFormValues, ProcedureFormProblem>>;
  items: Record<string, ProcedureFormProblem>;
}

export function hasProcedureErrors(errors: ProcedureFormErrors): boolean {
  return Object.keys(errors.fields).length > 0 || Object.keys(errors.items).length > 0;
}

/** The checks the form runs before the schema (the wording lives in the page). */
export function checkProcedureForm(values: ProcedureFormValues): ProcedureFormErrors {
  const fields: ProcedureFormErrors["fields"] = {};
  const items: ProcedureFormErrors["items"] = {};
  const title = values.title.trim();
  if (title === "") fields.title = "title_required";
  else if (title.length > PROCEDURE_TITLE_MAX) fields.title = "title_too_long";
  if (values.description.trim().length > PROCEDURE_DESCRIPTION_MAX) {
    fields.description = "description_too_long";
  }
  // Contracts §171.2: N is a whole number of minutes, 5–480; asked only while a moment is on.
  const n = values.check_missed_min;
  if (
    values.operator_check &&
    values.check_kind !== "washdown" &&
    values.check_moments.length > 0 &&
    n !== null &&
    (!Number.isInteger(n) || n < CHECK_MISSED_MIN_MIN || n > CHECK_MISSED_MIN_MAX)
  ) {
    fields.check_missed_min = "missed_min_invalid";
  }
  if (!values.items.some((i) => i.kind !== "section")) fields.items = "items_required";
  else if (values.items.length > CHECKLIST_ITEMS_MAX) fields.items = "too_many_items";
  for (const item of values.items) {
    const label = item.label.trim();
    if (label === "") items[item.id] = "item_label_required";
    else if (label.length > ITEM_LABEL_MAX) items[item.id] = "item_label_too_long";
    else if (item.kind === "number") {
      if ((item.unit?.trim().length ?? 0) > UNIT_MAX) items[item.id] = "item_unit_too_long";
      else if (
        typeof item.min === "number" &&
        typeof item.max === "number" &&
        Number.isFinite(item.min) &&
        Number.isFinite(item.max) &&
        item.min > item.max
      ) {
        items[item.id] = "item_limits_invalid";
      }
    }
  }
  return { fields, items };
}

/** A syntactically valid id for validating a create before `localWrite` assigns the real one. */
const PLACEHOLDER_ID = "00000000000000000000000000";

/** The schema the authority validates with; null when the payload passes, else the reason. */
export function procedureSchemaProblem(kind: "create" | "update", payload: Payload): string | null {
  const now = Date.now();
  const subject =
    kind === "create"
      ? { id: PLACEHOLDER_ID, created_at: now, updated_at: now, ...payload }
      : { ...payload, updated_at: now };
  const result = parsePayload("procedure", kind, subject);
  return result.ok ? null : result.reason;
}

// ----- who may do what (the matrix repeated in the UI) -----

/** May this person write procedures at all — an org-wide one, or one of their sites? */
export function mayWriteProcedures(actor: Actor | null): boolean {
  return actor !== null && canWrite(actor, "procedure", "create", { site_id: null }).ok;
}

/** May this person edit (and deactivate, delete) this procedure? */
export function mayEditProcedure(actor: Actor | null, row: Row): boolean {
  return actor !== null && canWrite(actor, "procedure", "update", row, { title: "x" }).ok;
}

// ----- picking one -----

/** A procedure a site's work order or schedule may take: live, active, of the site or org-wide. */
export function procedureFits(fields: Readonly<Record<string, unknown>>, siteId: string): boolean {
  if (!procedureUsable(fields)) return false;
  const site = fields.site_id;
  return site == null || site === siteId;
}

export interface ProcedureOption {
  id: string;
  title: string;
  version: number;
  orgWide: boolean;
}

/** The procedures a work order or a schedule of `siteId` may take, by title. */
export function procedureOptions(
  procedures: readonly EntityState[],
  siteId: string,
): ProcedureOption[] {
  return procedures
    .filter((p) => p.cls === "editable" && procedureFits(p.fields, siteId))
    .map((p) => ({
      id: p.entity_id,
      title: text(p.fields.title),
      version: procedureVersion(p.fields),
      orgWide: p.fields.site_id == null,
    }))
    .sort((a, b) => a.title.localeCompare(b.title));
}

/**
 * What keeps a procedure on its site (contracts §59.2): the live PM schedules (active or paused)
 * and the open work orders that name it, as the replica sees them — `procedureUse`, the count
 * the authority refuses `procedure_in_use` with.
 */
export function useProcedureUse(procedureId: string): ProcedureUse {
  const store = useStore();
  return useMemo(
    () => (store ? procedureUse(store.scan, procedureId) : { schedules: 0, workOrders: 0 }),
    [store, procedureId],
  );
}

/**
 * The sites whose pickers lose a procedure when it moves from `from` to `to` (`""` = all sites):
 * from all sites to one, every other site; from one site to another, that site; to all sites,
 * none. `siteIds` are the sites this device knows.
 */
export function sitesLosing(from: string, to: string, siteIds: readonly string[]): string[] {
  if (from === to || to === "") return [];
  if (from === "") return siteIds.filter((id) => id !== to);
  return [from];
}

/** How many live PM schedules name the procedure (active or paused). */
export function schedulesUsing(schedules: readonly EntityState[], procedureId: string): number {
  return schedules.filter(
    (s) =>
      s.cls === "editable" && s.fields.deleted_at == null && s.fields.procedure_id === procedureId,
  ).length;
}

/**
 * The copy a work order takes of a procedure (contracts §53): `{ version, items, procedure_id,
 * procedure_title }`, or null for a procedure without items.
 */
export function procedureCopy(procedure: EntityState): Record<string, unknown> | null {
  if (procedure.cls !== "editable") return null;
  const copy = procedureCopyOf(procedure.entity_id, procedure.fields);
  return copy ? { ...copy } : null;
}

/**
 * Whether a work order's checklist may still change (contracts §53, `checklist_locked`): not done
 * or closed, and no live answer yet.
 */
export function checklistEditable(status: string, answered: boolean): boolean {
  return status !== "done" && status !== "closed" && !answered;
}
