// Nested PM (contracts §98), checked on the authority only: a calendar schedule absorbs only
// live calendar schedules of its own site and asset with a shorter interval (`pm_absorb_invalid`),
// and never itself, directly or through the schedules it absorbs (`pm_absorb_cycle`). Judged when
// a create names `absorbs_ids` or an update writes them; an edge that stops fitting later (the
// absorbed schedule made longer, moved to another asset, deleted) is not refused anywhere — the
// shared rule (`@lkup/schema` `pmEffectiveAbsorbers`) simply ignores it.

import { absorbsIdsOf, pmAbsorbProblem } from "@lkup/schema";
import { entityFields } from "../op.ts";
import type { Invariant, StateLookup } from "../policy.ts";

type Fields = Readonly<Record<string, unknown>>;

export const PM_ABSORB_INVALID = "pm_absorb_invalid";
export const PM_ABSORB_CYCLE = "pm_absorb_cycle";

function liveSchedule(lookup: StateLookup, id: string): Fields | undefined {
  const s = lookup("pm_schedule", id);
  return s?.cls === "editable" && s.fields.deleted_at == null ? s.fields : undefined;
}

/** Whether `from` reaches `target` through the `absorbs_ids` of live schedules. */
export function absorbsReach(lookup: StateLookup, from: string, target: string): boolean {
  const seen = new Set<string>();
  const stack = [from];
  for (let id = stack.pop(); id !== undefined; id = stack.pop()) {
    if (id === target) return true;
    if (seen.has(id)) continue;
    seen.add(id);
    stack.push(...absorbsIdsOf(liveSchedule(lookup, id)));
  }
  return false;
}

/**
 * A schedule's `absorbs_ids` (contracts §98.1): every named schedule is live, a calendar one of
 * the same site and the same asset with a shorter interval, and the schedule itself is a calendar
 * one with an asset — else `pm_absorb_invalid`; naming itself, or a schedule that (through the
 * ones it absorbs) absorbs this one, is `pm_absorb_cycle`.
 */
export const pmAbsorbInvariant: Invariant = ({ op, current, lookup }) => {
  if (op.kind !== "create" && op.kind !== "update") return null;
  const patch = entityFields(op.payload);
  if (!("absorbs_ids" in patch)) return null;
  const ids = absorbsIdsOf(patch);
  if (ids.length === 0) return null;
  const now: Fields = current?.cls === "editable" ? current.fields : {};
  const merged: Fields = { ...now, ...patch };
  if (ids.includes(op.entity_id)) return PM_ABSORB_CYCLE;
  for (const id of ids) {
    if (pmAbsorbProblem(merged, liveSchedule(lookup, id)) !== null) return PM_ABSORB_INVALID;
  }
  for (const id of ids) if (absorbsReach(lookup, id, op.entity_id)) return PM_ABSORB_CYCLE;
  return null;
};
