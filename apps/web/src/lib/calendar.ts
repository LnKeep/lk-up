// The calendar of work orders and PM (contracts §63). Pure: the period a view shows (a Monday
// week, a 6 × 7 month grid, a day-by-day agenda), where a work order sits (the date of its
// `due_at` in **its site's** zone, so a work order due 23:59 in Los Angeles stays on its day for
// a viewer anywhere), what a drop writes (the end of the target day in the work order's site zone
// — the form's rule, contracts §20 — and the person of a Team week row), who may move what
// (`mayUpdateWorkOrder`, `mayEditPm`), and the PM occurrences of a period (calendar schedules by
// their calendar from the current due, meter schedules at their forecast) without the occurrence
// a schedule already generated as a work order. The calendar's own URL keys (`view`, `day`,
// `site`, `planned`, `by`) live beside the work order list's filters (contracts §56, decision 6).

import {
  type Actor,
  floatingNext,
  occurrenceAfter,
  type PmGroupView,
  type Priority,
  pmCoverOf,
  pmCurrentDue,
  pmPlanOf,
} from "@lkup/schema";
import { isUlid, ulidTime } from "@lkup/sync";
import { fold } from "./asset-tree.ts";
import { type ListQuery, resolveMe } from "./list-query.ts";
import { addDays, boundsCache, weekdayOf } from "./lists/dates.ts";
import type { PlaceIndex } from "./lists/places.ts";
import { searchWords } from "./lists/work-orders.tsx";
import type { MeterReading } from "./meters.ts";
import { mayEditPm } from "./pm.ts";
import { type MeterDue, meterDueOf } from "./pm-meter.ts";
import { dateInZone, endOfDayMs } from "./wo-form.ts";
import { isOpenWork, isPriority, mayUpdateWorkOrder } from "./work-orders.tsx";

export const CAL_VIEWS = ["week", "month", "team"] as const;
export type CalView = (typeof CAL_VIEWS)[number];

/** The calendar's own keys in the URL; none of them is a filter of the work order list. */
export interface CalParams {
  /** Null: the default (Week). */
  view: CalView | null;
  /** The day the period holds (`YYYY-MM-DD`); null = today. */
  day: string | null;
  /** One site (several sites of a person); null = every site of the person. */
  site: string | null;
  /** PM occurrences shown (`planned=off` hides them). */
  planned: boolean;
  /** Contracts §88.2: Team week grouped by shift (`by=shift`); null = by team. */
  by: "shift" | null;
}

export const CAL_KEYS = ["view", "day", "site", "planned", "by"] as const;

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const TOKEN = /^[A-Za-z0-9_.:-]{1,64}$/;

/** A valid calendar date: the pattern and a real day (no 2026-02-30). */
export function isDate(value: string | null | undefined): value is string {
  if (!value || !DATE.test(value)) return false;
  return addDays(value, 0) === value && endOfDayMs(value, "UTC") !== null;
}

export function parseCalParams(search: string): CalParams {
  const params = new URLSearchParams(search.startsWith("?") ? search.slice(1) : search);
  const view = params.get("view");
  const day = params.get("day");
  const site = params.get("site");
  return {
    view: (CAL_VIEWS as readonly string[]).includes(view ?? "") ? (view as CalView) : null,
    day: isDate(day) ? day : null,
    site: site && TOKEN.test(site) ? site : null,
    planned: params.get("planned") !== "off",
    by: params.get("by") === "shift" ? "shift" : null,
  };
}

/** The calendar keys as URL parts, defaults left out, in a fixed order. */
export function serializeCalParams(p: CalParams): string {
  const parts: string[] = [];
  if (p.view && p.view !== "week") parts.push(`view=${p.view}`);
  if (p.day) parts.push(`day=${p.day}`);
  if (p.site) parts.push(`site=${encodeURIComponent(p.site)}`);
  if (!p.planned) parts.push("planned=off");
  if (p.by === "shift") parts.push("by=shift");
  return parts.join("&");
}

