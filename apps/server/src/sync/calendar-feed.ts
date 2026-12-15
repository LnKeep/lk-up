// The calendar link's feed (contracts §158): the iCalendar document of ONE person's work, built
// from the authority's state at the moment of the request. *Mine* is the scan landing's «My work»
// (§153.5): the order's `assignee_id` is the person — a helper, the person's team and unassigned
// work are not mine. Two kinds of item, both only if the person may read the record (the
// bootstrap's read predicate, `canReadState`):
//
//  - the open work orders (`open`, `in_progress`, `on_hold`) with a due date in the window;
//  - the planned dates of the person's calendar PM schedules (fixed, floating) in the window,
//    except a date whose work order exists already (that order is the first kind) or that an
//    absorber covers (§98). Meter schedules have no date; their generated orders are the first kind.
//
// The window is `[today − 7 days, today + 90 days]` by the order's due DAY in its **site's** zone.
// A due date is a calendar day, not an hour (the form stores the end of the day in the site's zone,
// §20), so every event is an all-day event: `DATE` values carry no zone, there is no `VTIMEZONE`,
// and nothing is left for a calendar app to convert. A planned PM date has the UID of the work
// order the generator will make for it (`pmWorkOrderId`), so when it becomes the order the event is
// replaced, not doubled. Only structured facts go in — never an order's description, cause, action,
// comments, costs, labour, parts or checklist.

import {
  floatingNext,
  occurrenceAfter,
  type PmGroupView,
  type Priority,
  pmCoverOf,
  pmCurrentDue,
  pmPlanOf,
  pmZone,
} from "@lkup/schema";
import type { EditableState, EntityState } from "@lkup/sync";
import { type IcsEvent, type IcsProp, icsDate, icsText, icsUtc, writeCalendar } from "./ics.ts";
import { OPEN_WO_STATUSES, siteClock } from "./notify-rules.ts";
import { notifyLocale } from "./notify-texts.ts";
import { pmGroupViewOf, pmWorkOrderId } from "./pm.ts";
import type { SyncRuntime } from "./runtime.ts";

/** How far ahead the feed looks, in days. */
export const CALENDAR_DAYS_AHEAD = 90;
/** How far back an open order still shows (just overdue work stays on the calendar), in days. */
export const CALENDAR_DAYS_BACK = 7;
/** Most dates one schedule is walked through while it is brought to the window. */
const PM_STEPS_MAX = 1000;
const DAY_MS = 86_400_000;

type Lang = "en" | "es";
type Fields = Readonly<Record<string, unknown>>;

/** The few words of the feed, in the person's language (as the notifications' EN / ES). */
const TEXT: Record<
  Lang,
  {
    priority: string;
    status: string;
    machine: string;
    planned: string;
    plannedNote: string;
    pm: string;
    order: string;
    priorities: Record<string, string>;
    statuses: Record<string, string>;
  }
> = {
  en: {
    priority: "Priority",
    status: "Status",
    machine: "Machine",
    planned: "Planned",
    plannedNote: "Planned preventive maintenance: the work order is made ahead of the date.",
    pm: "PM",
    order: "Work order",
    priorities: { critical: "Critical", high: "High", medium: "Medium", low: "Low" },
    statuses: { open: "Open", in_progress: "In progress", on_hold: "On hold" },
  },
  es: {
    priority: "Prioridad",
    status: "Estado",
    machine: "Máquina",
    planned: "Planificado",
    plannedNote:
      "Mantenimiento preventivo planificado: la orden de trabajo se crea antes de la fecha.",
    pm: "MP",
    order: "Orden de trabajo",
    priorities: { critical: "Crítica", high: "Alta", medium: "Media", low: "Baja" },
    statuses: { open: "Abierta", in_progress: "En curso", on_hold: "En espera" },
  },
};

/** RFC 5545 `PRIORITY`: 1–4 high, 5 normal, 6–9 low. */
const ICS_PRIORITY: Record<Priority, number> = { critical: 1, high: 3, medium: 5, low: 9 };

function str(fields: Fields | undefined, key: string): string | null {
  const v = fields?.[key];
  return typeof v === "string" && v !== "" ? v : null;
}

