// PM in the stop window (contracts §163): while a machine is down, the planned maintenance of that
// machine (and of what is under it) that falls due in the next 14 days, each with «Do it now» — the
// work order the server's generator would make for that date, made ahead of its lead time under the
// generator's own derived id. Pure: the dates come from the calendar's logic (`calendarOccurrences`,
// contracts §63, with the absorber cover of §98), the payload from the generator's builder
// (`pmWorkOrderPayload`, `@lkup/schema`), the machine's scope from the reliability tree (§154/§155).
// Everything reads the replica, so it works offline.

import {
  machineOf,
  type PmGroupView,
  type PmRows,
  pmNeedsGenerator,
  pmWorkOrderPayload,
} from "@lkup/schema";
import { dateInZone, endOfDayMs } from "@lkup/schema/report-data";
import { derivedUlid, type EditableState, type EntityState, isUlid, ulidTime } from "@lkup/sync";
import { calendarOccurrences } from "./calendar.ts";
import { pmGroupsOf } from "./pm-groups.ts";
import { assetTree } from "./repeat.ts";
import { isOpenWork, statusOf } from "./work-orders.tsx";

/** How far ahead a date still counts as «due soon», in site days (contracts §163.2). */
export const PM_WINDOW_DAYS = 14;
/** How many the card lists before «+N more». */
export const PM_WINDOW_SHOWN = 5;

const DAY = 86_400_000;

type Fields = Readonly<Record<string, unknown>>;

/** One planned check the card lists. */
export interface PmWindowItem {
  scheduleId: string;
  title: string;
  siteId: string;
  /** The asset the schedule is on (the machine or something under it). */
  assetId: string | null;
  /** The planned date (the schedule's current due date). */
  due: number;
  /** Whole site days from today to the planned date; negative = overdue. */
  daysAway: number;
  /** The site's zone, for showing the date. */
  zone: string;
  /** The schedule's estimate in minutes, if it has one. */
  estimateMin: number | null;
  /**
   * What «Do it now» creates (`pmWorkOrderPayload`, dated today); null when only the generator
   * assembles this order — a round (extra assets, §62.2) or an absorber (§98).
   */
  create: Record<string, unknown> | null;
}

export interface PmWindow {
  /** The first `PM_WINDOW_SHOWN`, soonest date first. */
  shown: PmWindowItem[];
  /** How many more there are (the card links to the PM list). */
  more: number;
}

export interface PmWindowSources {
  /** The asset whose stop it is. */
  assetId: string;
  /** Every asset of the replica, deleted ones too (the machine tree). */
  assets: readonly EditableState[];
  /** The live PM schedules. */
  schedules: readonly EditableState[];
  /** Every work order of the replica, deleted ones too. */
  workOrders: readonly EntityState[];
  /** The IANA zone of a site. */
  zoneOf: (siteId: string) => string;
  /** The replica as the builder looks procedures and teams up. */
  rows: PmRows;
  now: number;
}

/**
 * The assets a stop on `assetId` counts the schedules of (the totals-by-machine rule, contracts
 * §154): a machine with everything under it (sub-assemblies, positions); a sub-assembly or a
 * position, itself only. Deleted assets are left out.
 */
export function windowScope(assetId: string, assets: readonly EditableState[]): Set<string> {
  const tree = assetTree(assets);
  if (machineOf(assetId, tree) !== assetId) return new Set([assetId]);
  const out = new Set<string>([assetId]);
  for (const a of assets) {
    if (a.fields.deleted_at != null) continue;
    if (machineOf(a.entity_id, tree) === assetId) out.add(a.entity_id);
  }
  return out;
}

function dayNumber(date: string): number {
  const [y = 1970, m = 1, d = 1] = date.split("-").map(Number);
  return Math.round(Date.UTC(y, m - 1, d) / DAY);
}

/** Whole site days from `now`'s date to `at`'s in `zone`. */
export function siteDaysBetween(now: number, at: number, zone: string): number {
  return dayNumber(dateInZone(at, zone)) - dayNumber(dateInZone(now, zone));
}

/** The id «Do it now» gives the work order: the generator's (`pmWorkOrderId`, contracts §24). */
export function pmWindowOrderId(scheduleId: string, due: number): Promise<string> {
  return derivedUlid(due, `pm|${scheduleId}|${due}|work_order`);
}

function str(fields: Fields, key: string): string | null {
  const v = fields[key];
  return typeof v === "string" && v !== "" ? v : null;
}

