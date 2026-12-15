// Nested PM — a longer schedule absorbs the shorter one (contracts §98). One pure rule the
// server's generator (`apps/server/src/sync/pm.ts`) and the web's forecast (the calendar and the
// technician load, `apps/web/src/lib/calendar.ts`) share, so a skipped occurrence is skipped on
// both sides.
//
// A calendar schedule A may name others in `absorbs_ids`. A named schedule B is **effectively**
// absorbed by A while both are live, active calendar schedules of the same site and the same
// asset and A's interval is longer than B's (`pmEffectiveAbsorbers`; an edge that stopped
// fitting — B made longer, moved to another asset — is simply ignored). An occurrence `dB` of B
// lies in the **window** of an occurrence `dA` of A when their site days are at most B's lead
// days apart (`pmInAbsorbWindow`).
//
// The cover of B's occurrence `dB` (`pmCoverOf`):
// - **listed** — a work order of an absorber already took it: its checklist copy names
//   `(B, dB)` under `absorbed` (`absorbedOf`). B skips it: `next_due_at` moves on as if it was
//   done, no work order.
// - **pending** — the first effective absorber (the longest interval first, then the id) with a
//   date `dA` not generated yet whose window holds `dB`, while `dA` itself is not covered (an
//   absorbed absorber never generates). B waits; when A generates `dA`, its work order lists
//   `dB` (`pmAbsorbedInto`, the same rule on the same state) and B then skips it.
// - none — B generates `dB` alone, as before §98.
// An absorber's "dates not generated yet" are only the determined ones: a fixed schedule's
// calendar from its current due (that one only while it has no work order), a floating
// schedule's current due only (its later dates wait for a Done). So every occurrence is either
// generated alone or listed by exactly one absorber's work order: a listed one is never
// generated (B skips it), one generated alone is never listed (only B's dates not generated yet
// are), and two absorbers never list the same one (the cover names one).

import {
  addToDate,
  floatingNext,
  instantOf,
  leadStart,
  occurrenceAfter,
  occurrenceFrom,
  type PmPlan,
  pmCurrentDue,
  pmIntervalMs,
  pmPlanOf,
  wallOf,
} from "./pm.ts";
import type { ChecklistItem } from "./tables/pm.ts";

type Fields = Readonly<Record<string, unknown>>;

const ULID = /^[0-9A-HJKMNP-TV-Z]{26}$/;
/** Chains deeper than this are not followed (the interval rule already makes them finite). */
export const PM_ABSORB_DEPTH_MAX = 8;
/** Most dates of one absorber looked at around one occurrence (a daily one over a 121-day window). */
const MAX_DATES = 200;

/** The ids a schedule's `absorbs_ids` names: ULIDs, each once, in order. */
export function absorbsIdsOf(fields: Fields | undefined): string[] {
  const ids = fields?.absorbs_ids;
  if (!Array.isArray(ids)) return [];
  const out: string[] = [];
  for (const id of ids)
    if (typeof id === "string" && ULID.test(id) && !out.includes(id)) out.push(id);
  return out;
}

/** Whether any of these schedules absorbs another at all (the cheap path when none does). */
export function anyAbsorbs(schedules: Iterable<Fields>): boolean {
  for (const f of schedules) if (f.deleted_at == null && absorbsIdsOf(f).length > 0) return true;
  return false;
}

/** The site day of an instant as a whole number (days since 1970-01-01 on the zone's calendar). */
function dayNumber(ms: number, zone: string): number {
  const w = wallOf(ms, zone);
  return Math.round(Date.UTC(w.y, w.mo - 1, w.d) / 86_400_000);
}

/** Whether `dB` lies in the window of `dA`: their site days at most `leadDays` apart (§98.1). */
export function pmInAbsorbWindow(dA: number, dB: number, leadDays: number, zone: string): boolean {
  return Math.abs(dayNumber(dA, zone) - dayNumber(dB, zone)) <= leadDays;
}

