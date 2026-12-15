// `/calendar` (contracts §63; plan 6.1 П1): work orders by their due date and planned PM, for
// technicians, managers and admins (operators get the honest empty state; their menu has no
// Calendar). Week (the default), Month and Team week on a wide screen, a day-by-day agenda below
// 700 px. A work order sits on the day of its due date in its site's zone; open ones past due also
// show in the Overdue strip on today; open ones with no due date wait in the Unscheduled tray.
// Planned PM is outlined: calendar schedules along their calendar, meter schedules at their
// forecast. Dragging a work order to a day writes `due_at` = the end of that day in its site's
// zone (the form's rule), to a person's row in Team week also `assignee_id` — one `write` per
// drop, offline the same, shown at once from the replica; a manager may drag a calendar
// schedule's next date (→ `next_due_at`, after a confirm). Move… does the same without dragging.
// The filter bar and the saved views are the work order list's (contracts §56, decision 6).

import { Plural, Trans, useLingui } from "@lingui/react/macro";
import { shiftsOfPerson } from "@lkup/schema";
import { Button, Dialog, EmptyState, Field, PageHeader, Select } from "@lkup/ui";
import { useCallback, useEffect, useMemo, useState } from "react";
import { Link } from "react-router";
import { useSkillWarningText } from "../components/SkillsField.tsx";
import { requiredSkillsOf, useWarningData, warningsFor } from "../lib/skills.ts";
import "../components/calendar/calendar.css";
import {
  AgendaView,
  type CalEntry,
  type CalPm,
  type CalWo,
  DayList,
  MonthView,
  type TeamGroup,
  TeamListView,
  type TeamRow,
  TeamWeekView,
  UnscheduledTray,
  WeekView,
} from "../components/calendar/CalendarViews.tsx";
import {
  MoveDialog,
  type PersonOption,
  PmMoveConfirm,
} from "../components/calendar/MoveDialog.tsx";
import { nearestDay } from "../components/calendar/nearest.ts";
import { LoadHelp, useTeamLoads } from "../components/calendar/TeamLoad.tsx";
import { type DragSource, useCalendarDrag } from "../components/calendar/useCalendarDrag.ts";
import { useCalendarUrl } from "../components/calendar/useCalendarUrl.ts";
import { FilterBar, useCompactBar } from "../components/list/FilterBar.tsx";
import { useMeterReadings } from "../components/PmTriggerFields.tsx";
import {
  byDay,
  type CalView,
  type DropTarget,
  dropPatch,
  dueDay,
  filterOccurrences,
  mayMoveOccurrence,
  mayMoveWorkOrder,
  mayReassign,
  type PmOccurrence,
  periodDays,
  postponePatch,
  scheduleOccurrences,
  shiftDay,
} from "../lib/calendar.ts";
import { useCategories } from "../lib/categories.tsx";
import { filterValues, type ListQuery, withFilter } from "../lib/list-query.ts";
import { useListContext } from "../lib/lists/context.ts";
import { startOfDayMs } from "../lib/lists/dates.ts";
import {
  filterWorkOrders,
  sortWorkOrders,
  useWorkOrderListDef,
  type WoListRow,
  woListRow,
} from "../lib/lists/work-orders.tsx";
import { useNarrow } from "../lib/narrow.ts";
import { mayEditPm, pmSchemaProblem } from "../lib/pm.ts";
import { pmGroupsOf } from "../lib/pm-groups.ts";
import { useShifts } from "../lib/shifts.ts";
import { useTeams } from "../lib/teams.ts";
import { dateInZone, endOfDayMs, schemaProblem } from "../lib/wo-form.ts";
import { isOpenWork, mayUpdateWorkOrder, usePersonNames } from "../lib/work-orders.tsx";
import { useSync } from "../sync/context.tsx";
import { fieldString, useActor, useLive, useReadsSomewhere, useRole } from "../sync/replica.ts";
import { atLeast } from "./settings/shared.tsx";

/** The status filter the calendar opens with: the work still to do (contracts §63.5). */
const DEFAULT_STATUS = ["open", "in_progress", "on_hold"];

