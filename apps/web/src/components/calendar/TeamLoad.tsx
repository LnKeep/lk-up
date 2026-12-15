// Technician load on the calendar (contracts §81.3): each person's planned hours of the week
// against their capacity — «12.5 h of 40 h» with a bar (over 100 % in the stop colour, 80–100 % in
// warn; tokens only) — the hours of each day in Team week with a red edge on a day over its share,
// «n without an estimate» linking to the person's open work orders, and «How is this counted?»
// with the rules of §81.2. The load reads the whole replica (every open work order and schedule of
// the shown sites), not the filter bar: it is the person's week, whatever the filters show.

import { Plural, Trans, useLingui } from "@lingui/react/macro";
import { weeklyCapacityHoursOf } from "@lkup/schema";
import { useMemo } from "react";
import { Link } from "react-router";
import { useOrgSettings } from "../../lib/custom-fields.tsx";
import { EMPTY_QUERY, serializeListQuery, withFilter } from "../../lib/list-query.ts";
import { useListContext } from "../../lib/lists/context.ts";
import { addDays } from "../../lib/lists/dates.ts";
import { WO_LIST_SPEC } from "../../lib/lists/work-orders.tsx";
import { type LoadLevel, loadLevel, loadRows, loadsOf, type PersonLoad } from "../../lib/load.ts";
import { useShifts } from "../../lib/shifts.ts";
import { useLive, useReplica } from "../../sync/replica.ts";
import { useMeterReadings } from "../PmTriggerFields.tsx";

/** The loads of these people in the Monday week `monday`, «today» in `zone`. */
export function useTeamLoads(
  people: readonly string[],
  monday: string,
  zone: string,
  sites: readonly string[],
  now: number,
  on: boolean,
): ReadonlyMap<string, PersonLoad> {
  const workOrders = useLive("work_order");
  const laborRows = useReplica("labor_entry");
  const assets = useLive("asset");
  const schedules = useLive("pm_schedule");
  const persons = useLive("person");
  const settings = useOrgSettings();
  const { readingsOf } = useMeterReadings();
  const ctx = useListContext();
  // Contracts §88.1: a day's capacity by the roster (`capacityOn`).
  const { roster } = useShifts();
  const key = people.join(",");
  const sitesKey = sites.join(",");
  // biome-ignore lint/correctness/useExhaustiveDependencies: `sitesKey` stands for the sites
  const rows = useMemo(
    () =>
      on
        ? loadRows({
            workOrders,
            laborRows,
            assets,
            schedules,
            readingsOf,
            zoneOf: ctx.zoneOf,
            sites,
            from: monday,
            to: addDays(monday, 6),
            now,
            settings,
            roster,
          })
        : null,
    [
      on,
      roster,
      workOrders,
      laborRows,
      assets,
      schedules,
      readingsOf,
      ctx,
      sitesKey,
      monday,
      now,
      settings,
    ],
  );
  // biome-ignore lint/correctness/useExhaustiveDependencies: `key` stands for the people
  return useMemo(() => {
    const out = new Map<string, PersonLoad>();
    if (!rows) return out;
    const capacityOf = new Map(
      persons.map((p) => [
        p.entity_id,
        typeof p.fields.weekly_capacity_min === "number" ? p.fields.weekly_capacity_min : null,
      ]),
    );
    const list = people.map((id) => ({ id, weekly_capacity_min: capacityOf.get(id) ?? null }));
    for (const [k, load] of loadsOf(list, [monday], zone, rows))
      out.set(k.split("|")[0] ?? k, load);
    return out;
  }, [rows, persons, key, monday, zone]);
}

/** `12.5`, `40`: hours with at most one decimal, in the page's language. */
export function useHours(): {
  week: (minutes: number) => string;
  day: (minutes: number) => string;
} {
  const { i18n } = useLingui();
  return useMemo(() => {
    const week = new Intl.NumberFormat(i18n.locale, { maximumFractionDigits: 1 });
    const day = new Intl.NumberFormat(i18n.locale, {
      minimumFractionDigits: 1,
      maximumFractionDigits: 1,
    });
    return {
      week: (minutes: number) => week.format(Math.round(minutes / 6) / 10),
      day: (minutes: number) => day.format(Math.round(minutes / 6) / 10),
    };
  }, [i18n.locale]);
}

