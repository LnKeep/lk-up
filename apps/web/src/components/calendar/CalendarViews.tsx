// The calendar's views (contracts §63.1, §63.4): Week (seven day columns, Monday first, today
// marked, the red Overdue strip on today's column), Month (a 6 × 7 grid, three items a cell and
// "+N more" opening the day), Team week (a row per person and Unassigned, a column per day), the
// phone's day-by-day agenda, and the Unscheduled tray. Every item shows its number, title, asset,
// priority lamp and the assignee's initials, opens its record on a tap, and — when this person may
// move it — drags (pointer events, `useCalendarDrag`) and has Move… (the keyboard and phone way).
// Work orders are solid cards, planned PM is outlined; done and closed work is faded.

import { Plural, Trans, useLingui } from "@lingui/react/macro";
import type { Priority } from "@lkup/schema";
import { Lamp, type LampState } from "@lkup/ui";
import type { ReactNode } from "react";
import { Link } from "react-router";
import { type DropTarget, initials, inMonth, type PmOccurrence } from "../../lib/calendar.ts";
import type { WoListRow } from "../../lib/lists/work-orders.tsx";
import type { PersonLoad } from "../../lib/load.ts";
import { isOpenWork, useWoLabels } from "../../lib/work-orders.tsx";
import { DayHours, LoadSummary } from "./TeamLoad.tsx";
import { type CalendarDrag, type DragSource, targetKey } from "./useCalendarDrag.ts";

/** A work order on the calendar. */
export interface CalWo {
  kind: "wo";
  key: string;
  row: WoListRow;
  fields: Readonly<Record<string, unknown>>;
  /** The day of its due date in its site's zone; null = unscheduled. */
  day: string | null;
  movable: boolean;
  overdue: boolean;
  assigneeName: string;
}

/** A planned PM date on the calendar. */
export interface CalPm {
  kind: "pm";
  key: string;
  occ: PmOccurrence;
  fields: Readonly<Record<string, unknown>>;
  day: string;
  movable: boolean;
  assetLabel: string;
  assigneeName: string;
}

export type CalEntry = CalWo | CalPm;

export function entrySource(entry: CalEntry): DragSource {
  if (entry.kind === "wo") {
    const r = entry.row;
    return { kind: "wo", id: r.id, label: [r.number, r.title].filter(Boolean).join(" · ") };
  }
  return { kind: "pm", id: entry.occ.key, label: entry.occ.title };
}

const LAMP: Record<Priority, { state: LampState; lit: boolean }> = {
  critical: { state: "stop", lit: true },
  high: { state: "warn", lit: true },
  medium: { state: "run", lit: true },
  low: { state: "run", lit: false },
};

export type ItemVariant = "full" | "compact";

