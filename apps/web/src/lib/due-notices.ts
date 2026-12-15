// Planned due times as phone reminders (contracts §176), pure. From the replica's work orders and
// PM schedules the person is responsible for, the moments in the next 14 days a phone should ring
// at with no server and no network — `plannedNotices` — and the plain arrays it reads
// (`dueSourceOf`). The phone's side (cancel what is no longer planned, schedule the rest) is
// `syncScheduledNotifications` in `@lkup/mobile`; the glue is `shell/LocalDueNotes.tsx`.
//
// Per date at most two moments, on the due day in **the record's site's zone**:
//   · the *day* moment — 08:00 of the due day;
//   · the *hour* moment — one hour before a due that has a time.
// A due that is the last millisecond of its day (what the forms write, §20) is date-only: the day
// moment alone. A timed due gets the hour moment, and the day moment too when that lies at least
// two hours before the due. A moment not after `now` is not planned (the overdue sweep of §25
// speaks for late work when the phone is online); the nearest 60 are kept (iOS holds 64).

import type { ScheduledNote } from "@lkup/mobile";
import { instantOf, pmZone, wallOf } from "@lkup/schema";
import { dateInZone, endOfDayMs, isOpenWork, isWoStatus } from "@lkup/schema/report-data";
import type { EditableState, ReadableStore } from "@lkup/sync";
import { calendarOccurrences } from "./calendar.ts";
import { pmGroupsOf } from "./pm-groups.ts";

/** Moments up to this far ahead are planned. */
export const DUE_WINDOW_DAYS = 14;
/** At most this many are kept, the nearest first: iOS holds 64 pending, the rest stay free. */
export const DUE_CAP = 60;
/** The day moment's hour on the site's wall clock. */
export const DAY_MOMENT_HOUR = 8;

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

export type DueWhat = "wo" | "pm";
export type DueWhen = "day" | "hour";

/** A reminder: the phone's note plus what it is for. */
export interface DueNotice extends ScheduledNote {
  what: DueWhat;
  when: DueWhen;
}

/** What the headline of a reminder depends on. */
export interface DueFacts {
  what: DueWhat;
  when: DueWhen;
  /** The work order's number (`WO-1042`); null for a PM date or an order with none yet. */
  number: string | null;
}

/** The headline in the person's language (the glue's lingui); the scheduler adds the rest. */
export type DueWords = (facts: DueFacts) => string;

/** The records the scheduler reads, as plain arrays (soft-deleted ones included: it skips them). */
export interface DueSource {
  workOrders: readonly EditableState[];
  schedules: readonly EditableState[];
  teams: readonly EditableState[];
  assets: readonly EditableState[];
  sites: readonly EditableState[];
}

/** The scheduler's records out of a replica view (or the replica). */
export function dueSourceOf(store: ReadableStore): DueSource {
  const all = (entity: string): EditableState[] => {
    const out: EditableState[] = [];
    for (const state of store.scan(entity)) if (state.cls === "editable") out.push(state);
    return out;
  };
  return {
    workOrders: all("work_order"),
    schedules: all("pm_schedule"),
    teams: all("team"),
    assets: all("asset"),
    sites: all("site"),
  };
}

function str(value: unknown): string | null {
  return typeof value === "string" && value !== "" ? value : null;
}

/**
 * The moments one due instant gets, on the zone's wall clock (contracts §176.1 (a)); all of them,
 * past ones too — the caller keeps what lies ahead.
 */
export function dueMoments(due: number, zone: string): Array<{ when: DueWhen; at: number }> {
  const wall = wallOf(due, zone);
  const day = instantOf(
    { y: wall.y, mo: wall.mo, d: wall.d, h: DAY_MOMENT_HOUR, mi: 0, s: 0, ms: 0 },
    zone,
  );
  // The forms write the end of the chosen day: that is a date, not a time of day.
  if (due === endOfDayMs(dateInZone(due, zone), zone)) return [{ when: "day", at: day }];
  const out: Array<{ when: DueWhen; at: number }> = [];
  if (day <= due - 2 * HOUR_MS) out.push({ when: "day", at: day });
  out.push({ when: "hour", at: due - HOUR_MS });
  return out;
}

function bodyOf(title: string | null, machine: string | null): string {
  if (title && machine) return `${title} — ${machine}`;
  return title ?? machine ?? "";
}

