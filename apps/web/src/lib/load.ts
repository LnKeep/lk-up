// Technician load (contracts §81.2), pure — in the web's `lib/` because it reads the calendar's
// placement and PM forecasts (`calendar.ts`, §63) and the «Typical» of similar work orders
// (`similarEstimate`, §74.3) the way the web builds them. A person's load in a Monday week is the
// sum, over the work orders **assigned** to them that are open / in progress / on hold and due in
// that week (the day of `due_at` in the work order's site zone, as the calendar places it), of
// the **remaining estimate** = max(0, estimate − labour logged so far); a work order without an
// estimate counts its Typical (marked «typical»), one with neither counts 0 and is named «without
// an estimate». Plus the planned PM of schedules assigned to them that falls in the week (their
// estimate, else the Typical of the schedule's past work orders). Open work orders due before the
// current week count in the current week only, on today. Helpers carry no load in this wave. Per
// day the same by the due day. A day's capacity is `capacityOn(person, day)` (`@lkup/schema`
// `shifts.ts`, contracts §88.1) and nothing else: the length of the person's shifts that day when
// a roster line is in force (0 on a day off), else the person's own hours per week or the
// organization's default, shared by its working days; the week's capacity is its days added up
// (exactly the hours per week when no roster line is in force that week).

import {
  type CapacityBasis,
  capacityOn,
  type Roster,
  SIMILAR_TIERS,
  type SimilarCandidate,
  type SimilarTarget,
  similarBy,
  similarEstimate,
  weekCapacityMin,
} from "@lkup/schema";
import type { EditableState, EntityState } from "@lkup/sync";
import { dueDay, mondayOf, scheduleOccurrences, weekDays } from "./calendar.ts";
import { addDays, startOfDayMs } from "./lists/dates.ts";
import type { MeterReading } from "./meters.ts";
import { pmGroupsOf } from "./pm-groups.ts";
import { type Completeness, plainCell, type ReportTable } from "./reports.ts";
import { estimateOf, laborMinutesByWo, similarCandidates } from "./timer.ts";
import { dateInZone, endOfDayMs } from "./wo-form.ts";

/** The statuses that carry load (contracts §81.2). */
export const LOAD_STATUSES: readonly string[] = ["open", "in_progress", "on_hold"];

/** Where an item's minutes come from. */
export type LoadBasis = "estimate" | "typical" | "none";

/** A work order as the load reads it. */
export interface LoadWo {
  id: string;
  assignee_id: string | null;
  status: string;
  due_at: number | null;
  site_id: string;
  /** `estimate_min`, or null. */
  estimate_min: number | null;
  /** Minutes of its live labour entries so far. */
  logged_min: number;
  /** Its Typical (§74.3) when it has no estimate; null = none. */
  typical_min: number | null;
  /** The day of `due_at` in its site's zone, when already known (`loadRows` sets it). */
  due_day?: string | null;
}

/** A planned PM date as the load reads it. */
export interface LoadPm {
  /** The occurrence's key on the calendar (`<schedule>|<at>`). */
  key: string;
  schedule_id: string;
  assignee_id: string | null;
  at: number;
  site_id: string;
  estimate_min: number | null;
  typical_min: number | null;
  /** The day of `at` in its site's zone, when already known (`loadRows` sets it). */
  day?: string;
}

export interface LoadRows {
  workOrders: readonly LoadWo[];
  occurrences: readonly LoadPm[];
  zoneOf(siteId: string): string;
  /** The instant «today» and «overdue» are judged at. */
  now: number;
  /** `org.settings` (the default hours and the working days). */
  settings: unknown;
  /** Contracts §88: the shifts and roster lines; none = every day by §81's rule. */
  roster?: Roster | null;
}

export interface LoadPerson {
  id: string;
  weekly_capacity_min: number | null;
}

export interface LoadItem {
  kind: "wo" | "pm";
  /** The work order id, or the occurrence key. */
  id: string;
  day: string;
  minutes: number;
  basis: LoadBasis;
}

export interface DayLoad {
  day: string;
  minutes: number;
  capacity_min: number;
  /** Where the capacity comes from (contracts §88.1): §81's share, a shift, or a day off. */
  basis: CapacityBasis;
}

export interface PersonLoad {
  person_id: string;
  /** The Monday of the week. */
  week_start: string;
  minutes: number;
  capacity_min: number;
  days: DayLoad[];
  items: LoadItem[];
  /** Items counted by their Typical. */
  typical: number;
  /** Items with neither an estimate nor a Typical (0 minutes). */
  no_estimate: number;
  /** The work orders among them (the list link). */
  no_estimate_ids: string[];
}