/** The window around `due` as instants: `[from, to)` — `leadDays` site days on each side. */
export function pmAbsorbWindow(
  due: number,
  leadDays: number,
  zone: string,
): { from: number; to: number } {
  const w = wallOf(due, zone);
  const after = addToDate(w, leadDays + 1, "day");
  return {
    from: leadStart(due, leadDays, zone),
    to: instantOf({ ...after, h: 0, mi: 0, s: 0, ms: 0 }, zone),
  };
}

/** Why `absorber` may not absorb `absorbed` by their own fields, or null when it may (§98.1). */
export function pmAbsorbProblem(absorber: Fields, absorbed: Fields | undefined): string | null {
  if (!absorbed || absorbed.deleted_at != null) return "gone";
  const a = pmPlanOf(absorber);
  const b = pmPlanOf(absorbed);
  if (!a || !b) return "calendar";
  if (absorber.site_id !== absorbed.site_id) return "site";
  if (typeof absorber.asset_id !== "string" || absorber.asset_id !== absorbed.asset_id) {
    return "asset";
  }
  if (
    pmIntervalMs(b.interval_count, b.interval_unit) >=
    pmIntervalMs(a.interval_count, a.interval_unit)
  ) {
    return "interval";
  }
  return null;
}

/** What the rule reads about the schedules and their work orders (the server's state, the replica). */
export interface PmGroupView {
  /** A schedule's fields, or undefined when it is not there. */
  fields(id: string): Fields | undefined;
  /** The ids of the schedules whose `absorbs_ids` name `id`. */
  absorberIds(id: string): readonly string[];
  /** The IANA zone of a site (`pmZone`). */
  zone(siteId: string): string;
  /** The due date of the schedule's last generated work order (`pmCurrentDue`'s `lastDue`). */
  lastDue(id: string): number | null;
  /** Whether the schedule's own work order for `due` exists. */
  generated(id: string, due: number): boolean;
  /** Whether an absorber's work order lists the schedule's occurrence `due` (`absorbedOf`). */
  listed(id: string, due: number): boolean;
}

/** A live, active calendar schedule as the rule reads it. */
export interface PmGroupSchedule {
  id: string;
  fields: Fields;
  plan: PmPlan;
  zone: string;
}

/** The schedule when it is a live, active calendar schedule with a site; else null. */
export function pmGroupSchedule(view: PmGroupView, id: string): PmGroupSchedule | null {
  const fields = view.fields(id);
  if (!fields || fields.deleted_at != null) return null;
  const plan = pmPlanOf(fields);
  if (!plan?.active || typeof fields.site_id !== "string") return null;
  return { id, fields, plan, zone: view.zone(fields.site_id) };
}

function intervalOf(s: PmGroupSchedule): number {
  return pmIntervalMs(s.plan.interval_count, s.plan.interval_unit);
}

/**
 * The schedules that effectively absorb `id` now: live, active calendar schedules naming it in
 * `absorbs_ids`, of its site and asset, with a longer interval — the longest first, then by id.
 */
export function pmEffectiveAbsorbers(view: PmGroupView, id: string): PmGroupSchedule[] {
  const b = pmGroupSchedule(view, id);
  if (!b) return [];
  const out: PmGroupSchedule[] = [];
  for (const aid of view.absorberIds(id)) {
    if (aid === id) continue;
    const a = pmGroupSchedule(view, aid);
    if (!a || !absorbsIdsOf(a.fields).includes(id)) continue;
    if (pmAbsorbProblem(a.fields, b.fields) !== null) continue;
    out.push(a);
  }
  return out.sort((x, y) => intervalOf(y) - intervalOf(x) || (x.id < y.id ? -1 : 1));
}

/** The date the schedule waits for now (`pmCurrentDue`). */
export function pmGroupDue(view: PmGroupView, s: PmGroupSchedule): number {
  return pmCurrentDue(s.plan, view.lastDue(s.id), s.zone);
}

/**
 * The schedule's determined dates not generated yet in `[from, to]`: a fixed one's calendar from
 * its current due (that one only while it has no work order); a floating one's current due only.
 */