/** The list's query and the calendar's keys in one search string (no leading `?`). */
export function joinSearch(listPart: string, calPart: string): string {
  return [calPart, listPart].filter((s) => s !== "").join("&");
}

// ----- periods -----

/** Monday of the week holding `day`. */
export function mondayOf(day: string): string {
  return addDays(day, -weekdayOf(day));
}

/** The seven days of the Monday week holding `day`. */
export function weekDays(day: string): string[] {
  const monday = mondayOf(day);
  return Array.from({ length: 7 }, (_, i) => addDays(monday, i));
}

/** The first of the month holding `day`. */
export function monthStart(day: string): string {
  return `${day.slice(0, 7)}-01`;
}

/** The first of the month `n` months from `day`'s. */
export function addMonths(day: string, n: number): string {
  const y = Number(day.slice(0, 4));
  const m = Number(day.slice(5, 7)) - 1 + n;
  const year = y + Math.floor(m / 12);
  const month = ((m % 12) + 12) % 12;
  return `${String(year).padStart(4, "0")}-${String(month + 1).padStart(2, "0")}-01`;
}

/**
 * The month grid: six Monday weeks from the Monday on or before the first of `day`'s month —
 * 42 days, the month's own and its neighbours' at both edges.
 */
export function monthGrid(day: string): string[] {
  const first = mondayOf(monthStart(day));
  return Array.from({ length: 42 }, (_, i) => addDays(first, i));
}

/** The days of the agenda: `day` and the six after it. */
export function agendaDays(day: string): string[] {
  return Array.from({ length: 7 }, (_, i) => addDays(day, i));
}

/** The days a view shows around `day`. */
export function periodDays(view: CalView | "agenda", day: string): string[] {
  if (view === "month") return monthGrid(day);
  if (view === "agenda") return agendaDays(day);
  return weekDays(day);
}

/** The day ‹ or › leads to: a week for Week, Team week and the agenda, a month for Month. */
export function shiftDay(view: CalView | "agenda", day: string, dir: 1 | -1): string {
  if (view === "month") return addMonths(day, dir);
  return addDays(day, 7 * dir);
}

/** Whether a day is in the month a Month view shows (the others are its neighbours). */
export function inMonth(day: string, anchor: string): boolean {
  return day.slice(0, 7) === anchor.slice(0, 7);
}

// ----- placement -----

/** The day a due instant falls on in a zone; null without a due date. */
export function dueDay(due: number | null, zone: string): string | null {
  return due === null ? null : dateInZone(due, zone);
}

/** Items by day, only the days asked for, each day in the items' order. */
export function byDay<T>(
  items: readonly T[],
  dayOf: (item: T) => string | null,
  days: readonly string[],
): Map<string, T[]> {
  const out = new Map<string, T[]>(days.map((d) => [d, []]));
  for (const item of items) {
    const day = dayOf(item);
    if (day === null) continue;
    out.get(day)?.push(item);
  }
  return out;
}

/** "Initials" of a name for an item's corner: the first letters of the first two words. */
export function initials(name: string): string {
  const words = name.trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) return "";
  const first = [...(words[0] ?? "")][0] ?? "";
  const second = words.length > 1 ? ([...(words[words.length - 1] ?? "")][0] ?? "") : "";
  return (first + second).toUpperCase();
}

// ----- moving a work order -----

/** Where something is dropped: a day, and on a Team week row the person (null = Unassigned). */
export interface DropTarget {
  day: string;
  /** Absent: the assignee stays; null: Unassigned; else the person. */
  person?: string | null;
}

/** What a move needs to know about a work order. */
export interface MovableWo {
  due: number | null;
  assigneeId: string | null;
  helperIds: readonly string[];
}

export type Payload = Record<string, unknown>;

