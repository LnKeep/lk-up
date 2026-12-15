// PM by meter (contracts §54; plan 6.1 П1): the planning of `mode: "meter"` schedules, beside the
// calendar planner of `pm.ts`, which hands such a schedule here and commits the step the same way
// (instance-signed ops, derived ids, repeated until nothing is left).
//
// A meter schedule follows a live counter meter of its asset. Its step at a moment:
// - `meter_due` null (a schedule written without "First due at") → write the total + the interval
//   once the meter has a reading;
// - the schedule's last work order still open (not done, closed or deleted) → nothing;
// - the counter's total has reached `meter_due − meter_lead` → one `work_order` create (`type:
//   preventive`, `source_pm_id`, the checklist, "Due at <meter_due> <unit> (reading <total> on
//   <date>)") and one `pm_schedule` update (`last_work_order_id`, `meter_due` moved on by whole
//   intervals until it is above the total — a jump over several intervals makes one work order,
//   decision 5 of Part X).
// The work order's id derives from the schedule and the `meter_due` it answers, its time part from
// the reading that crossed the threshold; the op ids from the same plus, for the schedule update,
// the op ids of the clocks of `meter_due` and `meter_id` (a manager's "Next due at" is a new
// decision). Two runners, two ticks or a restart propose the very same ops, and the authority
// answers a repeated op id without logging it.

import { createHash } from "node:crypto";
import {
  counterTotals,
  instantOf,
  type MeterPoint,
  meterCrossing,
  meterDueAfter,
  meterForecast,
  pmMeterDue,
  pmMeterPlanOf,
  pmZone,
  requireScanOf,
  wallOf,
} from "@lkup/schema";
import { derivedUlidOf, type EntityState, type Payload } from "@lkup/sync";
import {
  type PmStateView,
  type PmStep,
  type PmWrite,
  pmChecklistOf,
  pmSkillsOf,
  pmTeamOf,
} from "./pm.ts";
import { pmRoundWrites } from "./pm-rounds.ts";

function derivedUlid(timeMs: number, key: string): string {
  return derivedUlidOf(timeMs, createHash("sha256").update(key).digest());
}

/** The id of the work order a meter schedule generates for the `meter_due` it answers. */
export function pmMeterWorkOrderId(
  scheduleId: string,
  meterDue: number,
  crossedAt: number,
): string {
  return derivedUlid(crossedAt, `pm|${scheduleId}|meter|${meterDue}|work_order`);
}

function str(value: unknown): string | null {
  return typeof value === "string" && value !== "" ? value : null;
}

function clockOf(state: EntityState, field: string): string {
  return state.cls === "editable" ? (state._clocks[field]?.op_id ?? "-") : "-";
}

/** Whether a work order is finished for the one-open-at-a-time rule (done, closed or deleted). */
function isFinished(fields: Readonly<Record<string, unknown>>): boolean {
  return fields.deleted_at != null || fields.status === "done" || fields.status === "closed";
}

/** The meter's readings as the analytics read them (retracted ones marked). */
export function meterPointsOf(state: PmStateView, meterId: string): MeterPoint[] {
  const out: MeterPoint[] = [];
  for (const row of state.scan("meter_reading")) {
    if (row.cls !== "row" || row.fields.meter_id !== meterId) continue;
    const { value, read_at } = row.fields;
    if (typeof value !== "number" || typeof read_at !== "number") continue;
    out.push({
      id: row.entity_id,
      value,
      read_at,
      reset: row.fields.reset === true,
      retracted: row.retracted_by !== null,
    });
  }
  return out;
}

/** A value as a person reads it: up to three decimals, no trailing zeros. */
export function formatMeterNumber(value: number): string {
  return Number.isInteger(value) ? String(value) : String(Number(value.toFixed(3)));
}