function num(fields: Fields | undefined, key: string): number | null {
  const v = fields?.[key];
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

function live(state: EntityState | undefined): state is EditableState {
  return state?.cls === "editable" && !state.fields.deleted_at;
}

/** `YYYY-MM-DD` moved by `days` calendar days. */
export function shiftDate(date: string, days: number): string {
  const [y, m, d] = date.split("-").map(Number);
  return new Date(Date.UTC(y ?? 1970, (m ?? 1) - 1, (d ?? 1) + days)).toISOString().slice(0, 10);
}

function priorityOf(fields: Fields): Priority {
  const p = fields.priority;
  return p === "critical" || p === "high" || p === "low" ? p : "medium";
}

interface Item {
  day: string;
  uid: string;
  summary: string;
  lines: string[];
  url: string | null;
  priority: Priority;
  modified: number | null;
  category: string;
}

/**
 * The feed of one person as an iCalendar document at `now`; null when the person has no actor
 * (no membership: the token is refused before this is asked).
 */
export function buildCalendarFeed(
  runtime: SyncRuntime,
  personId: string,
  now: number,
): string | null {
  const store = runtime.authority.store;
  const actor = runtime.authority.getActor(personId);
  if (!actor) return null;
  const me = store.get("person", personId);
  const lang: Lang = notifyLocale(me?.cls === "editable" ? str(me.fields, "locale") : null);
  const text = TEXT[lang];
  const base = runtime.linkUrl()?.replace(/\/+$/, "") ?? null;

  const zones = new Map<string, string>();
  const zoneOf = (siteId: string): string => {
    let zone = zones.get(siteId);
    if (zone === undefined) {
      const site = store.get("site", siteId);
      zone = pmZone(site?.cls === "editable" ? site.fields.timezone : null);
      zones.set(siteId, zone);
    }
    return zone;
  };
  const windowOf = (zone: string): { from: string; to: string } => ({
    from: siteClock(now - CALENDAR_DAYS_BACK * DAY_MS, zone).date,
    to: siteClock(now + CALENDAR_DAYS_AHEAD * DAY_MS, zone).date,
  });

  const machineOf = (assetId: string | null): { name: string; label: string } | null => {
    const asset = assetId ? store.get("asset", assetId) : undefined;
    if (!live(asset)) return null;
    const name = str(asset.fields, "name") ?? "";
    const code = str(asset.fields, "code");
    return { name, label: code ? `${name} (${code})` : name };
  };
  const summaryOf = (head: string, machine: { name: string } | null): string =>
    machine?.name ? `${head} — ${machine.name}` : head;

  const items: Item[] = [];

  // ----- the work orders -----
  for (const wo of store.scan("work_order")) {
    if (!live(wo) || wo.fields.assignee_id !== personId) continue;
    const status = String(wo.fields.status ?? "open");
    const due = num(wo.fields, "due_at");
    if (due === null || !(OPEN_WO_STATUSES as readonly string[]).includes(status)) continue;
    const siteId = str(wo.fields, "site_id");
    if (!siteId || !runtime.canReadState(actor, wo)) continue;
    const zone = zoneOf(siteId);
    const day = siteClock(due, zone).date;
    const win = windowOf(zone);
    if (day < win.from || day > win.to) continue;
    const machine = machineOf(str(wo.fields, "asset_id"));
    const priority = priorityOf(wo.fields);
    const head = [str(wo.fields, "number"), str(wo.fields, "title") ?? ""]
      .filter((p) => p !== null && p !== "")
      .join(" ");
    const lines = [
      `${text.priority}: ${text.priorities[priority]}`,
      `${text.status}: ${text.statuses[status] ?? status}`,
    ];
    if (machine) lines.push(`${text.machine}: ${machine.label}`);
    items.push({
      day,
      uid: `${wo.entity_id}@lkup`,
      summary: summaryOf(head, machine),
      lines,
      url: base ? `${base}/work-orders/${wo.entity_id}` : null,
      priority,
      modified: num(wo.fields, "updated_at"),
      category: wo.fields.type === "preventive" ? text.pm : text.order,
    });
  }

  // ----- the planned PM dates -----
  let groups: PmGroupView | null = null;
  for (const schedule of store.scan("pm_schedule")) {
    if (!live(schedule) || schedule.fields.assignee_id !== personId) continue;
    const plan = pmPlanOf(schedule.fields);
    const siteId = str(schedule.fields, "site_id");
    if (!plan?.active || !siteId || !runtime.canReadState(actor, schedule)) continue;
    groups ??= pmGroupViewOf(store);
    const zone = zoneOf(siteId);
    const win = windowOf(zone);
    const machine = machineOf(str(schedule.fields, "asset_id"));
    const priority = priorityOf(schedule.fields);
    const title = str(schedule.fields, "title") ?? "";
    let due = pmCurrentDue(plan, groups.lastDue(schedule.entity_id), zone);
    for (let i = 0; i < PM_STEPS_MAX; i += 1) {
      const day = siteClock(due, zone).date;
      if (day > win.to) break;
      if (
        day >= win.from &&
        !groups.generated(schedule.entity_id, due) &&
        pmCoverOf(groups, schedule.entity_id, due) === null
      ) {
        const lines = [
          `${text.priority}: ${text.priorities[priority]}`,
          `${text.status}: ${text.planned}`,
        ];
        if (machine) lines.push(`${text.machine}: ${machine.label}`);
        lines.push(text.plannedNote);
        items.push({
          day,
          uid: `${pmWorkOrderId(schedule.entity_id, due)}@lkup`,
          summary: summaryOf(`${text.pm}: ${title}`, machine),
          lines,
          url: base ? `${base}/pm/${schedule.entity_id}` : null,
          priority,
          modified: num(schedule.fields, "updated_at"),
          category: text.pm,
        });
      }
      const next =
        plan.mode === "fixed"
          ? occurrenceAfter(plan.start_at, due, plan.interval_count, plan.interval_unit, zone)
          : floatingNext(due, plan.start_at, due, plan.interval_count, plan.interval_unit, zone);
      if (next <= due) break;
      due = next;
    }
  }

  items.sort((a, b) => (a.day === b.day ? (a.uid < b.uid ? -1 : 1) : a.day < b.day ? -1 : 1));

  const stamp = icsUtc(now);
  const events: IcsEvent[] = items.map((item) => {
    const lines = item.url ? [...item.lines, item.url] : item.lines;
    const props: IcsProp[] = [
      { name: "DTSTAMP", value: stamp },
      { name: "DTSTART", params: ";VALUE=DATE", value: icsDate(item.day) },
      { name: "DTEND", params: ";VALUE=DATE", value: icsDate(shiftDate(item.day, 1)) },
      { name: "SUMMARY", value: icsText(item.summary) },
      { name: "DESCRIPTION", value: icsText(lines.join("\n")) },
    ];
    if (item.url) props.push({ name: "URL", value: item.url });
    props.push(
      { name: "PRIORITY", value: String(ICS_PRIORITY[item.priority]) },
      { name: "STATUS", value: "CONFIRMED" },
      { name: "TRANSP", value: "TRANSPARENT" },
      { name: "CATEGORIES", value: icsText(item.category) },
    );
    if (item.modified !== null) props.push({ name: "LAST-MODIFIED", value: icsUtc(item.modified) });
    return { uid: item.uid, props };
  });

  let plant = "";
  for (const org of store.scan("org")) {
    if (live(org)) {
      plant = str(org.fields, "name") ?? "";
      break;
    }
  }
  return writeCalendar({
    props: [
      { name: "PRODID", value: "-//LineKeeper Up//Calendar link//EN" },
      { name: "CALSCALE", value: "GREGORIAN" },
      { name: "METHOD", value: "PUBLISH" },
      {
        name: "X-WR-CALNAME",
        value: icsText(plant ? `LineKeeper Up — ${plant}` : "LineKeeper Up"),
      },
      { name: "REFRESH-INTERVAL", params: ";VALUE=DURATION", value: "PT1H" },
      { name: "X-PUBLISHED-TTL", value: "PT1H" },
    ],
    events,
  });
}
