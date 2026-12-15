// The PM generator (plan 3.3 item 7, 4.2; contracts §24). A server task — every 10 minutes, at
// start and right after a schedule op or a status change of a work order — that turns preventive
// maintenance schedules into work orders through instance-signed ops, the same commit path as
// every other op (so any after-commit rule, a notification included, sees the new work order).
//
// For each active schedule the planner looks at the state and proposes one step:
// - the due date it waits for (`pmCurrentDue`) has entered its lead window and has no work order
//   yet → one `work_order` create (`type: preventive`, `source_pm_id`, `due_at`, the checklist as
//   `checklist_snapshot` — with a procedure (contracts §53) its current checklist with
//   `procedure_id` and `procedure_title`, the schedule's own as the fallback while the procedure is
//   deleted or inactive) and one `pm_schedule` update (`last_work_order_id`; for a fixed schedule
//   also `next_due_at` = the first calendar date after both the due date and now, so a long stop
//   yields one overdue work order, not a backlog);
// - a floating schedule whose last work order is finished → `next_due_at` = the day it was done +
//   the interval; while it is open nothing happens.
// Meter schedules (`mode: "meter"`, contracts §54) are planned by `pm-meter.ts` and committed here
// the same way.
// Nested PM (contracts §98, the rule in `@lkup/schema` `pm-groups.ts`): before a calendar
// schedule generates, the cover of its date is asked — **listed** (an absorber's work order took
// it) → one `pm_schedule` update moving `next_due_at` on as if it was done, no work order;
// **pending** (an absorber's date still to come takes it) → nothing yet, it waits; none → as
// before. A generating absorber appends the checklists of what it takes as sections and records
// the dates under `absorbed` of its checklist copy, which is what makes them listed.
// The runner repeats until nothing is left to do. Every id is derived from the schedule and the
// due date (the work order's id, the op ids — plus the clocks of `next_due_at` and `start_at`, so
// a manager's postpone is a new decision): two runners, two ticks or a restart propose the very
// same ops, and the authority answers a repeated op id without logging it (`op_id_reused`).

import { createHash } from "node:crypto";
import {
  absorbsIdsOf,
  floatingNext,
  leadStart,
  listedIndex,
  occurrenceKey,
  type PmAbsorbedPart,
  type PmGroupView,
  pmAbsorbedInto,
  pmChecklistOf,
  pmCoverOf,
  pmCurrentDue,
  pmFixedNext,
  pmPlanOf,
  pmSkipNext,
  pmWorkOrderPayload,
  pmZone,
} from "@lkup/schema";
import {
  type ClockSource,
  derivedUlidOf,
  type EntityState,
  type Payload,
  type PushResult,
  systemClock,
  ulid,
} from "@lkup/sync";
import { planPmMeterStep } from "./pm-meter.ts";
import { pmRoundWrites } from "./pm-rounds.ts";

// The builders of the work order a schedule makes moved to `@lkup/schema` (contracts §163, the web
// makes the same order early); the server's other planners keep importing them from here.
export { pmChecklistOf, pmSkillsOf, pmTeamOf } from "@lkup/schema";

export const PM_INTERVAL_MS = 10 * 60 * 1000;
/** Steps one run may take (a daily schedule with a 60-day lead catches up in 60). */
export const PM_MAX_ROUNDS = 400;

/** One instance-signed op the generator commits; the op id is derived, never random. */
export interface PmWrite {
  op_id: string;
  entity: "work_order" | "pm_schedule" | "work_order_asset";
  entity_id: string;
  kind: "create" | "update";
  payload: Payload;
}

/** What a committed generation tells listeners (a `pm_generated` notification, contracts §25). */
export interface PmGeneratedEvent {
  schedule_id: string;
  work_order_id: string;
  site_id: string;
  asset_id: string | null;
  assignee_id: string | null;
  title: string;
  /** Null for a meter schedule's work order whose due day cannot be forecast yet (§54). */
  due_at: number | null;
  /** The due date had passed when the work order was generated (a catch-up after a stop). */
  overdue: boolean;
}

/** One step of one schedule: the ops to push together, and the work order it generates. */
export interface PmStep {
  schedule_id: string;
  writes: PmWrite[];
  generated?: PmGeneratedEvent;
  /** A line for the log once the work order is committed (a procedure's fallback, §53). */
  note?: string;
}

/** The state the planner reads (the authority's `EntityStore`). */
export interface PmStateView {
  get(entity: string, entityId: string): EntityState | undefined;
  scan(entity: string): Iterable<EntityState>;
}

/**
 * A ULID whose time part is `timeMs` and whose 80 random bits come from SHA-256 of `key`: the
 * same key always gives the same id.
 */
export function derivedUlid(timeMs: number, key: string): string {
  return derivedUlidOf(timeMs, createHash("sha256").update(key).digest());
}