export function pmPendingDates(
  view: PmGroupView,
  s: PmGroupSchedule,
  from: number,
  to: number,
): number[] {
  const out: number[] = [];
  const first = pmGroupDue(view, s);
  if (first >= from && first <= to && !view.generated(s.id, first)) out.push(first);
  if (s.plan.mode !== "fixed") return out;
  const { start_at, interval_count, interval_unit } = s.plan;
  let due = occurrenceAfter(start_at, first, interval_count, interval_unit, s.zone);
  if (due < from) {
    due = Math.max(due, occurrenceFrom(start_at, from, interval_count, interval_unit, s.zone));
  }
  for (let i = 0; i < MAX_DATES && due <= to; i += 1) {
    if (due >= from) out.push(due);
    const next = occurrenceAfter(start_at, due, interval_count, interval_unit, s.zone);
    if (next <= due) break;
    due = next;
  }
  return out;
}

/** Who takes an occurrence (§98.1): an absorber's work order already, or one still to come. */
export type PmCover =
  | { kind: "listed" }
  | { kind: "pending"; absorber_id: string; due: number }
  | null;

/** The cover of the schedule's occurrence `due` (see the head of this file); null = none. */
export function pmCoverOf(view: PmGroupView, id: string, due: number, depth = 0): PmCover {
  if (view.listed(id, due)) return { kind: "listed" };
  if (depth >= PM_ABSORB_DEPTH_MAX) return null;
  const absorbers = pmEffectiveAbsorbers(view, id);
  if (absorbers.length === 0) return null;
  const b = pmGroupSchedule(view, id);
  if (!b) return null;
  const { from, to } = pmAbsorbWindow(due, b.plan.lead_days, b.zone);
  for (const a of absorbers) {
    for (const dA of pmPendingDates(view, a, from, to - 1)) {
      if (!pmInAbsorbWindow(dA, due, b.plan.lead_days, b.zone)) continue;
      if (pmCoverOf(view, a.id, dA, depth + 1) !== null) continue;
      return { kind: "pending", absorber_id: a.id, due: dA };
    }
  }
  return null;
}

/**
 * The date a skipped occurrence moves the schedule to, "as if done" on its due day (§98.1): the
 * next calendar date for a fixed schedule (no catch-up jump — a later date is judged on its own),
 * the due day plus the interval for a floating one.
 */
export function pmSkipNext(plan: PmPlan, due: number, zone: string): number {
  const { start_at, interval_count, interval_unit } = plan;
  return plan.mode === "fixed"
    ? occurrenceAfter(start_at, due, interval_count, interval_unit, zone)
    : floatingNext(due, start_at, due, interval_count, interval_unit, zone);
}

/** What one absorbed schedule gives an absorber's work order: its occurrences taken, in order. */
export interface PmAbsorbedGroup {
  schedule_id: string;
  dues: number[];
}

/**
 * The occurrences the absorber's work order for `due` takes (§98.1): for each schedule it names (in
 * the order named), its dates not generated yet in the window — a fixed one along its calendar, a
 * floating one from its current due while each next date ("done on its due day") stays in the
 * window — whose cover is this very absorber and date. Empty groups are left out.
 */
export function pmAbsorbedInto(view: PmGroupView, id: string, due: number): PmAbsorbedGroup[] {
  const a = pmGroupSchedule(view, id);
  if (!a) return [];
  const out: PmAbsorbedGroup[] = [];
  for (const bid of absorbsIdsOf(a.fields)) {
    const b = pmGroupSchedule(view, bid);
    if (!b || bid === id) continue;
    const { from, to } = pmAbsorbWindow(due, b.plan.lead_days, b.zone);
    const candidates: number[] = [];
    if (b.plan.mode === "fixed") {
      candidates.push(...pmPendingDates(view, b, from, to - 1));
    } else {
      let d = pmGroupDue(view, b);
      if (!view.generated(bid, d)) {
        for (let i = 0; i < MAX_DATES && d >= from && d < to; i += 1) {
          candidates.push(d);
          const next = pmSkipNext(b.plan, d, b.zone);
          if (next <= d) break;
          d = next;
        }
      }
    }
    const dues = candidates.filter((dB) => {
      const cover = pmCoverOf(view, bid, dB);
      return cover?.kind === "pending" && cover.absorber_id === id && cover.due === due;
    });
    if (dues.length > 0) out.push({ schedule_id: bid, dues });
  }
  return out;
}