/**
 * The planned maintenance a stop on `assetId` can use (contracts §163.2): per live, active calendar
 * schedule of the scope, the date it waits for now when its site day is at most `PM_WINDOW_DAYS`
 * away (an overdue date counts) and no work order exists for it; schedules with an open work order
 * of their own, paused ones, meter schedules and dates an absorber covers are left out.
 */
export function pmWindowItems(src: PmWindowSources): PmWindowItem[] {
  const scope = windowScope(src.assetId, src.assets);
  const mine = src.schedules.filter((s) => {
    const asset = str(s.fields, "asset_id");
    return s.fields.deleted_at == null && s.fields.mode !== "meter" && asset && scope.has(asset);
  });
  if (mine.length === 0) return [];

  // One pass over the work orders: the ones of a schedule that are open, and the planned dates
  // that already have an order (its derived id carries the date as its time; a removed order keeps
  // its id taken).
  const wanted = new Set(mine.map((s) => s.entity_id));
  const open = new Set<string>();
  const made = new Map<string, Set<number>>();
  const dueOf = new Map<string, unknown>();
  for (const wo of src.workOrders) {
    if (wo.cls !== "editable") continue;
    dueOf.set(wo.entity_id, wo.fields.due_at);
    const pm = str(wo.fields, "source_pm_id");
    if (!pm || !wanted.has(pm)) continue;
    if (wo.fields.deleted_at == null && isOpenWork(statusOf(wo))) open.add(pm);
    if (isUlid(wo.entity_id)) {
      const dates = made.get(pm) ?? new Set<number>();
      dates.add(ulidTime(wo.entity_id));
      made.set(pm, dates);
    }
  }

  const live = src.workOrders.filter(
    (w): w is EditableState => w.cls === "editable" && w.fields.deleted_at == null,
  );
  const groups: PmGroupView | null = pmGroupsOf(src.schedules, live, src.zoneOf, (id) =>
    dueOf.get(id),
  );

  const items: PmWindowItem[] = [];
  for (const s of mine) {
    if (open.has(s.entity_id)) continue;
    const siteId = str(s.fields, "site_id");
    if (!siteId) continue;
    const zone = src.zoneOf(siteId);
    const last = str(s.fields, "last_work_order_id");
    const lastDue = last ? dueOf.get(last) : undefined;
    const [next] = calendarOccurrences(
      s.entity_id,
      s.fields,
      typeof lastDue === "number" ? lastDue : null,
      zone,
      0,
      src.now + (PM_WINDOW_DAYS + 2) * DAY,
      groups,
    ).filter((o) => o.next);
    if (!next) continue;
    const due = next.at;
    if (made.get(s.entity_id)?.has(Math.max(0, Math.floor(due)))) continue;
    const daysAway = siteDaysBetween(src.now, due, zone);
    if (daysAway > PM_WINDOW_DAYS) continue;
    const estimate = s.fields.estimate_min;
    items.push({
      scheduleId: s.entity_id,
      title: str(s.fields, "title") ?? "",
      siteId,
      assetId: str(s.fields, "asset_id"),
      due,
      daysAway,
      zone,
      estimateMin:
        typeof estimate === "number" && Number.isInteger(estimate) && estimate > 0
          ? estimate
          : null,
      create: createFor(src, s.fields, s.entity_id, siteId, due, zone),
    });
  }
  items.sort(
    (a, b) =>
      a.due - b.due ||
      (a.title < b.title ? -1 : a.title > b.title ? 1 : 0) ||
      (a.scheduleId < b.scheduleId ? -1 : 1),
  );
  return items;
}

/** The card's list: the first `PM_WINDOW_SHOWN` of `pmWindowItems`, and how many more there are. */
export function pmWindowOf(src: PmWindowSources): PmWindow {
  const items = pmWindowItems(src);
  return {
    shown: items.slice(0, PM_WINDOW_SHOWN),
    more: Math.max(0, items.length - PM_WINDOW_SHOWN),
  };
}

/** The `create` payload for one date, dated at the end of today in the site's zone. */
function createFor(
  src: PmWindowSources,
  fields: Fields,
  scheduleId: string,
  siteId: string,
  due: number,
  zone: string,
): Record<string, unknown> | null {
  if (pmNeedsGenerator(fields)) return null;
  const today = endOfDayMs(dateInZone(src.now, zone), zone);
  if (today === null) return null;
  return pmWorkOrderPayload({
    rows: src.rows,
    scheduleId,
    fields,
    siteId,
    due,
    now: src.now,
    dueAt: today,
  }).payload;
}