/** The id of the work order a schedule generates for a due date. */
export function pmWorkOrderId(scheduleId: string, dueAt: number): string {
  return derivedUlid(dueAt, `pm|${scheduleId}|${dueAt}|work_order`);
}

function str(value: unknown): string | null {
  return typeof value === "string" && value !== "" ? value : null;
}

function clockOf(state: EntityState, field: string): string {
  return state.cls === "editable" ? (state._clocks[field]?.op_id ?? "-") : "-";
}

function finishedAt(fields: Readonly<Record<string, unknown>>, now: number): number | null {
  if (typeof fields.deleted_at === "number") return fields.deleted_at;
  if (fields.status !== "done" && fields.status !== "closed") return null;
  if (typeof fields.closed_at === "number") return fields.closed_at;
  return typeof fields.updated_at === "number" ? fields.updated_at : now;
}

/**
 * The nested-PM view of the authority's state (contracts §98), built once per plan: which
 * schedules name which in `absorbs_ids`, and — only when some live schedule absorbs another — the
 * occurrences the work orders' checklist copies list as absorbed.
 */
export function pmGroupViewOf(state: PmStateView): PmGroupView {
  const absorbers = new Map<string, string[]>();
  for (const s of state.scan("pm_schedule")) {
    if (s.cls !== "editable" || s.fields.deleted_at != null) continue;
    for (const id of absorbsIdsOf(s.fields)) {
      const list = absorbers.get(id) ?? [];
      list.push(s.entity_id);
      absorbers.set(id, list);
    }
  }
  let listed: Set<string> | null = null;
  const listedSet = (): Set<string> => {
    if (listed) return listed;
    const snapshots: unknown[] = [];
    if (absorbers.size > 0) {
      for (const wo of state.scan("work_order")) {
        if (wo.cls === "editable" && wo.fields.source_pm_id != null)
          snapshots.push(wo.fields.checklist_snapshot);
      }
    }
    listed = listedIndex(snapshots);
    return listed;
  };
  const fields = (entity: string, id: string) => {
    const s = state.get(entity, id);
    return s?.cls === "editable" ? s.fields : undefined;
  };
  return {
    fields: (id) => fields("pm_schedule", id),
    absorberIds: (id) => absorbers.get(id) ?? [],
    zone: (siteId) => pmZone(fields("site", siteId)?.timezone),
    lastDue: (id) => {
      const last = fields("pm_schedule", id)?.last_work_order_id;
      const due = typeof last === "string" ? fields("work_order", last)?.due_at : undefined;
      return typeof due === "number" ? due : null;
    },
    generated: (id, due) => state.get("work_order", pmWorkOrderId(id, due)) !== undefined,
    listed: (id, due) => absorbers.size > 0 && listedSet().has(occurrenceKey(id, due)),
  };
}

/**
 * The checklists of what the work order of `id` for `due` absorbs (contracts §98.1), each with
 * its schedule's title and the dates taken; empty when it absorbs nothing.
 */
export function pmAbsorbedParts(
  state: PmStateView,
  groups: PmGroupView,
  id: string,
  due: number,
): PmAbsorbedPart[] {
  const parts: PmAbsorbedPart[] = [];
  for (const group of pmAbsorbedInto(groups, id, due)) {
    const f = groups.fields(group.schedule_id);
    if (!f) continue;
    const copy = pmChecklistOf(state, group.schedule_id, f).snapshot;
    const items = Array.isArray(copy?.items) ? (copy.items as PmAbsorbedPart["items"]) : [];
    parts.push({
      pm_id: group.schedule_id,
      title: str(f.title) ?? "Preventive maintenance",
      items,
      dues: group.dues,
    });
  }
  return parts;
}