// ----- the absorbed sections of a work order's checklist copy -----

/** One absorbed schedule as a work order's checklist copy records it (`absorbed`). */
export interface PmAbsorbedRecord {
  pm_id: string;
  title: string;
  dues: number[];
}

/** The `absorbed` list of a work order's `checklist_snapshot` (§98.1); empty when none. */
export function absorbedOf(snapshot: unknown): PmAbsorbedRecord[] {
  if (typeof snapshot !== "object" || snapshot === null || Array.isArray(snapshot)) return [];
  const list = (snapshot as { absorbed?: unknown }).absorbed;
  if (!Array.isArray(list)) return [];
  const out: PmAbsorbedRecord[] = [];
  for (const r of list) {
    if (typeof r !== "object" || r === null) continue;
    const { pm_id, title, dues } = r as Record<string, unknown>;
    if (typeof pm_id !== "string" || !Array.isArray(dues)) continue;
    out.push({
      pm_id,
      title: typeof title === "string" ? title : "",
      dues: dues.filter((d): d is number => typeof d === "number" && Number.isFinite(d)),
    });
  }
  return out;
}

/** The key of an occurrence in a listed index: `<schedule id>|<due>`. */
export function occurrenceKey(scheduleId: string, due: number): string {
  return `${scheduleId}|${due}`;
}

/** Every `(schedule, due)` the given checklist copies list as absorbed, as `occurrenceKey`s. */
export function listedIndex(snapshots: Iterable<unknown>): Set<string> {
  const out = new Set<string>();
  for (const snapshot of snapshots) {
    for (const r of absorbedOf(snapshot))
      for (const d of r.dues) out.add(occurrenceKey(r.pm_id, d));
  }
  return out;
}

/** One absorbed schedule's part of a work order: its title, checklist items and dates taken. */
export interface PmAbsorbedPart {
  pm_id: string;
  title: string;
  items: readonly ChecklistItem[];
  dues: number[];
}

const ITEM_ID_MAX = 64;

/**
 * The absorber's checklist copy with the absorbed checklists appended (§98.1): per absorbed
 * schedule a section headed by its title, then its items — ids prefixed `n<k>_` so they never
 * clash with the absorber's (a `show_if` follows its item) — and `absorbed` recording which
 * occurrences the work order took. Null when there is nothing to carry.
 */
export function mergeAbsorbed(
  own: Readonly<Record<string, unknown>> | null,
  parts: readonly PmAbsorbedPart[],
): Record<string, unknown> | null {
  if (parts.length === 0) return own ? { ...own } : null;
  const ownItems = Array.isArray(own?.items) ? (own.items as ChecklistItem[]) : [];
  const taken = new Set(ownItems.map((i) => i.id));
  const fresh = (want: string): string => {
    let id = want.slice(0, ITEM_ID_MAX);
    for (let n = 2; taken.has(id); n += 1) id = `${want.slice(0, ITEM_ID_MAX - 4)}_${n}`;
    taken.add(id);
    return id;
  };
  const items: ChecklistItem[] = [...ownItems];
  parts.forEach((part, index) => {
    const prefix = `n${index + 1}`;
    items.push({ id: fresh(prefix), label: part.title || "PM", kind: "section" });
    const ids = new Map<string, string>();
    for (const item of part.items) {
      const id = fresh(`${prefix}_${item.id}`);
      ids.set(item.id, id);
      const copy: ChecklistItem = { ...item, id };
      if (item.show_if) {
        const target = ids.get(item.show_if.item);
        if (target) copy.show_if = { ...item.show_if, item: target };
        else delete copy.show_if;
      }
      items.push(copy);
    }
  });
  return {
    ...(own ?? {}),
    version: typeof own?.version === "number" ? own.version : 1,
    items,
    absorbed: parts.map((p) => ({ pm_id: p.pm_id, title: p.title, dues: [...p.dues] })),
  };
}