/** The minutes an item adds and why: its estimate, else its Typical, less what is logged. */
export function remainingOf(
  estimate: number | null,
  typical: number | null,
  logged: number,
): { minutes: number; basis: LoadBasis } {
  if (estimate !== null) return { minutes: Math.max(0, estimate - logged), basis: "estimate" };
  if (typical !== null) return { minutes: Math.max(0, typical - logged), basis: "typical" };
  return { minutes: 0, basis: "none" };
}

/**
 * The day a work order loads: the day of its due date in its site's zone; one due before the
 * current week (the Monday week of `today`) loads today. Null without a due date.
 */
export function loadDayOf(wo: LoadWo, today: string, zoneOf: (siteId: string) => string) {
  const day = wo.due_day !== undefined ? wo.due_day : dueDay(wo.due_at, zoneOf(wo.site_id));
  if (day === null) return null;
  return day < mondayOf(today) ? today : day;
}

/**
 * Contracts §81.2: one person's load in the Monday week holding `weekStart`, «today» judged in
 * `zone` (the calendar's zone), every item on the day its site's zone gives it.
 */
export function personLoad(
  person: LoadPerson,
  weekStart: string,
  zone: string,
  rows: LoadRows,
): PersonLoad {
  const days = weekDays(weekStart);
  const monday = days[0] ?? weekStart;
  const inWeek = new Set(days);
  const today = dateInZone(rows.now, zone);
  const currentMonday = mondayOf(today);
  const perDay = new Map<string, number>(days.map((d) => [d, 0]));
  const items: LoadItem[] = [];
  let typical = 0;
  let none = 0;
  const noEstimate: string[] = [];
  const add = (item: LoadItem) => {
    items.push(item);
    perDay.set(item.day, (perDay.get(item.day) ?? 0) + item.minutes);
    if (item.basis === "typical") typical += 1;
    if (item.basis === "none") {
      none += 1;
      if (item.kind === "wo") noEstimate.push(item.id);
    }
  };
  for (const wo of rows.workOrders) {
    if (wo.assignee_id !== person.id || !LOAD_STATUSES.includes(wo.status)) continue;
    const day = loadDayOf(wo, today, rows.zoneOf);
    if (day === null || !inWeek.has(day)) continue;
    const r = remainingOf(wo.estimate_min, wo.typical_min, wo.logged_min);
    add({ kind: "wo", id: wo.id, day, ...r });
  }
  for (const occ of rows.occurrences) {
    if (occ.assignee_id !== person.id) continue;
    const due = occ.day ?? dateInZone(occ.at, rows.zoneOf(occ.site_id));
    const day = due < currentMonday ? today : due;
    if (!inWeek.has(day)) continue;
    const r = remainingOf(occ.estimate_min, occ.typical_min, 0);
    add({ kind: "pm", id: occ.key, day, ...r });
  }
  const capacityCtx = { settings: rows.settings, roster: rows.roster ?? null };
  const dayCaps = days.map((day) => capacityOn(person, day, capacityCtx));
  const capacity = weekCapacityMin(person, dayCaps, capacityCtx);
  const dayLoads = days.map((day, i) => ({
    day,
    minutes: perDay.get(day) ?? 0,
    capacity_min: dayCaps[i]?.minutes ?? 0,
    basis: dayCaps[i]?.basis ?? "week",
  }));
  return {
    person_id: person.id,
    week_start: monday,
    minutes: dayLoads.reduce((sum, d) => sum + d.minutes, 0),
    capacity_min: capacity,
    days: dayLoads,
    items,
    typical,
    no_estimate: none,
    no_estimate_ids: noEstimate,
  };
}

/**
 * The loads of several people over several weeks: the rows split by assignee once, so each
 * `personLoad` reads only that person's work (a plant of 10 000 work orders, contracts §75).
 * Keyed `<person>|<week>` with the week as given.
 */
