// The approvals rule (plan 6.1 П2; contracts §78.4), beside the out-of-limits rule: after the
// authority accepts an `approval` row the server
//   - on `requested` tells the managers and admins of the work order's site
//     (`wo_approval_requested`; never the person who asked);
//   - on `approved` whose work order is still held with `waiting_approval` (and the approval is
//     its latest decision) commits, through `instanceOps`, the status back to where the hold came
//     from — `open` or `in_progress`, the last transition's `from_status` — with a transition whose
//     reason is `approved`; the authority judges that start like any other (`approval_required`:
//     an approval below the expected cost of a work order that was in progress leaves it held);
//   - on `approved` / `rejected` tells the person who asked and the assignee
//     (`wo_approval_decided`, `params.decision` says which; never the person who decided).
//
// Every id derives from the approval row's op id: a replay, a restart or a second runner proposes
// the very same ops, which the authority answers `op_id_reused` without logging them. The rule
// runs right after the commit (`onAccepted`, never for replays or recovery) and once at start as a
// sweep (`runNow`) over the work orders still held with `waiting_approval` whose latest decision
// is an approval — one whose status change never landed (a crash in between) gets it on the next
// start, with its notices; a sweep that finds nothing to do tells nobody. The demo seeder holds
// it while it writes history (`holdSideEffects`).

import {
  type ApprovalLine,
  latestDecision,
  type NotificationParams,
  SYSTEM_ACTOR_ID,
  type WoStatus,
} from "@lkup/schema";
import {
  type AcceptedOp,
  type AppendRow,
  approvalLinesOf,
  type ClockSource,
  type EntityState,
  systemClock,
} from "@lkup/sync";
import { actorBy, isLivePerson, type NotificationDraft, siteLeads } from "./notify-rules.ts";
import { derivedUlid, type PmStateView } from "./pm.ts";
import type { InstanceWrite } from "./runtime.ts";

/** The ids one approval row decides once and for all. */
export interface ApprovalIds {
  /** The status change back from the hold, and its transition. */
  status_op: string;
  transition: string;
  transition_op: string;
  notification(personId: string): string;
  notification_op(personId: string): string;
}

/** The ids of what the approval row of op `approvalOpId` (written at `at`) makes. */
export function approvalIds(approvalOpId: string, at: number): ApprovalIds {
  const key = `approval|${approvalOpId}`;
  return {
    status_op: derivedUlid(at, `${key}|status_op`),
    transition: derivedUlid(at, `${key}|transition`),
    transition_op: derivedUlid(at, `${key}|transition_op`),
    notification: (personId) => derivedUlid(at, `${key}|notify|${personId}`),
    notification_op: (personId) => derivedUlid(at, `${key}|notify_op|${personId}`),
  };
}

function str(value: unknown): string | null {
  return typeof value === "string" && value !== "" ? value : null;
}