/** One work order or planned PM: a card that opens it, drags when movable, with Move…. */
export function CalendarItem({
  entry,
  drag,
  onMove,
  variant = "full",
  draggable = true,
}: {
  entry: CalEntry;
  drag: CalendarDrag;
  onMove: (entry: CalEntry) => void;
  variant?: ItemVariant;
  /** False inside a dialog: Move… only. */
  draggable?: boolean;
}) {
  const { t } = useLingui();
  const labels = useWoLabels();
  const compact = variant === "compact";
  const dragging =
    drag.drag?.source.kind === entry.kind && drag.drag.source.id === entrySource(entry).id;
  const props = drag.sourceProps(entrySource(entry), draggable && entry.movable);
  if (entry.kind === "wo") {
    const r = entry.row;
    const lamp = LAMP[r.priority];
    const title = r.title;
    return (
      <li
        className="cal-item"
        data-kind="wo"
        data-testid="cal-item"
        data-id={r.id}
        data-done={isOpenWork(r.status) ? undefined : "true"}
        data-overdue={entry.overdue ? "true" : undefined}
        data-dragging={dragging ? "true" : undefined}
        {...props}
      >
        <Link to={`/work-orders/${r.id}`} className="cal-item__link" draggable={false}>
          <span className="cal-item__head">
            <Lamp state={lamp.state} lit={lamp.lit} label={labels.priority[r.priority]} />
            <span className="cal-item__num">{r.number ?? t`pending`}</span>
            {entry.assigneeName ? (
              <abbr className="cal-item__who" title={entry.assigneeName}>
                {initials(entry.assigneeName)}
              </abbr>
            ) : null}
          </span>
          <span className="cal-item__title">{title}</span>
          {!compact && r.assetLabel ? (
            <span className="cal-item__asset">{r.assetLabel}</span>
          ) : null}
          {isOpenWork(r.status) ? null : (
            <span className="cal-item__tag">{labels.status[r.status]}</span>
          )}
        </Link>
        {!compact && entry.movable ? (
          <button
            type="button"
            className="cal-item__move"
            onClick={() => onMove(entry)}
            aria-label={t`Move ${title}…`}
            data-testid="cal-move"
          >
            <Trans>Move…</Trans>
          </button>
        ) : null}
      </li>
    );
  }
  const o = entry.occ;
  const lamp = LAMP[o.priority];
  const title = o.title;
  return (
    <li
      className="cal-item"
      data-kind="pm"
      data-testid="cal-pm"
      data-id={o.scheduleId}
      data-forecast={o.forecast ? "true" : undefined}
      data-dragging={dragging ? "true" : undefined}
      {...props}
    >
      <Link to={`/pm/${o.scheduleId}`} className="cal-item__link" draggable={false}>
        <span className="cal-item__head">
          <Lamp state={lamp.state} lit={false} label={labels.priority[o.priority]} />
          <span className="cal-item__num">
            {t({ message: "PM", context: "calendar: planned PM" })}
          </span>
          {entry.assigneeName ? (
            <abbr className="cal-item__who" title={entry.assigneeName}>
              {initials(entry.assigneeName)}
            </abbr>
          ) : null}
        </span>
        <span className="cal-item__title">{title}</span>
        {!compact && entry.assetLabel ? (
          <span className="cal-item__asset">{entry.assetLabel}</span>
        ) : null}
        <span className="cal-item__tag">
          {o.forecast ? <Trans>forecast</Trans> : <Trans>planned</Trans>}
        </span>
      </Link>
      {!compact && entry.movable ? (
        <button
          type="button"
          className="cal-item__move"
          onClick={() => onMove(entry)}
          aria-label={t`Move ${title}…`}
          data-testid="cal-move"
        >
          <Trans>Move…</Trans>
        </button>
      ) : null}
    </li>
  );
}

/** What every view gets. */
export interface ViewProps {
  days: readonly string[];
  today: string;
  /** The day the period was opened on (Month: its month). */
  anchor: string;
  byDay: ReadonlyMap<string, readonly CalEntry[]>;
  drag: CalendarDrag;
  /** Whether the current drag may land on the target. */
  accepts: (target: DropTarget) => boolean;
  onMove: (entry: CalEntry) => void;
  dayLabel: (day: string) => string;
  longDay: (day: string) => string;
}

/** The highlight of a drop target while something is dragged. */
function dropState(drag: CalendarDrag, accepts: ViewProps["accepts"], target: DropTarget) {
  if (!drag.drag) return {};
  const ok = accepts(target);
  const over = targetKey(drag.drag.over) === targetKey(target);
  return {
    "data-accepts": ok ? "true" : undefined,
    "data-over": over && ok ? "true" : undefined,
  };
}

function Items({
  entries,
  drag,
  onMove,
  variant,
  empty,
}: {
  entries: readonly CalEntry[];
  drag: CalendarDrag;
  onMove: (entry: CalEntry) => void;
  variant?: ItemVariant;
  empty?: ReactNode;
}) {
  if (entries.length === 0) return empty ? <p className="cal-empty ui-muted">{empty}</p> : null;
  return (
    <ul className="cal-items">
      {entries.map((e) => (
        <CalendarItem key={e.key} entry={e} drag={drag} onMove={onMove} variant={variant} />
      ))}
    </ul>
  );
}

