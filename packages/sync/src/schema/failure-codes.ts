// Failure-code invariants (contracts §55), checked on the authority only (plan 5.2): a code is
// unique among the live codes of its kind (`failure_code_duplicate`), and a work order's problem,
// cause and action codes are codes of that kind (`failure_code_kind`) — which also keeps a code's
// kind fixed once it exists. A code that does not exist is the foreign-key invariant's
// `fk_missing: <column>`.

import { codeKindOfField, WO_CODE_FIELDS } from "@lkup/schema";
import { entityFields } from "../op.ts";
import type { Invariant } from "../policy.ts";

/** How two codes compare: trimmed, any case (`brd` and `BRD` are one code). */
export function codeKey(code: unknown): string | null {
  return typeof code === "string" && code.trim() !== "" ? code.trim().toUpperCase() : null;
}

/**
 * A create or update that would give a live `failure_code` the code another live one of the same
 * kind holds is refused `failure_code_duplicate` (codes compare trimmed and in any case). A
 * soft-deleted code frees its code; an inactive one keeps it.
 */
export const failureCodeDuplicateInvariant: Invariant = ({ op, current, scan }) => {
  if (op.kind !== "create" && op.kind !== "update") return null;
  const fields = entityFields(op.payload);
  if (!("code" in fields) && !("kind" in fields) && !("deleted_at" in fields)) return null;
  const now = current?.cls === "editable" ? current.fields : {};
  const record = { ...now, ...fields };
  if (record.deleted_at != null) return null;
  const key = codeKey(record.code);
  if (key === null || typeof record.kind !== "string") return null;
  for (const s of scan("failure_code")) {
    if (s.cls !== "editable" || s.entity_id === op.entity_id) continue;
    if (s.fields.deleted_at != null || s.fields.kind !== record.kind) continue;
    if (codeKey(s.fields.code) === key) return "failure_code_duplicate";
  }
  return null;
};

/**
 * A code's kind never changes once it exists (the work orders that carry it name it in the
 * column of that kind): an update with another `kind` is refused `failure_code_kind`.
 */
export const failureCodeFixedKindInvariant: Invariant = ({ op, current }) => {
  if (op.kind !== "update" || current?.cls !== "editable") return null;
  const fields = entityFields(op.payload);
  if (!("kind" in fields)) return null;
  return fields.kind === current.fields.kind ? null : "failure_code_kind";
};

/**
 * Each of a work order's `problem_code_id`, `cause_code_id` and `action_code_id` the op sets names
 * a `failure_code` of that kind, else `failure_code_kind`. A code that does not exist is left to
 * the foreign-key invariant; a soft-deleted or inactive one may stay on a record.
 */
export const failureCodeKindInvariant: Invariant = ({ op, lookup }) => {
  if (op.kind !== "create" && op.kind !== "update") return null;
  const fields = entityFields(op.payload);
  for (const field of Object.values(WO_CODE_FIELDS)) {
    const id = fields[field];
    if (typeof id !== "string") continue;
    const code = lookup("failure_code", id);
    if (code?.cls !== "editable") continue;
    if (code.fields.kind !== codeKindOfField(field)) return "failure_code_kind";
  }
  return null;
};