/** The next step of one schedule at `now`, or null when it has nothing to do. */
export function planPmStep(
  state: PmStateView,
  schedule: EntityState,
  now: number,
  groups: PmGroupView = pmGroupViewOf(state),
): PmStep | null {
  if (schedule.cls !== "editable" || schedule.entity !== "pm_schedule") return null;
  const f = schedule.fields;
  if (f.deleted_at != null) return null;
  if (f.mode === "meter") return planPmMeterStep(state, schedule, now);
  const plan = pmPlanOf(f);
  const siteId = str(f.site_id);
  if (!plan?.active || !siteId) return null;
  const id = schedule.entity_id;
  const zone = pmZone(state.get("site", siteId)?.fields.timezone);
  const last = plan.last_work_order_id
    ? state.get("work_order", plan.last_work_order_id)
    : undefined;
  const lastFields = last?.cls === "editable" ? last.fields : undefined;
  const lastDue = typeof lastFields?.due_at === "number" ? lastFields.due_at : null;
  const due = pmCurrentDue(plan, lastDue, zone);
  const stamp = `${clockOf(schedule, "next_due_at")}|${clockOf(schedule, "start_at")}`;
  const scheduleUpdate = (payload: Payload, purpose: string): PmWrite => ({
    op_id: derivedUlid(due, `pm|${id}|${due}|${purpose}|${stamp}`),
    entity: "pm_schedule",
    entity_id: id,
    kind: "update",
    payload: { ...payload, updated_at: now },
  });

  if (plan.mode === "floating" && lastFields) {
    const doneAt = finishedAt(lastFields, now);
    // No new work order while the last one is open (contracts §24).
    if (doneAt === null) return null;
    // The last work order answers the date the schedule waits for — whether or not someone moved
    // its due date since (the form, a drop on the calendar, contracts §63): Done moves the schedule.
    if (lastDue === due || plan.last_work_order_id === pmWorkOrderId(id, due)) {
      const next = floatingNext(
        doneAt,
        plan.start_at,
        due,
        plan.interval_count,
        plan.interval_unit,
        zone,
      );
      return { schedule_id: id, writes: [scheduleUpdate({ next_due_at: next }, "done")] };
    }
  }

  const workOrderId = pmWorkOrderId(id, due);
  // Contracts §98: an occurrence an absorber took is skipped as if done; one an absorber's date
  // still to come will take waits for it (whatever the lead window says).
  if (!state.get("work_order", workOrderId)) {
    const cover = pmCoverOf(groups, id, due);
    if (cover?.kind === "listed") {
      return {
        schedule_id: id,
        writes: [scheduleUpdate({ next_due_at: pmSkipNext(plan, due, zone) }, "absorbed")],
      };
    }
    if (cover?.kind === "pending") return null;
  }

  if (leadStart(due, plan.lead_days, zone) > now) return null;
  const patch: Payload = {};
  if (plan.last_work_order_id !== workOrderId) patch.last_work_order_id = workOrderId;
  if (plan.mode === "fixed") patch.next_due_at = pmFixedNext(plan, due, now, zone);
  if (state.get("work_order", workOrderId)) {
    // Generated already (another runner in between, or a manager moved the date back to an
    // occurrence that has its work order): only the bookkeeping moves on.
    return Object.keys(patch).length === 0
      ? null
      : { schedule_id: id, writes: [scheduleUpdate(patch, "schedule")] };
  }
  const title = str(f.title) ?? "Preventive maintenance";
  const assetId = str(f.asset_id);
  const assigneeId = str(f.assignee_id);
  // The payload is the shared builder's (`@lkup/schema` `pm-work-order.ts`, contracts §163: the web
  // makes the very same order ahead of its lead time). Contracts §98.1: the checklists of what this
  // work order absorbs ride with it as sections.
  const absorbed = absorbsIdsOf(f).length > 0 ? pmAbsorbedParts(state, groups, id, due) : [];
  const { payload: create, note } = pmWorkOrderPayload({
    rows: state,
    scheduleId: id,
    fields: f,
    siteId,
    due,
    now,
    absorbed,
  });
  return {
    ...(note ? { note } : {}),
    schedule_id: id,
    writes: [
      {
        op_id: derivedUlid(due, `pm|${id}|${due}|create`),
        entity: "work_order",
        entity_id: workOrderId,
        kind: "create",
        payload: create,
      },
      // Contracts §62.2: a round's extra assets, in the same batch.
      ...pmRoundWrites(state, f, workOrderId, due, now),
      scheduleUpdate(patch, "schedule"),
    ],
    generated: {
      schedule_id: id,
      work_order_id: workOrderId,
      site_id: siteId,
      asset_id: assetId,
      assignee_id: assigneeId,
      title,
      due_at: due,
      overdue: due < now,
    },
  };
}

/** One step per schedule that has something to do, in schedule id order. */
export function planPm(state: PmStateView, now: number): PmStep[] {
  const steps: PmStep[] = [];
  const groups = pmGroupViewOf(state);
  for (const schedule of state.scan("pm_schedule")) {
    const step = planPmStep(state, schedule, now, groups);
    if (step) steps.push(step);
  }
  return steps.sort((a, b) => (a.schedule_id < b.schedule_id ? -1 : 1));
}

export interface PmRunReport {
  /** Work orders this run committed. */
  generated: number;
  /** Steps whose ops this run committed (generations and floating advances). */
  steps: number;
  /** Refusals other than a repeated op id, per schedule. */
  refused: Array<{ schedule_id: string; op_id: string; reason: string }>;
}

export interface PmGeneratorOptions {
  /** The state to plan from; read on every round (a restore swaps the authority). */
  state: () => PmStateView;
  /** Commits the writes as instance-signed ops with the given op ids, in order, in one push. */
  push: (writes: readonly PmWrite[]) => Promise<PushResult>;
  clock?: ClockSource;
  /** Default 10 minutes; 0 = no timer (tests call `runNow()` or `trigger()`). */
  intervalMs?: number;
  /** True while the runtime is busy (a restore): runs do nothing. */
  paused?: () => boolean;
  log?: (message: string) => void;
  onError?: (err: unknown) => void;
}