/** Week: seven columns, Monday first; the Overdue strip on today's column. */
export function WeekView({
  days,
  today,
  byDay,
  drag,
  accepts,
  onMove,
  dayLabel,
  longDay,
  overdue,
}: ViewProps & { overdue: readonly CalEntry[] }) {
  return (
    <ol className="cal-week" data-testid="cal-week">
      {days.map((day) => {
        const target = { day };
        const entries = byDay.get(day) ?? [];
        return (
          <li
            key={day}
            className="cal-day"
            data-cal-drop=""
            data-day={day}
            data-today={day === today ? "true" : undefined}
            data-testid="cal-day"
            aria-label={longDay(day)}
            {...dropState(drag, accepts, target)}
          >
            <h3 className="cal-day__head">
              {dayLabel(day)}
              {day === today ? (
                <span className="cal-day__today">
                  <Trans>Today</Trans>
                </span>
              ) : null}
            </h3>
            {day === today && overdue.length > 0 ? (
              <div className="cal-overdue" data-testid="cal-overdue">
                <p className="cal-overdue__label">
                  <Plural value={overdue.length} one="# overdue" other="# overdue" />
                </p>
                <Items entries={overdue} drag={drag} onMove={onMove} />
              </div>
            ) : null}
            <Items entries={entries} drag={drag} onMove={onMove} />
          </li>
        );
      })}
    </ol>
  );
}

/** Month: a 6 × 7 grid; a cell shows three items and "+N more" opens the day. */
export function MonthView({
  days,
  today,
  anchor,
  byDay,
  drag,
  accepts,
  onMove,
  longDay,
  weekdays,
  onOpenDay,
}: ViewProps & { weekdays: readonly string[]; onOpenDay: (day: string) => void }) {
  const { t } = useLingui();
  return (
    <div className="cal-month" data-testid="cal-month">
      {weekdays.map((w) => (
        <div key={w} className="cal-month__weekday" aria-hidden="true">
          {w}
        </div>
      ))}
      {days.map((day) => {
        const entries = byDay.get(day) ?? [];
        const shown = entries.slice(0, 3);
        const more = entries.length - shown.length;
        const long = longDay(day);
        return (
          <div
            key={day}
            className="cal-cell"
            data-cal-drop=""
            data-day={day}
            data-today={day === today ? "true" : undefined}
            data-outside={inMonth(day, anchor) ? undefined : "true"}
            data-testid="cal-day"
            {...dropState(drag, accepts, { day })}
          >
            <button
              type="button"
              className="cal-cell__date"
              onClick={() => onOpenDay(day)}
              aria-label={t`Open ${long}`}
            >
              {Number(day.slice(8, 10))}
            </button>
            <Items entries={shown} drag={drag} onMove={onMove} variant="compact" />
            {more > 0 ? (
              <button
                type="button"
                className="cal-cell__more"
                onClick={() => onOpenDay(day)}
                data-testid="cal-more"
              >
                <Plural value={more} one="+# more" other="+# more" />
              </button>
            ) : null}
          </div>
        );
      })}
    </div>
  );
}

/** One row of Team week: a person (or Unassigned) and what is theirs each day. */
export interface TeamRow {
  person: string | null;
  name: string;
  byDay: ReadonlyMap<string, readonly CalEntry[]>;
}

/**
 * Contracts §69.4: the people of Team week grouped under their teams — a heading row per team (a
 * person in two teams is under both), «No team» for the others; `name` null = rows without a
 * heading (Unassigned). A heading is not a drop target: dragging stays per person.
 */