export function loadsOf(
  people: readonly LoadPerson[],
  weeks: readonly string[],
  zone: string,
  rows: LoadRows,
): Map<string, PersonLoad> {
  const wos = new Map<string, LoadWo[]>();
  for (const w of rows.workOrders) {
    if (w.assignee_id === null) continue;
    const list = wos.get(w.assignee_id) ?? [];
    list.push(w);
    wos.set(w.assignee_id, list);
  }
  const occs = new Map<string, LoadPm[]>();
  for (const o of rows.occurrences) {
    if (o.assignee_id === null) continue;
    const list = occs.get(o.assignee_id) ?? [];
    list.push(o);
    occs.set(o.assignee_id, list);
  }
  const out = new Map<string, PersonLoad>();
  for (const person of people) {
    const own: LoadRows = {
      ...rows,
      workOrders: wos.get(person.id) ?? [],
      occurrences: occs.get(person.id) ?? [],
    };
    for (const week of weeks) out.set(`${person.id}|${week}`, personLoad(person, week, zone, own));
  }
  return out;
}

/** The share of the capacity a load fills (null when the capacity is 0). */
export function loadRatio(minutes: number, capacity: number): number | null {
  return capacity > 0 ? minutes / capacity : null;
}

/** How full: over 100 % is `over`, 80–100 % `high`, else `ok` (a load on no capacity is over). */
export type LoadLevel = "ok" | "high" | "over";

export function loadLevel(minutes: number, capacity: number): LoadLevel {
  if (capacity <= 0) return minutes > 0 ? "over" : "ok";
  const ratio = minutes / capacity;
  if (ratio > 1) return "over";
  if (ratio >= 0.8) return "high";
  return "ok";
}

// ----- the rows from the replica -----

export interface LoadSource {
  /** Live work orders. */
  workOrders: readonly EditableState[];
  /** `labor_entry` rows (the retracted ones are left out here). */
  laborRows: Iterable<EntityState>;
  /** Live assets (their category, for the Typical's fifth tier). */
  assets: readonly EditableState[];
  /** Live PM schedules. */
  schedules: readonly EditableState[];
  readingsOf(meterId: string): readonly MeterReading[];
  zoneOf(siteId: string): string;
  /** The sites whose work counts; null = every site. */
  sites: readonly string[] | null;
  /** The first and the last day (inclusive) the PM forecasts are read for. */
  from: string;
  to: string;
  now: number;
  settings: unknown;
  /** Contracts §88: the shifts and roster lines (`makeRoster`); none = §81's rule. */
  roster?: Roster | null;
}

function text(fields: Readonly<Record<string, unknown>>, key: string): string | null {
  const v = fields[key];
  return typeof v === "string" && v !== "" ? v : null;
}

/**
 * The done work orders indexed by what every tier of §74.3 needs one of (the schedule, the
 * procedure, the asset, the asset's category): a target's Typical reads only its buckets — the
 * tiers themselves stay `similarEstimate`'s. Without it a plant of 10 000 work orders spent
 * ~400 ms here (contracts §75.2).
 */
export function typicalIndex(candidates: readonly SimilarCandidate[]) {
  const buckets = new Map<string, SimilarCandidate[]>();
  const put = (key: string, c: SimilarCandidate) => {
    const list = buckets.get(key);
    if (list) list.push(c);
    else buckets.set(key, [c]);
  };
  for (const c of candidates) {
    if (!(c.minutes > 0)) continue;
    if (c.source_pm_id) put(`s|${c.source_pm_id}`, c);
    if (c.procedure_id) put(`p|${c.procedure_id}`, c);
    if (c.asset_id) put(`a|${c.asset_id}`, c);
    if (c.asset_category_id) put(`c|${c.asset_category_id}`, c);
  }
  return (target: SimilarTarget): number | null => {
    const near = new Set<SimilarCandidate>();
    const keys = [
      target.source_pm_id ? `s|${target.source_pm_id}` : null,
      target.procedure_id ? `p|${target.procedure_id}` : null,
      target.asset_id ? `a|${target.asset_id}` : null,
      target.asset_category_id ? `c|${target.asset_category_id}` : null,
    ];
    for (const key of keys) for (const c of (key && buckets.get(key)) || []) near.add(c);
    const list = [...near].filter((c) => SIMILAR_TIERS.some((tier) => similarBy(tier, target, c)));
    return similarEstimate(target, list)?.minutes ?? null;
  };
}

/**
 * The load's rows from the replica: every open, assigned work order with a due date (and its
 * logged minutes, and its Typical when it has no estimate), and the planned PM of active
 * schedules in `[from, to]` — the calendar's own occurrences (`scheduleOccurrences`).
 */