function isoDate(ms: number, zone: string): string {
  const w = wallOf(ms, zone);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${w.y}-${pad(w.mo)}-${pad(w.d)}`;
}

function endOfDay(ms: number, zone: string): number {
  return instantOf({ ...wallOf(ms, zone), h: 23, mi: 59, s: 59, ms: 999 }, zone);
}

/** "Due at 250 h (reading 262 on 2026-10-14)." */
export function pmMeterDescription(
  due: number,
  unit: string,
  total: number,
  readAt: number,
  zone: string,
): string {
  const u = unit === "" ? "" : ` ${unit}`;
  return `Due at ${formatMeterNumber(due)}${u} (reading ${formatMeterNumber(total)} on ${isoDate(readAt, zone)}).`;
}

/**
 * The next step of one `mode: "meter"` schedule at `now`, or null when it has nothing to do (or
 * cannot run: paused, its meter deleted, no longer a counter or moved to another asset).
 */
export function planPmMeterStep(
  state: PmStateView,
  schedule: EntityState,
  now: number,
): PmStep | null {
  if (schedule.cls !== "editable" || schedule.fields.deleted_at != null) return null;
  const f = schedule.fields;
  const plan = pmMeterPlanOf(f);
  const siteId = str(f.site_id);
  if (!plan?.active || !siteId) return null;
  const meter = state.get("meter", plan.meter_id);
  if (meter?.cls !== "editable" || meter.fields.deleted_at != null) return null;
  if ((meter.fields.kind ?? "counter") !== "counter") return null;
  const assetId = str(f.asset_id);
  if (!assetId || meter.fields.asset_id !== assetId) return null;
  const totals = counterTotals(meterPointsOf(state, plan.meter_id));
  const last = totals.at(-1);
  if (!last) return null;
  const total = last.total;
  const id = schedule.entity_id;
  const stamp = `${clockOf(schedule, "meter_due")}|${clockOf(schedule, "meter_id")}`;
  const update = (at: number, payload: Payload, purpose: string): PmWrite => ({
    op_id: derivedUlid(at, `pm|${id}|meter|${purpose}|${stamp}`),
    entity: "pm_schedule",
    entity_id: id,
    kind: "update",
    payload: { ...payload, updated_at: now },
  });

  if (plan.due === null) {
    // "First due at" left empty: the total + the interval (contracts §54), written once.
    const first = pmMeterDue(plan, total);
    if (first === null) return null;
    return { schedule_id: id, writes: [update(last.read_at, { meter_due: first }, "first")] };
  }
  // One open work order per meter schedule (decision 5).
  if (plan.last_work_order_id) {
    const lastWo = state.get("work_order", plan.last_work_order_id);
    if (lastWo?.cls === "editable" && !isFinished(lastWo.fields)) return null;
  }
  const due = plan.due;
  const crossing = meterCrossing(totals, due - plan.lead);
  if (!crossing) return null;
  const workOrderId = pmMeterWorkOrderId(id, due, crossing.read_at);
  const patch: Payload = { meter_due: meterDueAfter(due, plan.interval, total) };
  if (plan.last_work_order_id !== workOrderId) patch.last_work_order_id = workOrderId;
  const scheduleUpdate = update(crossing.read_at, patch, `${due}|schedule`);
  if (state.get("work_order", workOrderId)) {
    // Generated already (another runner in between, or a manager moved "Next due at" back to a
    // value that has its work order): only the bookkeeping moves on.
    return { schedule_id: id, writes: [scheduleUpdate] };
  }
  const zone = pmZone(state.get("site", siteId)?.fields.timezone);
  // Due by the end of the site day the meter reached `meter_due` — or, still in the lead, of the
  // day it is forecast to (none without a rate).
  const reached = meterCrossing(totals, due);
  const forecast = reached ? null : meterForecast(totals, due);
  const dueAt = reached
    ? endOfDay(reached.read_at, zone)
    : forecast === null
      ? null
      : endOfDay(Math.max(forecast, last.read_at), zone);
  const title = str(f.title) ?? "Preventive maintenance";
  const assigneeId = str(f.assignee_id);
  const own = str(f.description);
  const unit = str(meter.fields.unit) ?? "";
  const line = pmMeterDescription(due, unit, total, last.read_at, zone);
  const create: Payload = {
    type: "preventive",
    status: "open",
    site_id: siteId,
    asset_id: assetId,
    title,
    description: own ? `${line}\n\n${own}` : line,
    priority: str(f.priority) ?? "medium",
    source_pm_id: id,
    created_at: now,
    updated_at: now,
  };
  if (dueAt !== null) create.due_at = dueAt;
  if (assigneeId) create.assignee_id = assigneeId;
  // Contracts §69.2: the schedule's team goes with each work order it makes.
  const teamId = pmTeamOf(state, f, siteId);
  if (teamId) create.team_id = teamId;
  // Contracts §87.1: and the skills the work needs.
  const skills = pmSkillsOf(f);
  if (skills) create.required_skill_ids = skills;
  // Contracts §64: the schedule's estimate goes with each work order it makes.
  const estimate = f.estimate_min;
  if (typeof estimate === "number" && Number.isInteger(estimate) && estimate > 0)
    create.estimate_min = estimate;
  // Contracts §89.2: the label scan the schedule asks for goes with each work order it makes.
  const requireScan = requireScanOf(f.require_scan);
  if (requireScan !== "none") create.require_scan = requireScan;
  // The same copy as a calendar schedule's (contracts §53, §58.2): the procedure's current
  // checklist, else the schedule's own.
  const checklist = pmChecklistOf(state, id, f);
  if (checklist.snapshot) create.checklist_snapshot = checklist.snapshot;
  if (checklist.procedure_id) create.procedure_id = checklist.procedure_id;
  return {
    ...(checklist.note ? { note: checklist.note } : {}),
    schedule_id: id,
    writes: [
      {
        op_id: derivedUlid(crossing.read_at, `pm|${id}|meter|${due}|create`),
        entity: "work_order",
        entity_id: workOrderId,
        kind: "create",
        payload: create,
      },
      // Contracts §62.2: a round's extra assets, in the same batch.
      ...pmRoundWrites(state, f, workOrderId, crossing.read_at, now),
      scheduleUpdate,
    ],
    generated: {
      schedule_id: id,
      work_order_id: workOrderId,
      site_id: siteId,
      asset_id: assetId,
      assignee_id: assigneeId,
      title,
      due_at: dueAt,
      overdue: dueAt !== null && dueAt < now,
    },
  };
}

/**
 * Whether an accepted op should wake the generator for a meter schedule (contracts §54): a
 * reading (or its correction) of a meter an active meter schedule names.
 */
export function wakesMeterSchedule(
  state: PmStateView,
  op: { entity: string; kind: string; payload: Payload },
): boolean {
  if (op.entity !== "meter_reading") return false;
  const meterId = op.payload.meter_id;
  if (typeof meterId !== "string") return false;
  for (const s of state.scan("pm_schedule")) {
    if (s.cls !== "editable" || s.fields.deleted_at != null) continue;
    if (s.fields.mode === "meter" && s.fields.active !== false && s.fields.meter_id === meterId) {
      return true;
    }
  }
  return false;
}