/**
 * The update a drop (or Move…) writes: `due_at` = the end of the target day in the work order's
 * site zone — always, the form's rule (contracts §20), for PM-made work orders too — and the
 * person of a Team week row. A new assignee who was a helper leaves the helpers in the same
 * update (the invariant `helper_is_assignee`). Null when nothing changes.
 */
export function dropPatch(wo: MovableWo, target: DropTarget, zone: string): Payload | null {
  const patch: Payload = {};
  const due = endOfDayMs(target.day, zone);
  if (due !== null && due !== wo.due) patch.due_at = due;
  if (target.person !== undefined) Object.assign(patch, reassignPatch(wo, target.person));
  return Object.keys(patch).length > 0 ? patch : null;
}

/**
 * The assignee part of a single edit — a Team week drop, Move…, and each row of a bulk Assignee
 * change (contracts §79.2): the new person, and a helper who becomes the assignee leaves
 * `helper_ids` in the same update (the invariant `helper_is_assignee`). Empty when the person is
 * the assignee already.
 */
export function reassignPatch(
  wo: Pick<MovableWo, "assigneeId" | "helperIds">,
  person: string | null,
): Payload {
  if (person === wo.assigneeId) return {};
  const patch: Payload = { assignee_id: person };
  if (person !== null && wo.helperIds.includes(person)) {
    patch.helper_ids = wo.helperIds.filter((h) => h !== person);
  }
  return patch;
}

/**
 * May this person move this work order at all (drag it, or Move…)? Open work only (done and
 * closed stay where they are, faded) and only what the matrix lets them change (`due_at`):
 * technicians and up on their sites, operators never (contracts §63.3).
 */
export function mayMoveWorkOrder(
  actor: Actor | null,
  fields: Readonly<Record<string, unknown>>,
  status: Parameters<typeof isOpenWork>[0],
): boolean {
  if (!isOpenWork(status)) return false;
  const probe = typeof fields.due_at === "number" ? fields.due_at : 0;
  return mayUpdateWorkOrder(actor, fields, { due_at: probe });
}

/** May this person give the work order to another person (a Team week row)? */
export function mayReassign(
  actor: Actor | null,
  fields: Readonly<Record<string, unknown>>,
  person: string | null,
): boolean {
  return mayUpdateWorkOrder(actor, fields, { assignee_id: person });
}

// ----- PM occurrences -----

/** One planned PM date on the calendar (outlined, opens its schedule). */
export interface PmOccurrence {
  /** `<schedule id>|<due>` — unique on the calendar. */
  key: string;
  scheduleId: string;
  title: string;
  siteId: string;
  assetId: string | null;
  assigneeId: string | null;
  priority: Priority;
  /** The planned instant (a calendar due date, or a meter forecast). */
  at: number;
  /** A meter schedule's forecast, not a calendar date (never moves). */
  forecast: boolean;
  /** The schedule's next date, not generated yet: the only one that may move (by a manager). */
  next: boolean;
  /** For a forecast: the meter value it answers. */
  value?: number;
}

/** Most dates one schedule puts on one period (a daily schedule over a month grid is 42). */
const MAX_STEPS = 1000;

function str(value: unknown): string | null {
  return typeof value === "string" && value !== "" ? value : null;
}

/** Whether the schedule's last generated work order was generated for this due date. */
export function generatedFor(fields: Readonly<Record<string, unknown>>, due: number): boolean {
  const last = fields.last_work_order_id;
  // The generator's work order id is a derived ULID whose time part is the due date it answers
  // (`pmWorkOrderId`, contracts §24): the very occurrence it stands for.
  return isUlid(last) && ulidTime(last) === Math.max(0, Math.floor(due));
}

