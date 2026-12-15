// PM by meter on the screens (contracts §54) as pure functions: the schedule form's trigger
// (Calendar or Meter: the asset's counter meter, "Every N <unit>", "First due at" — "Next due at"
// on an existing schedule — and "Open the work order N <unit> early") ↔ payload, the patch an edit
// sends, the checks before the schema, and what the schedule, the meter and the list show: the
// counter's total, its rate per day and the forecast of each due value (`@lkup/schema` meters).

import {
  counterTotal,
  type MeterPoint,
  meterForecast,
  meterRate,
  type PmMode,
  pmMeterDue,
  pmMeterPlanOf,
  pmMeterUpcoming,
} from "@lkup/schema";
import type { Payload } from "@lkup/sync";
import type { MeterRow } from "./meters.ts";

export type PmTrigger = "calendar" | "meter";

/** The trigger inputs: numbers as typed (`""` = none). */
export interface PmTriggerValues {
  trigger: PmTrigger;
  meter_id: string;
  meter_interval: string;
  /** New schedule: "First due at" (the form prefills the total + N); existing: "Next due at". */
  meter_due: string;
  meter_lead: string;
}

export function emptyTrigger(): PmTriggerValues {
  return { trigger: "calendar", meter_id: "", meter_interval: "", meter_due: "", meter_lead: "0" };
}

/** A number as typed: a comma decimal and spaces accepted; null for empty or unreadable. */
export function parseAmount(text: string): number | null {
  const trimmed = text.replace(/\s+/g, "").replace(",", ".");
  if (trimmed === "") return null;
  const value = Number(trimmed);
  return Number.isFinite(value) ? value : null;
}

/** A meter value as a person reads it: up to three decimals, no trailing zeros. */
export function formatAmount(value: number): string {
  return Number.isInteger(value) ? String(value) : String(Number(value.toFixed(3)));
}

function amountText(value: unknown): string {
  return typeof value === "number" && Number.isFinite(value) ? formatAmount(value) : "";
}

/** The trigger prefilled from a schedule's fields. */
export function triggerFromSchedule(fields: Readonly<Record<string, unknown>>): PmTriggerValues {
  if (fields.mode !== "meter") return emptyTrigger();
  return {
    trigger: "meter",
    meter_id: typeof fields.meter_id === "string" ? fields.meter_id : "",
    meter_interval: amountText(fields.meter_interval),
    meter_due: amountText(fields.meter_due),
    meter_lead: amountText(fields.meter_lead) || "0",
  };
}

/** The meter fields a create carries (`mode: "meter"`); empty for a calendar trigger. */
export function triggerCreateFields(t: PmTriggerValues): Payload {
  if (t.trigger !== "meter") return {};
  const payload: Payload = {
    mode: "meter",
    meter_id: t.meter_id,
    meter_interval: parseAmount(t.meter_interval),
    meter_lead: parseAmount(t.meter_lead) ?? 0,
  };
  const due = parseAmount(t.meter_due);
  if (due !== null) payload.meter_due = due;
  return payload;
}

/**
 * The trigger's part of an edit: only what changed. Switching to Meter writes the mode and every
 * meter field; switching back to the calendar writes `calendarMode` and clears them (the
 * authority refuses a calendar schedule that keeps them, `pm_meter_invalid`).
 */
export function triggerPatch(
  before: PmTriggerValues,
  after: PmTriggerValues,
  calendarMode: PmMode,
): Payload {
  if (after.trigger !== "meter") {
    if (before.trigger !== "meter") return {};
    return {
      mode: calendarMode,
      meter_id: null,
      meter_interval: null,
      meter_due: null,
      meter_lead: 0,
    };
  }
  if (before.trigger !== "meter") {
    const fields = triggerCreateFields(after);
    if (!("meter_due" in fields)) fields.meter_due = null;
    return fields;
  }
  const patch: Payload = {};
  if (before.meter_id !== after.meter_id) patch.meter_id = after.meter_id;
  for (const key of ["meter_interval", "meter_due", "meter_lead"] as const) {
    const was = parseAmount(before[key]);
    const now = parseAmount(after[key]);
    if (was !== now) patch[key] = key === "meter_lead" ? (now ?? 0) : now;
  }
  return patch;
}

export type TriggerProblem =
  | "asset_needed"
  | "meter_required"
  | "meter_interval_invalid"
  | "meter_due_invalid"
  | "meter_lead_invalid";

export type TriggerErrors = Partial<Record<keyof PmTriggerValues, TriggerProblem>>;

/** The trigger's checks before the schema (wording lives in the page). */
export function checkTrigger(t: PmTriggerValues, assetId: string): TriggerErrors {
  const errors: TriggerErrors = {};
  if (t.trigger !== "meter") return errors;
  // Either order (phone test 0.13.0, finding 8a): picking a meter sets its asset, so the meter is
  // what is missing; an asset missing beside a chosen meter is left over from an edit.
  if (t.meter_id === "") errors.meter_id = "meter_required";
  else if (assetId === "") errors.meter_id = "asset_needed";
  const interval = parseAmount(t.meter_interval);
  if (interval === null || interval <= 0) errors.meter_interval = "meter_interval_invalid";
  if (t.meter_due.trim() !== "" && parseAmount(t.meter_due) === null) {
    errors.meter_due = "meter_due_invalid";
  }
  const lead = parseAmount(t.meter_lead);
  if (t.meter_lead.trim() !== "" && (lead === null || lead < 0)) {
    errors.meter_lead = "meter_lead_invalid";
  }
  return errors;
}