export interface TeamGroup {
  key: string;
  name: string | null;
  rows: readonly TeamRow[];
}

/** Team week: rows = people + Unassigned (grouped by team when `groups`), columns = days. */
export function TeamWeekView({
  days,
  today,
  rows,
  groups,
  drag,
  accepts,
  onMove,
  dayLabel,
  loads,
}: Omit<ViewProps, "byDay" | "anchor" | "longDay"> & {
  rows: readonly TeamRow[];
  groups?: readonly TeamGroup[];
  /** Contracts §81.3: each person's load of the week (none on Unassigned). */
  loads?: ReadonlyMap<string, PersonLoad>;
}) {
  const { t } = useLingui();
  const sections: readonly TeamGroup[] = groups ?? [{ key: "all", name: null, rows }];
  return (
    <div className="cal-team" data-testid="cal-team">
      <table className="cal-team__table">
        <caption className="ui-visually-hidden">{t`Team week`}</caption>
        <thead>
          <tr>
            <th scope="col" className="cal-team__name">
              <Trans>Person</Trans>
            </th>
            {days.map((day) => (
              <th
                key={day}
                scope="col"
                className="cal-team__day"
                data-today={day === today ? "true" : undefined}
              >
                {dayLabel(day)}
              </th>
            ))}
          </tr>
        </thead>
        {sections.map((section) => (
          <tbody key={section.key} data-testid="cal-team-group" data-group={section.key}>
            {section.name !== null ? (
              <tr className="cal-team__group">
                <th scope="colgroup" colSpan={days.length + 1} data-testid="cal-team-group-name">
                  {section.name}
                </th>
              </tr>
            ) : null}
            {section.rows.map((row) => {
              const load = row.person ? loads?.get(row.person) : undefined;
              return (
                <tr
                  key={row.person ?? "-"}
                  data-testid="cal-team-row"
                  data-person={row.person ?? ""}
                >
                  <th scope="row" className="cal-team__name">
                    {row.name}
                    {load ? <LoadSummary load={load} /> : null}
                  </th>
                  {days.map((day) => {
                    const dayLoad = load?.days.find((d) => d.day === day);
                    const over = dayLoad !== undefined && dayLoad.minutes > dayLoad.capacity_min;
                    // Contracts §88.2: a day off of the person's shift is greyed.
                    const off = dayLoad?.basis === "day_off";
                    return (
                      <td
                        key={day}
                        className="cal-team__cell"
                        data-cal-drop=""
                        data-day={day}
                        data-person={row.person ?? ""}
                        data-today={day === today ? "true" : undefined}
                        data-overload={over ? "true" : undefined}
                        data-off={off ? "true" : undefined}
                        title={off ? t`Day off` : undefined}
                        data-testid="cal-team-cell"
                        {...dropState(drag, accepts, { day, person: row.person })}
                      >
                        {dayLoad ? <DayHours minutes={dayLoad.minutes} /> : null}
                        <Items entries={row.byDay.get(day) ?? []} drag={drag} onMove={onMove} />
                      </td>
                    );
                  })}
                </tr>
              );
            })}
          </tbody>
        ))}
      </table>
    </div>
  );
}

/**
 * Contracts §81.3: Team week on the phone — a list: each person (under their team), their load
 * of the week on a line under the name, then their items of the week by day, Move… on each.
 */
