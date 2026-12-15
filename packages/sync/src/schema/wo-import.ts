// Work order import invariants (contracts §82), checked on the authority only (plan 5.2): a work
// order is born `open` unless it is imported history — a create may carry `done` or `closed` only
// with an `external_ref` (`import_status_needs_ref`) — or a quick fix, which may be born `done`
// (contracts §166.4); `in_progress` and `on_hold` stay refused as before
// (`create_status_must_be_open`). No `wo_status_transition` is invented for imported
// history. `external_ref` is unique among the live work orders of a site, trimmed, any case
// (`external_ref_taken`); a soft-deleted work order frees it.

import { entityFields } from "../op.ts";
import type { Invariant, StateScan } from "../policy.ts";

type Fields = Readonly<Record<string, unknown>>;

export const IMPORT_STATUS_NEEDS_REF = "import_status_needs_ref";
export const EXTERNAL_REF_TAKEN = "external_ref_taken";
export const CREATE_STATUS_MUST_BE_OPEN = "create_status_must_be_open";

/** How two external refs compare: trimmed, any case; null when there is none. */
export function externalRefKey(ref: unknown): string | null {
  return typeof ref === "string" && ref.trim() !== "" ? ref.trim().toLowerCase() : null;
}

/**
 * The status a create may carry (contracts §82.2): `open` always; `done` or `closed` only with an
 * `external_ref` (imported history); `done` also with `quick_fix` (contracts §166.4: a mechanic's
 * finished repair, recorded in one tap — never `closed`); anything else never.
 */
export function createStatusProblem(
  status: unknown,
  externalRef: unknown,
  quickFix: unknown = false,
): string | null {
  const s = status ?? "open";
  if (s === "open") return null;
  if (s === "done" && quickFix === true) return null;
  if (s === "done" || s === "closed") {
    return externalRefKey(externalRef) === null ? IMPORT_STATUS_NEEDS_REF : null;
  }
  return CREATE_STATUS_MUST_BE_OPEN;
}

/**
 * A work order is born `open`, or `done` / `closed` as imported history with its external ref, or
 * `done` as a quick fix (contracts §166.4).
 */
export const woCreateStatusInvariant: Invariant = ({ op }) => {
  if (op.kind !== "create") return null;
  return createStatusProblem(op.payload.status, op.payload.external_ref, op.payload.quick_fix);
};

/**
 * Whether a live work order other than `exceptId` holds `ref` on site `siteId` (trimmed, any
 * case). A soft-deleted work order frees its ref.
 */
export function externalRefTaken(
  scan: StateScan,
  ref: unknown,
  siteId: unknown,
  exceptId: string,
): boolean {
  const key = externalRefKey(ref);
  if (key === null || typeof siteId !== "string") return false;
  for (const s of scan("work_order")) {
    if (s.cls !== "editable" || s.entity_id === exceptId) continue;
    if (s.fields.deleted_at != null || s.fields.site_id !== siteId) continue;
    if (externalRefKey(s.fields.external_ref) === key) return true;
  }
  return false;
}

/**
 * A create or update that would leave a live work order with the `external_ref` another live work
 * order of its site holds is refused `external_ref_taken`. Judged when the op writes
 * `external_ref` or `site_id`; a delete frees the ref.
 */
export const externalRefInvariant: Invariant = ({ op, current, scan }) => {
  if (op.kind !== "create" && op.kind !== "update") return null;
  const fields = entityFields(op.payload);
  if (!("external_ref" in fields) && !("site_id" in fields)) return null;
  const now: Fields = current?.cls === "editable" ? current.fields : {};
  const record = { ...now, ...fields };
  if (record.deleted_at != null) return null;
  return externalRefTaken(scan, record.external_ref, record.site_id, op.entity_id)
    ? EXTERNAL_REF_TAKEN
    : null;
};
