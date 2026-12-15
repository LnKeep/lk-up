// Shift invariants (contracts §88.1), checked on the authority only (plan 5.2): a shift's name is
// unique among the live shifts of its site, in any case (`shift_name_taken`); a roster line names
// a shift of its own site (`shift_assignment_out_of_scope` — the line carries the shift's site so
// the matrix decides it by the role there) and its end is never before its start on the merged
// record (`shift_assignment_dates`: either date may come alone in an update). A shift or a line
// that is not in state, or a create naming a deleted shift, is the FK invariant's (`fk_missing`,
// `parent_deleted: shift`). Overlapping lines are never refused: an offline roster edit must not
// bounce, and two shifts on one day add up (`capacityOn`).

import { entityFields } from "../op.ts";
import type { Invariant, StateScan } from "../policy.ts";

type Fields = Readonly<Record<string, unknown>>;

export const SHIFT_NAME_TAKEN = "shift_name_taken";
export const SHIFT_ASSIGNMENT_OUT_OF_SCOPE = "shift_assignment_out_of_scope";
export const SHIFT_ASSIGNMENT_DATES = "shift_assignment_dates";

/** How two shift names compare: trimmed, any case (`Night` and `night ` are one name). */
export function shiftNameKey(name: unknown): string | null {
  return typeof name === "string" && name.trim() !== "" ? name.trim().toLowerCase() : null;
}

/** Whether a live shift of site `siteId` other than `exceptId` holds `name`. */
export function shiftNameTaken(
  scan: StateScan,
  name: unknown,
  siteId: unknown,
  exceptId: string,
): boolean {
  const key = shiftNameKey(name);
  if (key === null) return false;
  for (const s of scan("shift")) {
    if (s.cls !== "editable" || s.entity_id === exceptId) continue;
    if (s.fields.deleted_at != null || s.fields.site_id !== siteId) continue;
    if (shiftNameKey(s.fields.name) === key) return true;
  }
  return false;
}

/**
 * A create or a rename that would leave a live shift with the name another live shift of its site
 * holds is refused `shift_name_taken`. A delete frees the name; a shift never changes site (the
 * update schema has no `site_id`) and is never undeleted.
 */
export const shiftNameInvariant: Invariant = ({ op, current, scan }) => {
  if (op.kind !== "create" && op.kind !== "update") return null;
  const fields = entityFields(op.payload);
  if (!("name" in fields)) return null;
  const now: Fields = current?.cls === "editable" ? current.fields : {};
  const record = { ...now, ...fields };
  if (record.deleted_at != null) return null;
  return shiftNameTaken(scan, record.name, record.site_id, op.entity_id) ? SHIFT_NAME_TAKEN : null;
};

/**
 * A roster line names a shift of its own site: a create whose shift (in state) is of another site
 * is refused `shift_assignment_out_of_scope`. The line's person, shift and site never change after
 * the create (the update schema has none of them), so only the create is judged.
 */
export const shiftAssignmentScopeInvariant: Invariant = ({ op, lookup }) => {
  if (op.kind !== "create") return null;
  const fields = entityFields(op.payload);
  if (typeof fields.shift_id !== "string") return null;
  const shift = lookup("shift", fields.shift_id);
  if (shift?.cls !== "editable") return null;
  return shift.fields.site_id === fields.site_id ? null : SHIFT_ASSIGNMENT_OUT_OF_SCOPE;
};

/**
 * The merged line's end is never before its start (`shift_assignment_dates`): an update may bring
 * only `from_date` or only `to_date`; the other is the current one. Dates compare as `YYYY-MM-DD`.
 */
export const shiftAssignmentDatesInvariant: Invariant = ({ op, current }) => {
  if (op.kind !== "create" && op.kind !== "update") return null;
  const fields = entityFields(op.payload);
  if (!("from_date" in fields) && !("to_date" in fields)) return null;
  const now: Fields = current?.cls === "editable" ? current.fields : {};
  const from = "from_date" in fields ? fields.from_date : now.from_date;
  const to = "to_date" in fields ? fields.to_date : now.to_date;
  if (typeof from !== "string" || typeof to !== "string") return null;
  return from <= to ? null : SHIFT_ASSIGNMENT_DATES;
};