/**
 * The reminders for `personId` at `now` (server time), sorted by time then key, at most
 * `DUE_CAP`: their open work orders with a due date (`open`, `in progress`, `on hold`) and the
 * dates of their calendar PM schedules (every one in the window, not only the next; the date that
 * already has its work order is that work order's). *Theirs* = assigned to them, or — with no
 * assignee — to a live team they belong to (§69.4 «My teams»); a helper's is not. Meter
 * schedules have no date. The key names the record and the moment, so the phone's id is stable.
 */
export function plannedNotices(
  src: DueSource,
  personId: string,
  now: number,
  words: DueWords,
): DueNotice[] {
  const zones = new Map(src.sites.map((s) => [s.entity_id, pmZone(s.fields.timezone)]));
  const zoneOf = (siteId: string): string => zones.get(siteId) ?? "UTC";
  const myTeams = new Set<string>();
  for (const team of src.teams) {
    const members = team.fields.member_ids;
    if (team.fields.deleted_at == null && Array.isArray(members) && members.includes(personId)) {
      myTeams.add(team.entity_id);
    }
  }
  const mine = (fields: Readonly<Record<string, unknown>>): boolean => {
    const assignee = str(fields.assignee_id);
    if (assignee !== null) return assignee === personId;
    const team = str(fields.team_id);
    return team !== null && myTeams.has(team);
  };
  const machineOf = new Map<string, string>();
  for (const asset of src.assets) {
    const name = str(asset.fields.name);
    if (name !== null) machineOf.set(asset.entity_id, name);
  }
  const machine = (fields: Readonly<Record<string, unknown>>): string | null => {
    const id = str(fields.asset_id);
    return id === null ? null : (machineOf.get(id) ?? null);
  };

  const limit = now + DUE_WINDOW_DAYS * DAY_MS;
  const out: DueNotice[] = [];
  const add = (
    what: DueWhat,
    keyOf: (when: DueWhen) => string,
    due: number,
    zone: string,
    number: string | null,
    body: string,
    href: string,
  ): void => {
    for (const m of dueMoments(due, zone)) {
      if (m.at <= now || m.at > limit) continue;
      out.push({
        key: keyOf(m.when),
        at: m.at,
        title: words({ what, when: m.when, number }),
        body,
        href,
        what,
        when: m.when,
      });
    }
  };

  const dueById = new Map<string, unknown>();
  for (const wo of src.workOrders) dueById.set(wo.entity_id, wo.fields.due_at);

  for (const wo of src.workOrders) {
    const f = wo.fields;
    if (f.deleted_at != null || !mine(f)) continue;
    const status = isWoStatus(f.status) ? f.status : "open";
    const due = typeof f.due_at === "number" && Number.isFinite(f.due_at) ? f.due_at : null;
    if (!isOpenWork(status) || due === null) continue;
    add(
      "wo",
      (when) => `wo:${wo.entity_id}:${when}`,
      due,
      zoneOf(str(f.site_id) ?? ""),
      str(f.number),
      bodyOf(str(f.title), machine(f)),
      `/work-orders/${wo.entity_id}`,
    );
  }

  // Contracts §98: a date an absorber takes is the absorber's, as the generator skips it.
  const groups = pmGroupsOf(src.schedules, src.workOrders, zoneOf, (id) => dueById.get(id));
  for (const s of src.schedules) {
    const f = s.fields;
    if (f.deleted_at != null || f.mode === "meter" || !mine(f)) continue;
    const zone = zoneOf(str(f.site_id) ?? "");
    const lastId = str(f.last_work_order_id);
    const lastDue = lastId === null ? undefined : dueById.get(lastId);
    const dates = calendarOccurrences(
      s.entity_id,
      f,
      typeof lastDue === "number" ? lastDue : null,
      zone,
      now,
      limit + DAY_MS,
      groups,
    );
    for (const occ of dates) {
      add(
        "pm",
        (when) => `pm:${s.entity_id}:${occ.at}:${when}`,
        occ.at,
        zone,
        null,
        bodyOf(str(f.title), machine(f)),
        `/pm/${s.entity_id}`,
      );
    }
  }

  out.sort((a, b) => a.at - b.at || a.key.localeCompare(b.key));
  return out.slice(0, DUE_CAP);
}