function occurrence(
  scheduleId: string,
  fields: Readonly<Record<string, unknown>>,
  at: number,
  extra: Pick<PmOccurrence, "forecast" | "next"> & { value?: number },
): PmOccurrence {
  return {
    key: `${scheduleId}|${at}`,
    scheduleId,
    title: str(fields.title) ?? "",
    siteId: str(fields.site_id) ?? "",
    assetId: str(fields.asset_id),
    assigneeId: str(fields.assignee_id),
    priority: isPriority(fields.priority) ? fields.priority : "medium",
    at,
    ...extra,
  };
}

/**
 * A calendar schedule's dates in `[from, to]`: from the date it waits for now (`pmCurrentDue`)
 * along its calendar (fixed) or one interval apart (floating, as if each is done on its due day —
 * `pmUpcoming`'s rule), as many as fit. The current date already generated as a work order is
 * left out: the work order stands for it (contracts §63.2). Paused and deleted schedules have none.
 * Contracts §98: with `groups`, a date an absorber takes (or took) is left out too — the
 * absorber's own date stands for it, as the generator skips it.
 */
export function calendarOccurrences(
  scheduleId: string,
  fields: Readonly<Record<string, unknown>>,
  lastDue: number | null,
  zone: string,
  from: number,
  to: number,
  groups: PmGroupView | null = null,
): PmOccurrence[] {
  if (fields.deleted_at != null) return [];
  const plan = pmPlanOf(fields);
  if (!plan?.active) return [];
  const out: PmOccurrence[] = [];
  const first = pmCurrentDue(plan, lastDue, zone);
  const generated = generatedFor(fields, first);
  let due = first;
  for (let i = 0; i < MAX_STEPS && due <= to; i += 1) {
    if (
      due >= from &&
      !(i === 0 && generated) &&
      !(groups && pmCoverOf(groups, scheduleId, due) !== null)
    ) {
      out.push(occurrence(scheduleId, fields, due, { forecast: false, next: i === 0 }));
    }
    const step =
      plan.mode === "fixed"
        ? occurrenceAfter(plan.start_at, due, plan.interval_count, plan.interval_unit, zone)
        : floatingNext(due, plan.start_at, due, plan.interval_count, plan.interval_unit, zone);
    if (step <= due) break;
    due = step;
  }
  return out;
}

/**
 * A meter schedule's forecasts in `[from, to]` (contracts §54: the due value and the ones after
 * it, at the meter's rate); none without a rate, and none for a value the meter has reached (its
 * work order is due — it shows as the work order). Never movable.
 */
export function meterOccurrences(
  scheduleId: string,
  fields: Readonly<Record<string, unknown>>,
  readings: readonly MeterReading[],
  from: number,
  to: number,
  count = 60,
): PmOccurrence[] {
  if (fields.deleted_at != null || fields.active === false || fields.mode !== "meter") return [];
  const due: MeterDue | null = meterDueOf(fields, readings, count);
  if (!due) return [];
  const out: PmOccurrence[] = [];
  for (const u of due.upcoming) {
    if (u.forecast === null || u.forecast < from || u.forecast > to) continue;
    out.push(
      occurrence(scheduleId, fields, u.forecast, { forecast: true, next: false, value: u.value }),
    );
  }
  return out;
}

/**
 * The planned dates of one schedule in `[from, to]`: a meter schedule's forecasts, a calendar
 * schedule's dates from the date it waits for (its last generated work order's due date, through
 * `dueOf`). The one reading the calendar (contracts §63.2) and the technician load (§81.2) share;
 * `groups` (`pmGroupsOf`, contracts §98) leaves out what an absorber takes.
 */
export function scheduleOccurrences(
  scheduleId: string,
  fields: Readonly<Record<string, unknown>>,
  dueOf: (workOrderId: string) => unknown,
  readingsOf: (meterId: string) => readonly MeterReading[],
  zone: string,
  from: number,
  to: number,
  groups: PmGroupView | null = null,
): PmOccurrence[] {
  if (fields.mode === "meter") {
    const meterId = typeof fields.meter_id === "string" ? fields.meter_id : "";
    return meterOccurrences(scheduleId, fields, meterId ? readingsOf(meterId) : [], from, to);
  }
  const lastId = typeof fields.last_work_order_id === "string" ? fields.last_work_order_id : null;
  const lastDue = lastId ? dueOf(lastId) : undefined;
  return calendarOccurrences(
    scheduleId,
    fields,
    typeof lastDue === "number" ? lastDue : null,
    zone,
    from,
    to,
    groups,
  );
}

