// Write check from `canWrite` of @lkup/schema (plan 4.1). Row semantics per op kind follow the
// matrix: create/append → the new row; update → current row + patch; delete → current row;
// retract → the row being corrected + the correcting row. Deny reasons are the matrix's own.

import { canWrite, type Decision, isSyncedEntity } from "@lkup/schema";
import type { WriteCheck } from "../policy.ts";
import { patchOf, payloadRow, readContext, rowOf, toActor } from "./rows.ts";

function verdict(decision: Decision): string | null {
  return decision.ok ? null : decision.reason;
}

export const schemaWriteCheck: WriteCheck = ({ actor, op, current, lookup, scan }) => {
  if (!isSyncedEntity(op.entity)) return `unknown_entity: ${op.entity}`;
  const entity = op.entity;
  const who = toActor(actor);
  const ctx = readContext(lookup, scan);
  switch (op.kind) {
    case "create":
    case "append":
      return verdict(canWrite(who, entity, op.kind, payloadRow(op), undefined, ctx));
    case "update":
      if (!current) return "not_found";
      return verdict(canWrite(who, entity, "update", rowOf(current), patchOf(op), ctx));
    case "delete":
      if (!current) return "not_found";
      return verdict(canWrite(who, entity, "delete", rowOf(current), undefined, ctx));
    case "retract": {
      const targetId = op.payload.retracts;
      const target = typeof targetId === "string" ? lookup(entity, targetId) : undefined;
      if (target?.cls !== "row") return "retract_target_not_found";
      return verdict(canWrite(who, entity, "retract", rowOf(target), payloadRow(op), ctx));
    }
  }
};
