// Nested PM on the web (contracts §98): the replica as the shared rule's view (`@lkup/schema`
// `pm-groups.ts`) — so the calendar's forecast and the technician load leave out the occurrences
// an absorber takes, exactly as the server's generator skips them — and the small pure helpers of
// the schedule form ("Absorbs") and the PM list («absorbed by Monthly»).

import {
  absorbsIdsOf,
  anyAbsorbs,
  listedIndex,
  occurrenceKey,
  type PmGroupView,
  pmAbsorbProblem,
  pmIntervalMs,
  pmPlanOf,
} from "@lkup/schema";
import { isUlid, ulidTime } from "@lkup/sync";

type Fields = Readonly<Record<string, unknown>>;

interface Row {
  entity_id: string;
  fields: Fields;
}

/**
 * The replica as the rule reads it, or null when no live schedule absorbs another (then nothing
 * is ever skipped and the forecast reads as before §98). `dueOf` is a work order's `due_at`.
 */
export function pmGroupsOf(
  schedules: readonly Row[],
  workOrders: readonly Row[],
  zoneOf: (siteId: string) => string,
  dueOf: (workOrderId: string) => unknown,
): PmGroupView | null {
  if (!anyAbsorbs(schedules.map((s) => s.fields))) return null;
  const byId = new Map(schedules.map((s) => [s.entity_id, s.fields]));
  const absorbers = new Map<string, string[]>();
  for (const s of schedules) {
    if (s.fields.deleted_at != null) continue;
    for (const id of absorbsIdsOf(s.fields)) {
      absorbers.set(id, [...(absorbers.get(id) ?? []), s.entity_id]);
    }
  }
  const listed = listedIndex(
    workOrders.filter((w) => w.fields.source_pm_id != null).map((w) => w.fields.checklist_snapshot),
  );
  return {
    fields: (id) => byId.get(id),
    absorberIds: (id) => absorbers.get(id) ?? [],
    zone: zoneOf,
    lastDue: (id) => {
      const last = byId.get(id)?.last_work_order_id;
      const due = typeof last === "string" ? dueOf(last) : undefined;
      return typeof due === "number" ? due : null;
    },
    // The generator's work order id is a derived ULID whose time part is the due date it answers.
    generated: (id, due) => {
      const last = byId.get(id)?.last_work_order_id;
      return isUlid(last) && ulidTime(last) === Math.max(0, Math.floor(due));
    },
    listed: (id, due) => listed.has(occurrenceKey(id, due)),
  };
}

/** A schedule as the form's Absorbs pick and the list show it. */
export interface AbsorbOption {
  id: string;
  title: string;
  /** Rough interval length, the longest first in lists. */
  length: number;
}

/**
 * The schedules the form's schedule may absorb (§98.2): live calendar schedules of the same site
 * and asset with a shorter interval, not itself — the authority's rule (`pm_absorb_invalid`) —
 * plus any it names already (kept so a stale one can be taken off), shortest last.
 */
export function absorbOptions(
  selfId: string | null,
  self: Fields,
  schedules: readonly Row[],
): AbsorbOption[] {
  const named = absorbsIdsOf(self);
  const out: AbsorbOption[] = [];
  for (const s of schedules) {
    if (s.entity_id === selfId) continue;
    const fits = pmAbsorbProblem(self, s.fields) === null;
    if (!fits && !named.includes(s.entity_id)) continue;
    const plan = pmPlanOf(s.fields);
    out.push({
      id: s.entity_id,
      title: typeof s.fields.title === "string" ? s.fields.title : s.entity_id,
      length: plan ? pmIntervalMs(plan.interval_count, plan.interval_unit) : 0,
    });
  }
  return out.sort((a, b) => b.length - a.length || a.title.localeCompare(b.title));
}

/**
 * The live schedules naming each schedule in `absorbs_ids` while the absorption still fits (same
 * site and asset, shorter, calendar), by the absorbed schedule's id — the list's «absorbed by
 * Monthly service» (§98.2), titles sorted.
 */
export function absorbedByIndex(schedules: readonly Row[]): Map<string, string[]> {
  const byId = new Map(schedules.map((s) => [s.entity_id, s.fields]));
  const out = new Map<string, string[]>();
  for (const s of schedules) {
    if (s.fields.deleted_at != null) continue;
    const title = typeof s.fields.title === "string" ? s.fields.title : s.entity_id;
    for (const id of absorbsIdsOf(s.fields)) {
      if (pmAbsorbProblem(s.fields, byId.get(id)) !== null) continue;
      out.set(id, [...(out.get(id) ?? []), title]);
    }
  }
  for (const list of out.values()) list.sort((a, b) => a.localeCompare(b));
  return out;
}