export type PmListener = (event: PmGeneratedEvent) => void;

export class PmGenerator {
  private readonly opts: PmGeneratorOptions;
  private readonly clock: ClockSource;
  private readonly intervalMs: number;
  private readonly log: (message: string) => void;
  private readonly onError: (err: unknown) => void;
  private readonly listeners = new Set<PmListener>();
  /** The last refusal logged per schedule, so a stuck schedule is logged once. */
  private readonly lastRefusal = new Map<string, string>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private scheduled: ReturnType<typeof setTimeout> | null = null;
  private chain: Promise<unknown> = Promise.resolve();
  private pending = 0;
  private stopped = true;
  /** Set by `stop()` (the runtime closes): a run in progress stops before its next push. */
  private closed = false;

  constructor(opts: PmGeneratorOptions) {
    this.opts = opts;
    this.clock = opts.clock ?? systemClock;
    this.intervalMs = opts.intervalMs ?? PM_INTERVAL_MS;
    this.log = opts.log ?? (() => {});
    this.onError = opts.onError ?? ((err) => console.error("[lkup] PM generator failed:", err));
  }

  /** A run now, then one every interval; timers never keep the process alive. */
  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    this.closed = false;
    this.trigger();
    if (this.intervalMs > 0) {
      this.timer = setInterval(() => this.trigger(), this.intervalMs);
      this.timer.unref?.();
    }
  }

  stop(): void {
    this.stopped = true;
    this.closed = true;
    if (this.timer) clearInterval(this.timer);
    if (this.scheduled) clearTimeout(this.scheduled);
    this.timer = null;
    this.scheduled = null;
  }

  /** A run soon (after a schedule op or a status change); triggers in a burst share one run. */
  trigger(): void {
    if (this.stopped || this.scheduled) return;
    this.scheduled = setTimeout(() => {
      this.scheduled = null;
      this.runNow().catch((err) => this.onError(err));
    }, 0);
    this.scheduled.unref?.();
  }

  /** Resolves once no run is scheduled or in progress (tests, restore). */
  async settled(): Promise<void> {
    while (this.scheduled || this.pending > 0) {
      await this.chain;
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
  }

  /**
   * Called after every committed generation with what was generated; returns the unsubscribe
   * function. A listener that throws is logged and does not stop the generator.
   */
  onGenerated(listener: PmListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** One run, after any run in progress: plan, push, repeat until nothing is left. */
  runNow(): Promise<PmRunReport> {
    this.pending += 1;
    const run = this.chain.then(() => this.pass());
    this.chain = run.then(
      () => {
        this.pending -= 1;
      },
      () => {
        this.pending -= 1;
      },
    );
    return run;
  }

  private halted(): boolean {
    return this.closed || this.opts.paused?.() === true;
  }

  private async pass(): Promise<PmRunReport> {
    const report: PmRunReport = { generated: 0, steps: 0, refused: [] };
    for (let round = 0; round < PM_MAX_ROUNDS; round += 1) {
      if (this.halted()) break;
      const steps = planPm(this.opts.state(), this.clock.now());
      if (steps.length === 0) break;
      let progressed = false;
      for (const step of steps) {
        if (this.halted()) return report;
        const res = await this.opts.push(step.writes);
        const accepted = new Set(res.accepted);
        if (step.writes.some((w) => accepted.has(w.op_id))) {
          progressed = true;
          report.steps += 1;
          this.lastRefusal.delete(step.schedule_id);
        }
        for (const r of res.rejected) {
          // A repeated op id: another runner committed this very step first.
          if (r.reason === "op_id_reused") continue;
          report.refused.push({ schedule_id: step.schedule_id, op_id: r.op_id, reason: r.reason });
          if (this.lastRefusal.get(step.schedule_id) !== r.reason) {
            this.lastRefusal.set(step.schedule_id, r.reason);
            this.log(`PM schedule ${step.schedule_id}: an op was refused: ${r.reason}`);
          }
        }
        const created = step.writes[0];
        if (step.generated && created && accepted.has(created.op_id)) {
          report.generated += 1;
          if (step.note) this.log(step.note);
          this.emit(step.generated);
        }
      }
      // Everything refused (another runner, or a schedule the authority keeps refusing): stop.
      if (!progressed) break;
    }
    if (report.generated > 0) this.log(`PM: ${report.generated} work order(s) generated`);
    return report;
  }

  private emit(event: PmGeneratedEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch (err) {
        this.log(`PM listener failed: ${String(err)}`);
      }
    }
  }
}