/** The work order list of a person's open work, by due date. */
export function openWorkHref(personId: string): string {
  let q = withFilter(EMPTY_QUERY, "assignee", [personId]);
  q = withFilter(q, "status", ["open", "in_progress", "on_hold"]);
  return `/work-orders?${serializeListQuery({ ...q, sort: { key: "due", dir: "asc" } }, WO_LIST_SPEC)}`;
}

/** «12.5 h of 40 h», the bar, and what is typical or without an estimate. */
export function LoadSummary({ load, compact }: { load: PersonLoad; compact?: boolean }) {
  const { t } = useLingui();
  const hours = useHours();
  const level: LoadLevel = loadLevel(load.minutes, load.capacity_min);
  const planned = hours.week(load.minutes);
  const capacity = hours.week(load.capacity_min);
  const pct = load.capacity_min > 0 ? Math.min(100, (load.minutes / load.capacity_min) * 100) : 100;
  return (
    <span
      className="cal-load"
      data-level={level}
      data-person={load.person_id}
      data-compact={compact ? "true" : undefined}
      data-testid="cal-load"
    >
      <span className="cal-load__text" data-testid="cal-load-text">
        {t`${planned} h of ${capacity} h`}
      </span>
      <span className="cal-load__bar" aria-hidden="true">
        <span
          className="cal-load__fill"
          style={{ width: `${load.minutes > 0 ? Math.max(pct, 2) : 0}%` }}
        />
      </span>
      {level === "over" ? (
        <span className="ui-visually-hidden">
          <Trans>Over capacity</Trans>
        </span>
      ) : null}
      {load.typical > 0 || load.no_estimate > 0 ? (
        <span className="cal-load__notes">
          {load.typical > 0 ? (
            <span className="cal-load__note" data-testid="cal-load-typical">
              <Plural value={load.typical} one="# by Typical" other="# by Typical" />
            </span>
          ) : null}
          {load.no_estimate > 0 ? (
            <Link
              to={openWorkHref(load.person_id)}
              className="cal-load__note cal-load__missing"
              data-testid="cal-load-missing"
            >
              <Plural
                value={load.no_estimate}
                one="# without an estimate"
                other="# without an estimate"
              />
            </Link>
          ) : null}
        </span>
      ) : null}
    </span>
  );
}

/** «3.0 h» in a Team week cell when the day has load. */
export function DayHours({ minutes }: { minutes: number }) {
  const hours = useHours();
  if (minutes <= 0) return null;
  const text = hours.day(minutes);
  return (
    <span className="cal-load__day" data-testid="cal-day-hours">
      <Trans>{text} h</Trans>
    </span>
  );
}

/** «How is this counted?»: the rules of contracts §81.2, as a disclosure under the toolbar. */
export function LoadHelp() {
  const settings = useOrgSettings();
  const hours = weeklyCapacityHoursOf(settings);
  return (
    <details className="cal-load-help" data-testid="cal-load-help">
      <summary>
        <Trans>How is this counted?</Trans>
      </summary>
      <ul>
        <li>
          <Trans>
            A person's hours are their open, in progress and on hold work orders due in the week,
            and the planned PM of schedules assigned to them, on the day each is due.
          </Trans>
        </li>
        <li>
          <Trans>
            A work order counts its estimate less the time already logged on it. Without an estimate
            it counts its Typical (the average of similar done work orders); with neither it counts
            nothing and shows as without an estimate.
          </Trans>
        </li>
        <li>
          <Trans>
            Planned PM counts the schedule's estimate, else the Typical of its past work orders.
          </Trans>
        </li>
        <li>
          <Trans>Work orders overdue from earlier weeks count today, in this week only.</Trans>
        </li>
        <li>
          <Trans>Only the assignee's hours count: helpers carry no load yet.</Trans>
        </li>
        <li>
          <Trans>
            Capacity is the person's Hours per week (Settings → People), else the organization's
            default of {hours} h, shared evenly by the working days.
          </Trans>
        </li>
        <li>
          <Trans>
            A person on a shift (Settings → Shifts) has the length of their shift on its days
            instead, and nothing on their days off; a night shift counts on the day it starts.
          </Trans>
        </li>
      </ul>
    </details>
  );
}