export function TeamListView({
  days,
  groups,
  drag,
  onMove,
  longDay,
  loads,
}: {
  days: readonly string[];
  groups: readonly TeamGroup[];
  drag: CalendarDrag;
  onMove: (entry: CalEntry) => void;
  longDay: (day: string) => string;
  loads: ReadonlyMap<string, PersonLoad>;
}) {
  return (
    <div className="cal-teamlist" data-testid="cal-teamlist">
      {groups.map((group) => (
        <section key={group.key} className="cal-teamlist__group" data-group={group.key}>
          {group.name !== null ? <h3 className="cal-teamlist__team">{group.name}</h3> : null}
          {group.rows.map((row) => {
            const load = row.person ? loads.get(row.person) : undefined;
            const withItems = days.filter((d) => (row.byDay.get(d) ?? []).length > 0);
            return (
              <section
                key={row.person ?? "-"}
                className="cal-teamlist__person"
                data-person={row.person ?? ""}
                data-testid="cal-teamlist-person"
              >
                <h4 className="cal-teamlist__name">{row.name}</h4>
                {load ? <LoadSummary load={load} compact /> : null}
                {withItems.length === 0 ? (
                  <p className="cal-empty ui-muted">
                    <Trans>Nothing planned.</Trans>
                  </p>
                ) : (
                  withItems.map((day) => (
                    <div key={day} className="cal-teamlist__day" data-day={day}>
                      <p className="cal-teamlist__date">{longDay(day)}</p>
                      <Items entries={row.byDay.get(day) ?? []} drag={drag} onMove={onMove} />
                    </div>
                  ))
                )}
              </section>
            );
          })}
        </section>
      ))}
    </div>
  );
}

/** The phone's agenda: the days as sections, today first; Move… instead of a drag. */
export function AgendaView({
  days,
  today,
  byDay,
  drag,
  onMove,
  longDay,
  overdue,
}: Omit<ViewProps, "accepts" | "anchor" | "dayLabel"> & { overdue: readonly CalEntry[] }) {
  return (
    <div className="cal-agenda" data-testid="cal-agenda">
      {days.includes(today) && overdue.length > 0 ? (
        <section className="cal-agenda__day cal-overdue" data-testid="cal-overdue">
          <h3 className="cal-agenda__head cal-overdue__label">
            <Plural value={overdue.length} one="# overdue" other="# overdue" />
          </h3>
          <Items entries={overdue} drag={drag} onMove={onMove} />
        </section>
      ) : null}
      {days.map((day) => (
        <section
          key={day}
          className="cal-agenda__day"
          data-day={day}
          data-today={day === today ? "true" : undefined}
          data-testid="cal-day"
        >
          <h3 className="cal-agenda__head">
            {day === today ? (
              <span className="cal-day__today">
                <Trans>Today</Trans>
              </span>
            ) : null}
            {longDay(day)}
          </h3>
          <Items
            entries={byDay.get(day) ?? []}
            drag={drag}
            onMove={onMove}
            empty={<Trans>Nothing planned.</Trans>}
          />
        </section>
      ))}
    </div>
  );
}

/** Open work orders with no due date: the side panel, dragged onto a day. */
export function UnscheduledTray({
  entries,
  drag,
  onMove,
}: {
  entries: readonly CalEntry[];
  drag: CalendarDrag;
  onMove: (entry: CalEntry) => void;
}) {
  const { t } = useLingui();
  return (
    <aside className="cal-tray" aria-label={t`Unscheduled`} data-testid="cal-tray">
      <h2 className="cal-tray__head">
        <Trans>Unscheduled</Trans>
        <span className="cal-tray__count">{entries.length}</span>
      </h2>
      <Items
        entries={entries}
        drag={drag}
        onMove={onMove}
        empty={<Trans>Every open work order has a due date.</Trans>}
      />
    </aside>
  );
}

/** The day of a month cell in full, every item with Move…. */
export function DayList({
  entries,
  drag,
  onMove,
}: {
  entries: readonly CalEntry[];
  drag: CalendarDrag;
  onMove: (entry: CalEntry) => void;
}) {
  if (entries.length === 0) {
    return (
      <p className="cal-empty ui-muted">
        <Trans>Nothing planned.</Trans>
      </p>
    );
  }
  return (
    <ul className="cal-items">
      {entries.map((e) => (
        <CalendarItem key={e.key} entry={e} drag={drag} onMove={onMove} draggable={false} />
      ))}
    </ul>
  );
}