/**
 * May this person move this occurrence? Only a calendar schedule's next date, not generated yet,
 * by someone who may edit the schedule (managers and up, contracts §63.3); it writes the
 * schedule's `next_due_at` (a postpone).
 */
export function mayMoveOccurrence(
  actor: Actor | null,
  occ: PmOccurrence,
  fields: Readonly<Record<string, unknown>>,
): boolean {
  return occ.next && !occ.forecast && mayEditPm(actor, fields);
}

/**
 * The postpone a moved occurrence writes: `next_due_at` = the end of the target day in the
 * schedule's site zone, as the schedule form writes a moved "Next due" (contracts §24). Later
 * dates follow the schedule. Null when the day does not change.
 */
export function postponePatch(occ: PmOccurrence, day: string, zone: string): Payload | null {
  if (dateInZone(occ.at, zone) === day) return null;
  const due = endOfDayMs(day, zone);
  return due === null ? null : { next_due_at: due };
}

// ----- filters on occurrences -----

export interface OccurrenceFilterContext {
  personId: string | null;
  now: number;
  zoneOf(siteId: string): string;
  places: Pick<PlaceIndex, "assetSet" | "locationSet" | "locationOfAsset" | "assetLabel">;
}

/**
 * The work order list's filters (contracts §56) read on planned PM: an occurrence is a future
 * open preventive work order of its schedule — so a status filter without Open, a type filter
 * without Preventive, a category, a creation period or "Not from a PM schedule" hide it; the
 * priority, the assignee, the asset, the location, the due bucket and the search apply as to a
 * work order.
 */
export function filterOccurrences(
  occs: readonly PmOccurrence[],
  query: ListQuery,
  ctx: OccurrenceFilterContext,
): PmOccurrence[] {
  const f = query.filters;
  if (f.status && !f.status.includes("open")) return [];
  if (f.type && !f.type.includes("preventive")) return [];
  if (f.category || f.created) return [];
  const pm = f.pm?.[0];
  if (pm === "none") return [];
  const priorities = f.priority ? new Set(f.priority) : null;
  const assignees = f.assignee ? new Set(resolveMe(f.assignee, ctx.personId)) : null;
  const assets = f.asset ? ctx.places.assetSet(f.asset) : null;
  const locations = f.location ? ctx.places.locationSet(f.location) : null;
  const due = f.due?.[0];
  const bounds = boundsCache(ctx.now);
  const words = searchWords(query.q);
  return occs.filter((o) => {
    if (pm && pm !== "any" && o.scheduleId !== pm) return false;
    if (priorities && !priorities.has(o.priority)) return false;
    if (assignees && !assignees.has(o.assigneeId ?? "unassigned")) return false;
    if (assets && !(o.assetId && assets.has(o.assetId))) return false;
    if (locations) {
      const where = ctx.places.locationOfAsset(o.assetId);
      if (!where || !locations.has(where)) return false;
    }
    if (due === "none") return false;
    if (due === "overdue" && !(o.at < ctx.now)) return false;
    if (due === "today" || due === "week") {
      const b = bounds(ctx.zoneOf(o.siteId));
      const [lo, hi] = due === "today" ? [b.todayStart, b.todayEnd] : [b.weekStart, b.weekEnd];
      if (o.at < lo || o.at > hi) return false;
    }
    if (words.length > 0) {
      const hay = fold(`${o.title} ${ctx.places.assetLabel(o.assetId)}`);
      if (!words.every((w) => hay.includes(w))) return false;
    }
    return true;
  });
}