export function loadRows(src: LoadSource): LoadRows {
  const inSites = (siteId: string) => src.sites === null || src.sites.includes(siteId);
  const minutesByWo = laborMinutesByWo(src.laborRows);
  const categories = new Map(src.assets.map((a) => [a.entity_id, text(a.fields, "category_id")]));
  const categoryOf = (assetId: string) => categories.get(assetId) ?? null;
  let typicalOf: ((target: SimilarTarget) => number | null) | null = null;
  const typicalCache = new Map<string, number | null>();
  const typical = (target: SimilarTarget): number | null => {
    const key = JSON.stringify([
      target.source_pm_id,
      target.procedure_id,
      target.asset_id,
      target.asset_category_id,
      target.type,
    ]);
    if (typicalCache.has(key)) return typicalCache.get(key) ?? null;
    typicalOf ??= typicalIndex(similarCandidates(src.workOrders, minutesByWo, categoryOf));
    const minutes = typicalOf(target);
    typicalCache.set(key, minutes);
    return minutes;
  };

  const lastDay = addDays(src.to, 1);
  const workOrders: LoadWo[] = [];
  const dueById = new Map<string, unknown>();
  for (const s of src.workOrders) {
    const f = s.fields;
    dueById.set(s.entity_id, f.due_at);
    if (f.deleted_at != null) continue;
    const status = typeof f.status === "string" ? f.status : "open";
    const assignee = text(f, "assignee_id");
    const siteId = text(f, "site_id") ?? "";
    const due = typeof f.due_at === "number" ? f.due_at : null;
    if (!LOAD_STATUSES.includes(status) || assignee === null || due === null) continue;
    if (!inSites(siteId)) continue;
    const estimate = estimateOf(f);
    // A Typical only for what can load the period: due on or before its last day (one due
    // earlier loads the current week). The day is the site's; a day of slack covers the zones.
    const day = dueDay(due, src.zoneOf(siteId)) ?? "";
    const assetId = text(f, "asset_id");
    workOrders.push({
      id: s.entity_id,
      assignee_id: assignee,
      status,
      due_at: due,
      due_day: day === "" ? null : day,
      site_id: siteId,
      estimate_min: estimate,
      logged_min: minutesByWo.get(s.entity_id) ?? 0,
      typical_min:
        estimate === null && day <= lastDay
          ? typical({
              id: s.entity_id,
              source_pm_id: text(f, "source_pm_id"),
              procedure_id: text(f, "procedure_id"),
              asset_id: assetId,
              asset_category_id: assetId ? categoryOf(assetId) : null,
              type: text(f, "type"),
            })
          : null,
    });
  }

  const occurrences: LoadPm[] = [];
  // Contracts §98: what an absorber takes is not planned work of its own.
  const groups = pmGroupsOf(src.schedules, src.workOrders, src.zoneOf, (id) => dueById.get(id));
  for (const s of src.schedules) {
    const f = s.fields;
    const siteId = text(f, "site_id") ?? "";
    const assignee = text(f, "assignee_id");
    if (assignee === null || !inSites(siteId)) continue;
    const zone = src.zoneOf(siteId);
    const from = startOfDayMs(src.from, zone) ?? 0;
    const to = endOfDayMs(src.to, zone) ?? 0;
    const list = scheduleOccurrences(
      s.entity_id,
      f,
      (id) => dueById.get(id),
      src.readingsOf,
      zone,
      from,
      to,
      groups,
    );
    if (list.length === 0) continue;
    const estimate = estimateOf(f);
    // «Typical of their past work orders»: the schedule's own tier alone.
    const typ =
      estimate === null
        ? typical({
            source_pm_id: s.entity_id,
            procedure_id: null,
            asset_id: null,
            asset_category_id: null,
            type: null,
          })
        : null;
    for (const occ of list) {
      occurrences.push({
        key: occ.key,
        schedule_id: s.entity_id,
        assignee_id: assignee,
        at: occ.at,
        site_id: siteId,
        estimate_min: estimate,
        typical_min: typ,
        day: dateInZone(occ.at, zone),
      });
    }
  }
  return {
    workOrders,
    occurrences,
    zoneOf: src.zoneOf,
    now: src.now,
    settings: src.settings,
    roster: src.roster ?? null,
  };
}

/** Minutes as hours rounded to a tenth (`750` → `12.5`), the load's way of showing them. */
export function hoursOf(minutes: number): number {
  return Math.round(minutes / 6) / 10;
}

// ----- contracts §81.4: the Reports block «Technician load» -----