export function CalendarPage() {
  const { t } = useLingui();
  // Contracts §68: by the sites where the person reads (an operator everywhere: the empty state).
  const reads = useReadsSomewhere();
  if (reads === false) {
    return (
      <>
        <PageHeader title={t`Calendar`} />
        <EmptyState
          title={<Trans>Technicians and up use the calendar</Trans>}
          description={<Trans>Your work orders are on the Home screen and in My requests.</Trans>}
          action={
            <Link to="/" className="ui-btn ui-btn--secondary">
              {t`Home`}
            </Link>
          }
        />
      </>
    );
  }
  return <CalendarScreen />;
}

type Dialogs =
  | { kind: "move"; entry: CalEntry }
  | { kind: "confirm"; entry: CalPm; day: string }
  | { kind: "day"; day: string };

function CalendarScreen() {
  const { t, i18n } = useLingui();
  const locale = i18n.locale;
  const sync = useSync();
  const personId = sync.personId;
  const actor = useActor();
  const manager = atLeast(useRole(), "manager");
  // Below 900 px the calendar is a day-by-day agenda with Move… (contracts §63.4, §188.2).
  const narrow = useNarrow();
  // Contracts §138.3, §186.2: Show PM and Group by shift sit in the Filter sheet exactly while the
  // filter bar is compact (below 900 px).
  const compact = useCompactBar();
  const { query: urlQuery, cal, setQuery, setCal } = useCalendarUrl();
  const states = useLive("work_order");
  const scheduleStates = useLive("pm_schedule");
  const memberships = useLive("membership");
  const ctx = useListContext();
  const names = usePersonNames();
  const categories = useCategories().live("work_order");
  const { readingsOf } = useMeterReadings();
  const [cleared, setCleared] = useState(false);
  const [dialog, setDialog] = useState<Dialogs | null>(null);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<{ text: string; stop: boolean; warnings?: string[] } | null>(
    null,
  );
  // Contracts §87.2: a drop onto someone without a valid certificate warns after the write.
  const warningData = useWarningData();
  const warningText = useSkillWarningText();
  const [now] = useState(() => Date.now());

  // The status filter opens on the work still to do; removing it (or a view without one) shows all.
  const implicitStatus = filterValues(urlQuery, "status").length === 0 && !cleared;
  const query = useMemo(
    () => (implicitStatus ? withFilter(urlQuery, "status", DEFAULT_STATUS) : urlQuery),
    [urlQuery, implicitStatus],
  );
  const update = useCallback(
    (next: ListQuery) => {
      if (filterValues(next, "status").length === 0) setCleared(true);
      setQuery(next);
    },
    [setQuery],
  );

  // ----- where and when -----
  const mySites = useMemo(() => [...(actor?.site_ids ?? [])].sort(), [actor]);
  const siteNames = useMemo(() => {
    const map = new Map<string, string>();
    for (const s of ctx.data.sites) map.set(s.id, s.name);
    return map;
  }, [ctx.data.sites]);
  const site = cal.site && mySites.includes(cal.site) ? cal.site : null;
  const sites = site ? [site] : mySites;
  const viewZone = ctx.zoneOf(sites[0] ?? "");
  const today = dateInZone(now, viewZone);
  const anchor = cal.day ?? today;
  const view: CalView = cal.view ?? "week";
  // Contracts §81.3: the phone offers Team week too, as a list (Week and Month stay the agenda).
  const mode: CalView | "agenda" = narrow ? (view === "team" ? "team" : "agenda") : view;
  const days = useMemo(() => periodDays(mode, anchor), [mode, anchor]);
  const daySet = useMemo(() => new Set(days), [days]);
  const firstDay = days[0] ?? anchor;
  const lastDay = days[days.length - 1] ?? anchor;

  // ----- work orders -----
  const fieldsById = useMemo(() => new Map(states.map((s) => [s.entity_id, s.fields])), [states]);
  const rows = useMemo(
    () =>
      states.map((s) =>
        woListRow(s, {
          assetLabel: ctx.places.assetLabel,
          personName: (id) => names.get(id) ?? id,
        }),
      ),
    [states, ctx.places, names],
  );
  const filtered = useMemo(() => {
    const out = filterWorkOrders(rows, query, {
      personId,
      now,
      zoneOf: ctx.zoneOf,
      places: ctx.places,
    }).filter((r) => sites.includes(r.siteId) || (sites.length === 0 && r.siteId !== ""));
    return sortWorkOrders(out, query.sort);
  }, [rows, query, personId, now, ctx, sites]);
  const woEntries = useMemo(
    () =>
      filtered.map((row): CalWo => {
        const fields = fieldsById.get(row.id) ?? {};
        return {
          kind: "wo",
          key: `wo|${row.id}`,
          row,
          fields,
          day: dueDay(row.due, ctx.zoneOf(row.siteId)),
          movable: mayMoveWorkOrder(actor, fields, row.status),
          overdue: row.due !== null && row.due < now && isOpenWork(row.status),
          assigneeName: row.assigneeName,
        };
      }),
    [filtered, fieldsById, ctx, actor, now],
  );
  const placed = useMemo(
    () => woEntries.filter((e) => e.day !== null && daySet.has(e.day)),
    [woEntries, daySet],
  );
  const tray = useMemo(
    () => woEntries.filter((e) => e.row.due === null && isOpenWork(e.row.status)),
    [woEntries],
  );
  const overdue = useMemo(() => woEntries.filter((e) => e.overdue), [woEntries]);

  // ----- planned PM -----
  const pmEntries = useMemo((): CalPm[] => {
    if (!cal.planned) return [];
    const occs: Array<{ occ: PmOccurrence; fields: Readonly<Record<string, unknown>> }> = [];
    // Contracts §98: what an absorber takes is left out, as the generator skips it.
    const groups = pmGroupsOf(
      scheduleStates,
      states,
      ctx.zoneOf,
      (id) => fieldsById.get(id)?.due_at,
    );
    for (const s of scheduleStates) {
      const f = s.fields;
      const siteId = fieldString(s, "site_id") ?? "";
      if (!sites.includes(siteId)) continue;
      const zone = ctx.zoneOf(siteId);
      const from = startOfDayMs(firstDay, zone) ?? 0;
      const to = endOfDayMs(lastDay, zone) ?? 0;
      const list = scheduleOccurrences(
        s.entity_id,
        f,
        (id) => fieldsById.get(id)?.due_at,
        readingsOf,
        zone,
        from,
        to,
        groups,
      );
      for (const occ of list) occs.push({ occ, fields: f });
    }
    const kept = new Set(
      filterOccurrences(
        occs.map((o) => o.occ),
        query,
        { personId, now, zoneOf: ctx.zoneOf, places: ctx.places },
      ),
    );
    return occs
      .filter((o) => kept.has(o.occ))
      .map(
        ({ occ, fields }): CalPm => ({
          kind: "pm",
          key: `pm|${occ.key}`,
          occ,
          fields,
          day: dateInZone(occ.at, ctx.zoneOf(occ.siteId)),
          movable: mayMoveOccurrence(actor, occ, fields),
          assetLabel: ctx.places.assetLabel(occ.assetId),
          assigneeName: occ.assigneeId ? (names.get(occ.assigneeId) ?? "") : "",
        }),
      )
      .sort((a, b) => a.occ.at - b.occ.at || a.occ.title.localeCompare(b.occ.title));
  }, [
    cal.planned,
    scheduleStates,
    sites,
    ctx,
    firstDay,
    lastDay,
    readingsOf,
    fieldsById,
    states,
    query,
    personId,
    now,
    actor,
    names,
  ]);

  const entries: CalEntry[] = useMemo(() => [...placed, ...pmEntries], [placed, pmEntries]);
  const entriesByDay = useMemo(() => byDay(entries, (e) => e.day, days), [entries, days]);
  const byKey = useMemo(() => {
    const map = new Map<string, CalEntry>();
    for (const e of [...woEntries, ...pmEntries])
      map.set(e.kind === "wo" ? e.row.id : e.occ.key, e);
    return map;
  }, [woEntries, pmEntries]);

  // ----- people -----
  /** Person → the sites they belong to (any role: the form offers the same people). */
  const sitesOfPerson = useMemo(() => {
    const map = new Map<string, Set<string>>();
    for (const m of memberships) {
      const p = fieldString(m, "person_id");
      const s = fieldString(m, "site_id");
      if (!p || !s) continue;
      const set = map.get(p) ?? new Set<string>();
      set.add(s);
      map.set(p, set);
    }
    return map;
  }, [memberships]);
  const peopleOfSite = useCallback(
    (siteId: string): PersonOption[] =>
      [...sitesOfPerson.entries()]
        .filter(([p, s]) => s.has(siteId) && names.has(p))
        .map(([id]) => ({ id, name: names.get(id) ?? id }))
        .sort((a, b) => a.name.localeCompare(b.name)),
    [sitesOfPerson, names],
  );
  const teamRows = useMemo((): TeamRow[] => {
    if (mode !== "team") return [];
    const ids = new Set<string>();
    for (const m of memberships) {
      const p = fieldString(m, "person_id");
      const s = fieldString(m, "site_id");
      // Operators and viewers (contracts §68.1) are not planned for; one who holds a work order of
      // the week still gets a row.
      const planned = m.fields.role !== "operator" && m.fields.role !== "viewer";
      if (p && s && sites.includes(s) && planned && names.has(p)) ids.add(p);
    }
    const ownerOf = (e: CalEntry) => (e.kind === "wo" ? e.row.assigneeId : e.occ.assigneeId);
    for (const e of entries) {
      const owner = ownerOf(e);
      if (owner) ids.add(owner);
    }
    const people = [...ids]
      .map((id) => ({ id, name: names.get(id) ?? id }))
      .sort((a, b) => a.name.localeCompare(b.name));
    const rowsOut: TeamRow[] = [...people, { id: null, name: t`Unassigned` }].map((p) => ({
      person: p.id,
      name: p.name,
      byDay: byDay(
        entries.filter((e) => ownerOf(e) === p.id),
        (e) => e.day,
        days,
      ),
    }));
    return rowsOut;
  }, [mode, memberships, sites, names, entries, days, t]);
  // Contracts §69.4: the people grouped under the live teams of the calendar's sites (org-wide
  // ones too), «No team» for the rest, Unassigned last on its own.
  const teamData = useTeams();
  const teamGroups = useMemo((): TeamGroup[] => {
    if (mode !== "team") return [];
    const teams = teamData.live.filter(
      (team) => team.site_id === null || sites.includes(team.site_id),
    );
    const people = teamRows.filter((r) => r.person !== null);
    const groups: TeamGroup[] = [];
    const grouped = new Set<string>();
    for (const team of teams) {
      const rows = people.filter((r) => r.person !== null && team.member_ids.includes(r.person));
      if (rows.length === 0) continue;
      for (const r of rows) if (r.person) grouped.add(r.person);
      groups.push({ key: team.id, name: team.name, rows });
    }
    const loose = people.filter((r) => r.person !== null && !grouped.has(r.person));
    if (loose.length > 0) groups.push({ key: "none", name: t`No team`, rows: loose });
    const unassigned = teamRows.filter((r) => r.person === null);
    groups.push({ key: "unassigned", name: null, rows: unassigned });
    return groups;
  }, [mode, teamData, sites, teamRows, t]);
  // Contracts §88.2: the «Shift» toggle groups the same rows under the live shifts of the
  // calendar's sites instead — a person under each shift they are rostered on some day of the
  // week, «No shift» for the rest, Unassigned last.
  const shiftData = useShifts();
  const byShift = cal.by === "shift";
  const shiftGroups = useMemo((): TeamGroup[] => {
    if (mode !== "team" || !byShift) return [];
    const shifts = shiftData.live.filter((s) => sites.includes(s.site_id));
    const people = teamRows.filter((r) => r.person !== null);
    const groups: TeamGroup[] = [];
    const grouped = new Set<string>();
    for (const shift of shifts) {
      const rows = people.filter(
        (r) =>
          r.person !== null &&
          shiftsOfPerson(shiftData.roster, r.person, days).some((s) => s.id === shift.id),
      );
      if (rows.length === 0) continue;
      for (const r of rows) if (r.person) grouped.add(r.person);
      groups.push({
        key: `shift-${shift.id}`,
        name: `${shift.name} · ${shift.starts}–${shift.ends}`,
        rows,
      });
    }
    const loose = people.filter((r) => r.person !== null && !grouped.has(r.person));
    if (loose.length > 0) groups.push({ key: "no-shift", name: t`No shift`, rows: loose });
    groups.push({
      key: "unassigned",
      name: null,
      rows: teamRows.filter((r) => r.person === null),
    });
    return groups;
  }, [mode, byShift, shiftData, sites, teamRows, days, t]);
  const groups = byShift ? shiftGroups : teamGroups;
  // Contracts §81.3: each person's load of the shown week (the whole replica, not the filters).
  const loadPeople = useMemo(
    () => teamRows.flatMap((r) => (r.person ? [r.person] : [])),
    [teamRows],
  );
  const loads = useTeamLoads(loadPeople, firstDay, viewZone, sites, now, mode === "team");

  // ----- moving -----
  const woTargetOk = useCallback(
    (entry: CalWo, target: DropTarget): boolean => {
      if (!entry.movable) return false;
      const zone = ctx.zoneOf(entry.row.siteId);
      const patch = dropPatch(woMoveOf(entry), target, zone);
      if (!patch) return false;
      if (target.person !== undefined && target.person !== entry.row.assigneeId) {
        if (target.person !== null && !sitesOfPerson.get(target.person)?.has(entry.row.siteId)) {
          return false;
        }
        if (!mayReassign(actor, entry.fields, target.person)) return false;
      }
      return true;
    },
    [ctx, sitesOfPerson, actor],
  );
  const pmTargetOk = useCallback(
    (entry: CalPm, target: DropTarget): boolean => {
      if (!entry.movable) return false;
      if (target.person !== undefined && target.person !== entry.occ.assigneeId) return false;
      return postponePatch(entry.occ, target.day, ctx.zoneOf(entry.occ.siteId)) !== null;
    },
    [ctx],
  );
  const canDrop = useCallback(
    (source: DragSource, target: DropTarget): boolean => {
      const entry = byKey.get(source.id);
      if (!entry) return false;
      return entry.kind === "wo" ? woTargetOk(entry, target) : pmTargetOk(entry, target);
    },
    [byKey, woTargetOk, pmTargetOk],
  );

  const dayText = useCallback(
    (day: string) =>
      new Intl.DateTimeFormat(locale, {
        weekday: "short",
        day: "numeric",
        month: "short",
        timeZone: "UTC",
      }).format(new Date(`${day}T12:00:00Z`)),
    [locale],
  );

  const writeWo = useCallback(
    async (entry: CalWo, target: DropTarget) => {
      const zone = ctx.zoneOf(entry.row.siteId);
      const patch = dropPatch(woMoveOf(entry), target, zone);
      if (!patch) return;
      const number = entry.row.number ?? entry.row.title;
      if (!mayUpdateWorkOrder(actor, entry.fields, patch)) {
        setNote({ text: t`You may not move ${number}.`, stop: true });
        return;
      }
      const problem = schemaProblem("update", patch);
      if (problem) {
        setNote({ text: t`${number} could not be moved: ${problem}`, stop: true });
        return;
      }
      setBusy(true);
      try {
        await sync.write({
          entity: "work_order",
          entity_id: entry.row.id,
          kind: "update",
          payload: patch,
        });
        const when = dayText(target.day);
        const person = target.person;
        const warnings =
          person !== undefined && person !== entry.row.assigneeId
            ? warningsFor(
                warningData,
                person,
                requiredSkillsOf(entry.fields),
                zone,
                typeof patch.due_at === "number" ? patch.due_at : woMoveOf(entry).due,
              ).map((w) => warningText(w, (person && names.get(person)) ?? person ?? ""))
            : [];
        setNote({ text: t`${number} is now due ${when}.`, stop: false, warnings });
        setDialog(null);
      } catch (e) {
        const message = e instanceof Error ? e.message : String(e);
        setNote({ text: t`${number} could not be moved: ${message}`, stop: true });
      } finally {
        setBusy(false);
      }
    },
    [ctx, actor, sync, t, dayText, warningData, warningText, names],
  );
  const writePm = useCallback(
    async (entry: CalPm, day: string) => {
      const patch = postponePatch(entry.occ, day, ctx.zoneOf(entry.occ.siteId));
      const title = entry.occ.title;
      if (!patch) {
        setDialog(null);
        return;
      }
      if (!mayEditPm(actor, entry.fields)) {
        setNote({ text: t`You may not move ${title}.`, stop: true });
        return;
      }
      const problem = pmSchemaProblem("update", patch);
      if (problem) {
        setNote({ text: t`${title} could not be moved: ${problem}`, stop: true });
        return;
      }
      setBusy(true);
      try {
        await sync.write({
          entity: "pm_schedule",
          entity_id: entry.occ.scheduleId,
          kind: "update",
          payload: patch,
        });
        const when = dayText(day);
        setNote({ text: t`The next ${title} is now due ${when}.`, stop: false });
        setDialog(null);
      } catch (e) {
        const message = e instanceof Error ? e.message : String(e);
        setNote({ text: t`${title} could not be moved: ${message}`, stop: true });
      } finally {
        setBusy(false);
      }
    },
    [ctx, actor, sync, t, dayText],
  );
  const onDrop = useCallback(
    (source: DragSource, target: DropTarget) => {
      const entry = byKey.get(source.id);
      if (!entry) return;
      if (entry.kind === "wo") void writeWo(entry, target);
      else setDialog({ kind: "confirm", entry, day: target.day });
    },
    [byKey, writeWo],
  );
  const drag = useCalendarDrag({ canDrop, onDrop });
  const accepts = useCallback(
    (target: DropTarget) => (drag.drag ? canDrop(drag.drag.source, target) : false),
    [drag.drag, canDrop],
  );
  const onMove = useCallback((entry: CalEntry) => setDialog({ kind: "move", entry }), []);

  // ----- words -----
  const def = useWorkOrderListDef({
    personId,
    people: names,
    assets: ctx.assetOptions,
    locations: ctx.locationOptions,
    categories,
    schedules: useMemo(
      () =>
        scheduleStates
          .map((s) => ({ id: s.entity_id, title: fieldString(s, "title") ?? "" }))
          .sort((a, b) => a.title.localeCompare(b.title)),
      [scheduleStates],
    ),
    manager,
    zoneOf: ctx.zoneOf,
  });
  const dayLabel = useCallback(
    (day: string) =>
      new Intl.DateTimeFormat(locale, { weekday: "short", day: "numeric", timeZone: "UTC" }).format(
        new Date(`${day}T12:00:00Z`),
      ),
    [locale],
  );
  const longDay = useCallback(
    (day: string) =>
      new Intl.DateTimeFormat(locale, { dateStyle: "full", timeZone: "UTC" }).format(
        new Date(`${day}T12:00:00Z`),
      ),
    [locale],
  );
  const weekdays = useMemo(
    () =>
      days
        .slice(0, 7)
        .map((d) =>
          new Intl.DateTimeFormat(locale, { weekday: "short", timeZone: "UTC" }).format(
            new Date(`${d}T12:00:00Z`),
          ),
        ),
    [days, locale],
  );
  const periodTitle = useMemo(() => {
    const at = (d: string) => new Date(`${d}T12:00:00Z`);
    if (mode === "month") {
      return new Intl.DateTimeFormat(locale, {
        month: "long",
        year: "numeric",
        timeZone: "UTC",
      }).format(at(anchor));
    }
    const fmt = new Intl.DateTimeFormat(locale, {
      day: "numeric",
      month: "short",
      year: "numeric",
      timeZone: "UTC",
    });
    return typeof fmt.formatRange === "function"
      ? fmt.formatRange(at(firstDay), at(lastDay))
      : `${fmt.format(at(firstDay))} – ${fmt.format(at(lastDay))}`;
  }, [mode, locale, anchor, firstDay, lastDay]);

  const viewLabels: Record<CalView, string> = {
    week: t`Week`,
    month: t`Month`,
    team: t`Team week`,
  };
  const prevLabel =
    mode === "month" ? t`Previous month` : mode === "agenda" ? t`Previous days` : t`Previous week`;
  const nextLabel =
    mode === "month" ? t`Next month` : mode === "agenda" ? t`Next days` : t`Next week`;
  const placedCount = placed.length;
  const plannedCount = pmEntries.length;

  const dialogEntry = dialog?.kind === "move" ? dialog.entry : null;
  const dialogWo = dialogEntry?.kind === "wo" ? dialogEntry : null;

  // Contracts §138.3: the pieces of the toolbar, placed by the screen's width.
  const todayButton = (
    <Button size="sm" onClick={() => setCal({ day: null })} data-testid="cal-today">
      <Trans>Today</Trans>
    </Button>
  );
  const periodHeading = (
    <h2 className="cal-nav__title" data-testid="cal-title">
      {periodTitle}
    </h2>
  );
  const switches = (
    <div className="cal-switches">
      {mode === "team" ? (
        <label className="cal-planned">
          <input
            type="checkbox"
            checked={byShift}
            onChange={(e) => setCal({ by: e.target.checked ? "shift" : null })}
            data-testid="cal-by-shift"
          />
          <span>
            <Trans>Group by shift</Trans>
          </span>
        </label>
      ) : null}
      <label className="cal-planned">
        <input
          type="checkbox"
          checked={cal.planned}
          onChange={(e) => setCal({ planned: e.target.checked })}
          data-testid="cal-planned"
        />
        <span>
          <Trans>Show PM</Trans>
        </span>
      </label>
    </div>
  );
  // Contracts §138.4: the agenda's days hold nothing and nothing is overdue — one state with a way out.
  const agendaEmpty =
    mode === "agenda" && entries.length === 0 && (!days.includes(today) || overdue.length === 0);
  const nearest = agendaEmpty
    ? nearestDay(
        woEntries.map((e) => e.day),
        anchor,
        daySet,
      )
    : null;

  return (
    <div className="cal" data-dragging={drag.drag ? "true" : undefined}>
      <PageHeader
        title={t`Calendar`}
        description={t`Work orders by due date, and planned PM. Drag a work order to another day or person; Move… does the same without dragging.`}
      />
      <div className="cal-toolbar" data-testid="cal-toolbar" data-narrow={narrow || undefined}>
        <div className="cal-nav">
          {/* Contracts §138.3: on a narrow screen one line — ‹ the period › and Today. */}
          {narrow ? null : todayButton}
          <Button
            size="sm"
            aria-label={prevLabel}
            onClick={() => setCal({ day: shiftDay(mode, anchor, -1) })}
            data-testid="cal-prev"
          >
            ‹
          </Button>
          {narrow ? periodHeading : null}
          <Button
            size="sm"
            aria-label={nextLabel}
            onClick={() => setCal({ day: shiftDay(mode, anchor, 1) })}
            data-testid="cal-next"
          >
            ›
          </Button>
          {narrow ? todayButton : periodHeading}
        </div>
        <div className="cal-controls">
          {narrow ? (
            <fieldset className="wo-list__modes cal-views" data-testid="cal-phone-views">
              <legend className="ui-visually-hidden">{t`View`}</legend>
              <button
                type="button"
                className="wo-list__mode"
                aria-pressed={mode !== "team"}
                onClick={() => setCal({ view: null })}
              >
                {t`Days`}
              </button>
              <button
                type="button"
                className="wo-list__mode"
                aria-pressed={mode === "team"}
                onClick={() => setCal({ view: "team" })}
              >
                {viewLabels.team}
              </button>
            </fieldset>
          ) : (
            <fieldset className="wo-list__modes cal-views" data-testid="cal-views">
              <legend className="ui-visually-hidden">{t`View`}</legend>
              {(["week", "month", "team"] as const).map((v) => (
                <button
                  key={v}
                  type="button"
                  className="wo-list__mode"
                  aria-pressed={view === v}
                  onClick={() => setCal({ view: v === "week" ? null : v })}
                >
                  {viewLabels[v]}
                </button>
              ))}
            </fieldset>
          )}
          {mySites.length > 1 ? (
            <Field label={t`Site`} htmlFor="cal-site" className="cal-site">
              <Select
                id="cal-site"
                value={site ?? ""}
                onChange={(e) => setCal({ site: e.target.value || null })}
              >
                <option value="">{t`All my sites`}</option>
                {mySites.map((s) => (
                  <option key={s} value={s}>
                    {siteNames.get(s) ?? s}
                  </option>
                ))}
              </Select>
            </Field>
          ) : null}
          {compact ? null : switches}
        </div>
      </div>
      <FilterBar
        def={def}
        query={query}
        onChange={update}
        rows={placed.map((e) => e.row)}
        rowKey={(r: WoListRow) => r.id}
        title={t`Calendar`}
        searchPlaceholder={t`Number, title or asset`}
        hideChips={implicitStatus ? ["status"] : []}
        panelExtra={compact ? switches : undefined}
        count={
          <>
            <Plural value={placedCount} one="# work order" other="# work orders" />
            {cal.planned ? (
              <>
                {" · "}
                <Plural value={plannedCount} one="# planned PM" other="# planned PM" />
              </>
            ) : null}
          </>
        }
        countTestId="cal-count"
      />
      {note ? (
        <p
          className={note.stop ? "cal-note cal-note--stop" : "cal-note"}
          role={note.stop ? "alert" : "status"}
          data-testid="cal-note"
        >
          {note.text}
          {note.warnings?.map((w) => (
            <span key={w} className="cal-note__warn" data-testid="cal-skill-warning">
              {w}
            </span>
          ))}
        </p>
      ) : null}
      {mode === "team" ? <LoadHelp /> : null}
      {narrow && mode === "team" ? (
        <TeamListView
          days={days}
          groups={groups}
          drag={drag}
          onMove={onMove}
          longDay={longDay}
          loads={loads}
        />
      ) : mode === "agenda" ? (
        <>
          {agendaEmpty ? (
            <EmptyState
              className="cal-empty-days"
              title={<Trans>Nothing planned in these days.</Trans>}
              description={
                nearest ? (
                  <Trans>The nearest work order is due {longDay(nearest)}.</Trans>
                ) : undefined
              }
              action={
                nearest ? (
                  <Button
                    size="sm"
                    onClick={() => setCal({ day: nearest })}
                    data-testid="cal-nearest"
                  >
                    {t`Go to the nearest work order`}
                  </Button>
                ) : undefined
              }
            />
          ) : null}
          <AgendaView
            days={days}
            today={today}
            byDay={entriesByDay}
            drag={drag}
            onMove={onMove}
            longDay={longDay}
            overdue={overdue}
          />
          <UnscheduledTray entries={tray} drag={drag} onMove={onMove} />
        </>
      ) : (
        <div className="cal-layout">
          <div className="cal-main">
            {mode === "week" ? (
              <WeekView
                days={days}
                today={today}
                anchor={anchor}
                byDay={entriesByDay}
                drag={drag}
                accepts={accepts}
                onMove={onMove}
                dayLabel={dayLabel}
                longDay={longDay}
                overdue={overdue}
              />
            ) : mode === "month" ? (
              <MonthView
                days={days}
                today={today}
                anchor={anchor}
                byDay={entriesByDay}
                drag={drag}
                accepts={accepts}
                onMove={onMove}
                dayLabel={dayLabel}
                longDay={longDay}
                weekdays={weekdays}
                onOpenDay={(day) => setDialog({ kind: "day", day })}
              />
            ) : (
              <TeamWeekView
                days={days}
                today={today}
                rows={teamRows}
                groups={groups}
                drag={drag}
                accepts={accepts}
                onMove={onMove}
                dayLabel={dayLabel}
                loads={loads}
              />
            )}
          </div>
          <UnscheduledTray entries={tray} drag={drag} onMove={onMove} />
        </div>
      )}
      {drag.drag ? (
        <div
          ref={drag.ghostRef}
          className="cal-ghost on-board"
          aria-hidden="true"
          data-valid={drag.drag.valid ? "true" : undefined}
          style={{ transform: `translate(${drag.drag.x + 12}px, ${drag.drag.y + 12}px)` }}
        >
          {drag.drag.source.label}
        </div>
      ) : null}
      {dialog?.kind === "move" && dialogEntry ? (
        <MoveDialog
          entry={dialogEntry}
          today={today}
          people={dialogWo ? peopleOfSite(dialogWo.row.siteId) : []}
          mayAssign={dialogWo ? mayReassign(actor, dialogWo.fields, null) : false}
          busy={busy}
          onClose={() => setDialog(null)}
          onSave={(day, person) => {
            if (dialogEntry.kind === "wo") {
              const target: DropTarget = person === undefined ? { day } : { day, person };
              if (!dropPatch(woMoveOf(dialogEntry), target, ctx.zoneOf(dialogEntry.row.siteId))) {
                setDialog(null);
                return;
              }
              void writeWo(dialogEntry, target);
            } else {
              void writePm(dialogEntry, day);
            }
          }}
        />
      ) : null}
      {dialog?.kind === "confirm" ? (
        <PmMoveConfirm
          dayText={dayText(dialog.day)}
          busy={busy}
          onClose={() => setDialog(null)}
          onConfirm={() => void writePm(dialog.entry, dialog.day)}
        />
      ) : null}
      {dialog?.kind === "day" ? (
        <Dialog
          title={longDay(dialog.day)}
          closeLabel={t`Close`}
          onClose={() => setDialog(null)}
          data-testid="cal-day-dialog"
          actions={
            <Button onClick={() => setDialog(null)}>
              <Trans>Close</Trans>
            </Button>
          }
        >
          <DayList
            entries={entriesByDay.get(dialog.day) ?? []}
            drag={drag}
            onMove={(entry) => setDialog({ kind: "move", entry })}
          />
        </Dialog>
      ) : null}
    </div>
  );
}

function woMoveOf(entry: CalWo) {
  const helpers = entry.fields.helper_ids;
  return {
    due: entry.row.due,
    assigneeId: entry.row.assigneeId,
    helperIds: Array.isArray(helpers)
      ? helpers.filter((h): h is string => typeof h === "string")
      : [],
  };
}