/** The live counter meters of an asset (a meter schedule follows only a counter, decision 5). */
export function counterMetersOf(meters: readonly MeterRow[], assetId: string): MeterRow[] {
  return meters
    .filter((m) => m.asset_id === assetId && m.kind === "counter")
    .sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
}

/** A counter the form offers, with its asset's label ("A-0007 · Filler"). */
export interface MeterChoice {
  meter: MeterRow;
  asset: string;
}

/**
 * The counters of every asset the manager may schedule (`assets`: id → label), by asset label and
 * then name — the Meter pick before an asset is chosen (phone test 0.13.0, finding 8a).
 */
export function meterChoices(
  meters: readonly MeterRow[],
  assets: ReadonlyMap<string, string>,
): MeterChoice[] {
  const out: MeterChoice[] = [];
  for (const meter of meters) {
    const asset = assets.get(meter.asset_id);
    if (meter.kind === "counter" && asset !== undefined) out.push({ meter, asset });
  }
  return out.sort(
    (a, b) =>
      a.asset.localeCompare(b.asset) ||
      a.meter.asset_id.localeCompare(b.meter.asset_id) ||
      a.meter.name.localeCompare(b.meter.name) ||
      a.meter.id.localeCompare(b.meter.id),
  );
}

/**
 * What the Meter pick becomes when the asset changes (finding 8a): a meter of another asset (or
 * of none) is dropped, and the new asset's only counter, if it has exactly one, takes its place;
 * with nothing chosen that only counter is picked by itself. A meter this device does not have
 * (yet: just created, or gone) is left as it is. Null: nothing changes.
 */
export function meterForAsset(
  meters: readonly MeterRow[],
  meterId: string,
  assetId: string,
): { meter_id: string; dropped: MeterRow | null } | null {
  const own = assetId === "" ? [] : counterMetersOf(meters, assetId);
  const only = own.length === 1 ? (own[0]?.id ?? "") : "";
  if (meterId === "") return only === "" ? null : { meter_id: only, dropped: null };
  const chosen = meters.find((m) => m.id === meterId);
  if (!chosen || chosen.asset_id === assetId) return null;
  return { meter_id: only, dropped: chosen };
}

/** Where a counter stands: its total, the rate per day, and a forecast function. */
export interface MeterStanding {
  total: number | null;
  rate: number | null;
  /** When the counter is expected to reach `value` (null: not enough readings, or it stands still). */
  forecast(value: number): number | null;
}

export function standingOf(readings: readonly MeterPoint[]): MeterStanding {
  return {
    total: counterTotal(readings),
    rate: meterRate(readings),
    forecast: (value) => meterForecast(readings, value),
  };
}

/** What the schedule page, the meter page and the list say about a meter schedule. */
export interface MeterDue {
  meter_id: string;
  interval: number;
  lead: number;
  /** The value the next work order answers; null until the meter has a reading. */
  due: number | null;
  total: number | null;
  /** The total has reached the due value (the work order is due or overdue). */
  reached: boolean;
  /** The forecast of the due value; null when reached or without a rate. */
  forecast: number | null;
  /** The next five due values, each with its forecast. */
  upcoming: Array<{ value: number; forecast: number | null }>;
}

/** A meter schedule's due value and forecasts from its fields and its meter's readings. */
export function meterDueOf(
  fields: Readonly<Record<string, unknown>>,
  readings: readonly MeterPoint[],
  count = 5,
): MeterDue | null {
  const plan = pmMeterPlanOf(fields);
  if (!plan) return null;
  const standing = standingOf(readings);
  const due = pmMeterDue(plan, standing.total);
  const reached = due !== null && standing.total !== null && standing.total >= due;
  return {
    meter_id: plan.meter_id,
    interval: plan.interval,
    lead: plan.lead,
    due,
    total: standing.total,
    reached,
    forecast: due === null || reached ? null : standing.forecast(due),
    upcoming:
      due === null
        ? []
        : pmMeterUpcoming(due, plan.interval, count).map((value) => ({
            value,
            forecast:
              standing.total !== null && standing.total >= value ? null : standing.forecast(value),
          })),
  };
}

/**
 * The next due value among the active schedules that follow a meter — the chart's threshold and
 * the meter page's "Next due" (the lowest one; a reached one first, it is the most urgent).
 */
export function nearestMeterDue<
  T extends { entity_id: string; fields: Readonly<Record<string, unknown>> },
>(
  schedules: readonly T[],
  meterId: string,
  readings: readonly MeterPoint[],
): (MeterDue & { schedule: T }) | null {
  let best: (MeterDue & { schedule: T }) | null = null;
  for (const schedule of schedulesOfMeter(schedules, meterId)) {
    if (schedule.fields.active === false) continue;
    const due = meterDueOf(schedule.fields, readings);
    if (!due || due.due === null) continue;
    if (!best || best.due === null || due.due < best.due) best = { ...due, schedule };
  }
  return best;
}

/** The meter schedules (live, of any state) that follow a meter. */
export function schedulesOfMeter<T extends { fields: Readonly<Record<string, unknown>> }>(
  schedules: readonly T[],
  meterId: string,
): T[] {
  return schedules.filter(
    (s) =>
      s.fields.deleted_at == null && s.fields.mode === "meter" && s.fields.meter_id === meterId,
  );
}