/** How many weeks the report looks ahead, this one first. */
export const LOAD_REPORT_WEEKS = 4;

/** The Mondays of the report: the week holding `now` in `zone`, then the next ones. */
export function reportWeeks(now: number, zone: string, count = LOAD_REPORT_WEEKS): string[] {
  const first = mondayOf(dateInZone(now, zone));
  return Array.from({ length: count }, (_, i) => addDays(first, 7 * i));
}

export interface LoadWeekRow {
  person_id: string;
  week_start: string;
  minutes: number;
  capacity_min: number;
  typical: number;
  no_estimate: number;
}

export interface TechnicianLoadBlock {
  weeks: string[];
  /** Every person × week, by person id then week. */
  rows: LoadWeekRow[];
  completeness: Completeness;
}

/**
 * Every person × each of the report's weeks: planned minutes and capacity (`personLoad`). Based
 * on the open work orders and planned PM counted; the ones without an estimate are its gap.
 */
export function technicianLoadBlock(
  people: readonly LoadPerson[],
  weeks: readonly string[],
  zone: string,
  rows: LoadRows,
): TechnicianLoadBlock {
  const out: LoadWeekRow[] = [];
  let items = 0;
  let none = 0;
  const loads = loadsOf(people, weeks, zone, rows);
  for (const person of [...people].sort((a, b) => a.id.localeCompare(b.id))) {
    for (const week of weeks) {
      const load = loads.get(`${person.id}|${week}`);
      if (!load) continue;
      items += load.items.length;
      none += load.no_estimate;
      out.push({
        person_id: person.id,
        week_start: load.week_start,
        minutes: load.minutes,
        capacity_min: load.capacity_min,
        typical: load.typical,
        no_estimate: load.no_estimate,
      });
    }
  }
  return {
    weeks: [...weeks],
    rows: out,
    completeness: {
      based_on: items,
      gaps: none > 0 ? [{ kind: "no_estimate", count: none }] : [],
    },
  };
}

/**
 * The Technician load table: by person (their name) then week; the week as its Monday
 * `YYYY-MM-DD`, planned and capacity hours to a tenth, the share in whole percent (empty on no
 * capacity) — shown and written alike.
 */
export function technicianLoadTable(
  block: TechnicianLoadBlock,
  nameOf: (personId: string) => string,
  headers: { person: string; week: string; planned: string; capacity: string; load: string },
): ReportTable {
  const rows = block.rows
    .map((r) => ({ r, name: nameOf(r.person_id) }))
    .sort(
      (a, b) =>
        a.name.localeCompare(b.name) ||
        a.r.person_id.localeCompare(b.r.person_id) ||
        a.r.week_start.localeCompare(b.r.week_start),
    )
    .map(({ r, name }) => [
      name,
      r.week_start,
      plainCell(hoursOf(r.minutes), 1),
      plainCell(hoursOf(r.capacity_min), 1),
      r.capacity_min > 0 ? String(Math.round((r.minutes / r.capacity_min) * 100)) : "",
    ]);
  return {
    columns: [headers.person, headers.week, headers.planned, headers.capacity, headers.load],
    rows,
  };
}

/**
 * The people the report and Team week plan for: live technicians, managers and admins of the
 * sites (operators and viewers are not planned for), plus anyone who holds load there.
 */
export function plannedPeople(
  memberships: readonly EditableState[],
  persons: readonly EditableState[],
  sites: readonly string[],
  rows: LoadRows,
): LoadPerson[] {
  const live = new Map(
    persons.filter((p) => p.fields.deleted_at == null).map((p) => [p.entity_id, p]),
  );
  const ids = new Set<string>();
  for (const m of memberships) {
    const f = m.fields;
    if (f.deleted_at != null) continue;
    if (f.role === "operator" || f.role === "viewer") continue;
    const p = text(f, "person_id");
    const s = text(f, "site_id");
    if (p && s && sites.includes(s) && live.has(p)) ids.add(p);
  }
  for (const w of rows.workOrders)
    if (w.assignee_id && live.has(w.assignee_id)) ids.add(w.assignee_id);
  for (const o of rows.occurrences)
    if (o.assignee_id && live.has(o.assignee_id)) ids.add(o.assignee_id);
  return [...ids].map((id) => {
    const c = live.get(id)?.fields.weekly_capacity_min;
    return { id, weekly_capacity_min: typeof c === "number" ? c : null };
  });
}