function num(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

type LiveRow = AppendRow & { cls: "row" };

function liveRow(s: EntityState | undefined): s is LiveRow {
  return s?.cls === "row" && s.retracted_by === null && s.fields.retracts == null;
}

/** Whether the work order is held for an approval. */
export function heldForApproval(wo: EntityState | undefined): boolean {
  return (
    wo?.cls === "editable" &&
    wo.fields.deleted_at == null &&
    wo.fields.status === "on_hold" &&
    wo.fields.hold_reason === "waiting_approval"
  );
}

/**
 * Where a held work order goes back to (contracts §78.4): the `from_status` of its latest
 * transition into `on_hold`, when that is `open` or `in_progress`; else `open`.
 */
export function holdOrigin(state: PmStateView, workOrderId: string): WoStatus {
  let last: LiveRow | null = null;
  for (const s of state.scan("wo_status_transition")) {
    if (!liveRow(s) || s.fields.work_order_id !== workOrderId) continue;
    // HLCs are fixed width: text order is clock order (a transition after a status it saw).
    if (last === null || s.hlc > last.hlc) last = s;
  }
  if (last?.fields.to_status !== "on_hold") return "open";
  return last.fields.from_status === "in_progress" ? "in_progress" : "open";
}

/** The status change back from the hold and its transition, one push (contracts §78.4). */
export function restoreWrites(
  wo: EntityState & { cls: "editable" },
  to: WoStatus,
  ids: ApprovalIds,
  now: number,
): InstanceWrite[] {
  const payload: Record<string, unknown> = { status: to, hold_reason: null, updated_at: now };
  if (wo.fields.hold_reason_def_id != null) payload.hold_reason_def_id = null;
  return [
    {
      op_id: ids.status_op,
      entity: "work_order",
      entity_id: wo.entity_id,
      kind: "update",
      payload,
    },
    {
      op_id: ids.transition_op,
      entity: "wo_status_transition",
      entity_id: ids.transition,
      kind: "append",
      payload: {
        work_order_id: wo.entity_id,
        from_status: "on_hold",
        to_status: to,
        reason: "approved",
        by: SYSTEM_ACTOR_ID,
        at: now,
      },
    },
  ];
}

/**
 * The person who asked last before `row` (the `by` of the latest `requested` row whose HLC is
 * before it: causal order, whatever the devices' clocks say).
 */
function requesterBefore(state: PmStateView, row: LiveRow): string | null {
  const woId = row.fields.work_order_id;
  let best: LiveRow | null = null;
  for (const s of state.scan("approval")) {
    if (!liveRow(s) || s.fields.work_order_id !== woId || s.fields.decision !== "requested") {
      continue;
    }
    if (s.hlc >= row.hlc) continue;
    if (best === null || s.hlc > best.hlc) best = s;
  }
  return best ? (str(best.fields.by) ?? best.actor_id) : null;
}

/** The notices of one approval row (contracts §78.4); empty for a work order without a site. */
export function approvalDrafts(state: PmStateView, row: LiveRow): NotificationDraft[] {
  const woId = str(row.fields.work_order_id);
  const wo = woId ? state.get("work_order", woId) : undefined;
  if (wo?.cls !== "editable" || !woId) return [];
  const ctx = { get: state.get.bind(state), scan: state.scan.bind(state) };
  const actor = str(row.fields.by) ?? row.actor_id;
  const decision = row.fields.decision;
  const at = num(row.fields.at) ?? 0;
  const ids = approvalIds(row.op_id, at);
  const base: NotificationParams = {
    number: str(wo.fields.number),
    title: str(wo.fields.title),
    ...actorBy(ctx, actor),
    amount: num(row.fields.amount),
  };
  let people: string[];
  let kind: NotificationDraft["kind"];
  let params: NotificationParams;
  if (decision === "requested") {
    const site = str(wo.fields.site_id);
    people = site ? siteLeads(ctx, site, "approve_work_orders") : [];
    kind = "wo_approval_requested";
    params = base;
  } else if (decision === "approved" || decision === "rejected") {
    people = [];
    const requester = requesterBefore(state, row);
    if (requester) people.push(requester);
    const assignee = str(wo.fields.assignee_id);
    if (assignee && !people.includes(assignee)) people.push(assignee);
    kind = "wo_approval_decided";
    params = { ...base, decision, reason: str(row.fields.note) };
  } else {
    return [];
  }
  const out: NotificationDraft[] = [];
  for (const person_id of people) {
    if (person_id === actor || person_id === SYSTEM_ACTOR_ID) continue;
    if (!isLivePerson(ctx, person_id)) continue;
    out.push({
      id: ids.notification(person_id),
      op_id: ids.notification_op(person_id),
      person_id,
      kind,
      entity: "work_order",
      entity_id: woId,
      params,
    });
  }
  return out;
}

/** What one handled approval did (tests and the log). */
export interface ApprovalEvent {
  approval_id: string;
  work_order_id: string;
  decision: string;
  /** This run committed the status change back from the hold. */
  restored: boolean;
  /** How many notices this run handed to the notifier. */
  notified: number;
}

export interface ApprovalsOptions {
  /** The state to read; on every call (a restore swaps the authority). */
  state: () => PmStateView;
  /** Commits instance-signed ops with the given op ids, in one push. */
  push: (writes: readonly InstanceWrite[]) => Promise<{
    accepted: readonly string[];
    rejected: readonly { op_id: string; reason: string }[];
  }>;
  /** Hands the drafts to the notifier (no-op without one). */
  notify?: (drafts: readonly NotificationDraft[]) => Promise<void>;
  clock?: ClockSource;
  /** True while the runtime is busy (a restore): runs wait for the next trigger. */
  paused?: () => boolean;
  log?: (message: string) => void;
  onError?: (err: unknown) => void;
}

export class ApprovalsRule {
  private readonly opts: ApprovalsOptions;
  private readonly clock: ClockSource;
  private readonly log: (message: string) => void;
  private readonly onError: (err: unknown) => void;
  private readonly listeners = new Set<(event: ApprovalEvent) => void>();
  private chain: Promise<unknown> = Promise.resolve();
  private pending = 0;
  private muted = false;
  private closed = false;

  constructor(opts: ApprovalsOptions) {
    this.opts = opts;
    this.clock = opts.clock ?? systemClock;
    this.log = opts.log ?? (() => {});
    this.onError = opts.onError ?? ((err) => console.error("[lkup] approvals failed:", err));
  }

  /** Silences the rule (the demo seeder writes history). */
  mute(on: boolean): void {
    this.muted = on;
  }

  stop(): void {
    this.closed = true;
  }

  start(): void {
    this.closed = false;
  }

  onChanged(listener: (event: ApprovalEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Right after the authority accepted an op; never while replaying (like the notifier). */
  onAccepted(op: AcceptedOp): void {
    if (this.muted || this.closed) return;
    if (op.entity !== "approval" || op.kind !== "append") return;
    if (op.result.status !== "accepted") return;
    const id = op.entity_id;
    this.enqueue(() => this.handle(id, true));
  }

  /**
   * The sweep: every work order still held with `waiting_approval` whose latest decision is an
   * approval goes back where it came from; the notices go only with a change this run made.
   */
  runNow(): Promise<number> {
    return this.enqueue(async () => {
      const state = this.opts.state();
      const held: string[] = [];
      for (const wo of state.scan("work_order")) if (heldForApproval(wo)) held.push(wo.entity_id);
      let handled = 0;
      for (const woId of held) {
        if (this.closed || this.opts.paused?.() === true) break;
        const last = latestDecision(approvalLinesOf(state.scan.bind(state), woId));
        if (last?.decision !== "approved") continue;
        if (await this.handle(last.id, false)) handled += 1;
      }
      return handled;
    });
  }

  /** Resolves once nothing is queued or in progress (tests, the seeder). */
  async idle(): Promise<void> {
    while (this.pending > 0) {
      await this.chain;
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
  }

  private enqueue<T>(work: () => Promise<T>): Promise<T> {
    this.pending += 1;
    const run = this.chain.then(work);
    this.chain = run.then(
      () => {
        this.pending -= 1;
      },
      (err) => {
        this.pending -= 1;
        this.onError(err);
      },
    );
    return run;
  }

  /**
   * One approval row: the status change back from the hold when it is due, and the notices —
   * always after a fresh commit (`fresh`), else only when this run changed the status.
   */
  private async handle(approvalId: string, fresh: boolean): Promise<boolean> {
    if (this.muted || this.closed || this.opts.paused?.() === true) return false;
    const state = this.opts.state();
    const row = state.get("approval", approvalId);
    if (!liveRow(row)) return false;
    const woId = str(row.fields.work_order_id);
    const wo = woId ? state.get("work_order", woId) : undefined;
    if (wo?.cls !== "editable" || !woId) return false;
    const decision = String(row.fields.decision);
    let restored = false;
    if (decision === "approved" && heldForApproval(wo)) {
      const lines: ApprovalLine[] = approvalLinesOf(state.scan.bind(state), woId);
      if (latestDecision(lines)?.id === approvalId) {
        const now = this.clock.now();
        const ids = approvalIds(row.op_id, num(row.fields.at) ?? 0);
        const to = holdOrigin(state, woId);
        const res = await this.opts.push(restoreWrites(wo, to, ids, now));
        restored = res.accepted.includes(ids.status_op);
        for (const r of res.rejected) {
          if (r.reason !== "op_id_reused")
            this.log(`approvals: the return was refused: ${r.reason}`);
        }
        if (restored) {
          this.log(`approved ${str(wo.fields.number) ?? woId}: back to ${to}`);
        }
      }
    }
    let notified = 0;
    if ((fresh || restored) && this.opts.notify) {
      const drafts = approvalDrafts(this.opts.state(), row);
      if (drafts.length > 0) await this.opts.notify(drafts);
      notified = drafts.length;
    }
    const event: ApprovalEvent = {
      approval_id: approvalId,
      work_order_id: woId,
      decision,
      restored,
      notified,
    };
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch (err) {
        this.log(`approvals listener failed: ${String(err)}`);
      }
    }
    return restored || notified > 0;
  }
}
