// The out-of-limits rule (contracts §38; decision 6 of part VII), beside the PM generator: an
// accepted `checklist_result` whose `value` lies outside the `[min, max]` of its item (read from
// the work order's `checklist_snapshot`) makes the server commit instance-signed ops — a
// corrective work order (`type: corrective`, `priority: high`, the PM work order's site and asset,
// unassigned, `source_work_order_id` = the PM work order) and a comment on the PM work order
// ("Out of limits → WO-n") — and tell the site's managers and admins and the PM work order's
// assignee (`checklist_out_of_limits`; never the person who wrote the answer). Since contracts
// §48 a Fail on a pass/fail item whose `fail_creates_wo` is set does the same (the case's
// `reason` is `failed`: the title "Failed: <item> — <asset>", the notification's params carry
// `reason: "failed"`), with the very same ids, replay and sweep behaviour.
//
// Every id derives from `(work_order_id, item_id, the result's op id)`: a replay, a restart or a
// second runner proposes the very same ops and the authority answers a repeated op id without
// logging it (`op_id_reused`); a corrected answer inside the limits (a Pass) is not out of limits
// and creates nothing; a second out-of-limits answer (a second Fail) on the same item is a new
// answer with its own corrective. The rule runs right after the commit (`onAccepted`) and once
// at start as a sweep over the live answers (`runNow`), so an answer whose corrective never
// landed (a crash in between) gets it on the next start. The demo seeder holds it while it
// writes history.
//
// Contracts §58.1, §59.1: the rule acts only on an answer that **counts** in the state it reads
// when it handles the answer — `countingAnswers` of the work order's rows, the function Done and
// `checklist_incomplete` use: its item is visible now and no change of the item's conditions hid
// it after the answer was given (a hidden-then-shown item's earlier answer is spent, the item is
// answered again) — in `onAccepted` and in the start sweep alike, so a restart never acts on a
// hidden or spent answer. The answer itself stays accepted (an offline phone may have answered
// while the item showed). An accepted answer (or correction) re-runs the rule over every live
// answer of its work order; the ids are derived, so nothing doubles. A corrective once written
// stays when its item hides later (the owner, §59.1).
//
// Contracts §62.4 (rounds): an answer for a listed asset X of a round (`asset_id`) makes the
// corrective **for X** — `asset_id = X`, the title "Failed: <item> — <asset X>" — and what counts
// is read per asset (an answer of X never shows or hides an item of Y). Its ids carry the asset;
// an answer of the main asset (`asset_id` null or the main one) keeps the ids it had before.

import type { NotificationParams } from "@lkup/schema";
import type { AcceptedOp, AppendRow, ClockSource, CountingAnswers, EntityState } from "@lkup/sync";
import {
  answerAssetKey,
  checklistItemsOf,
  correctiveWorkOrderKey,
  countingAnswers,
  type SnapshotItem,
  systemClock,
} from "@lkup/sync";
import {
  actorBy,
  isContractor,
  isLivePerson,
  type NotificationDraft,
  siteLeads,
} from "./notify-rules.ts";
import { derivedUlid, type PmStateView } from "./pm.ts";
import { SYSTEM_ACTOR_ID } from "./policies.ts";
import type { InstanceWrite } from "./runtime.ts";

/** The ids one out-of-limits answer decides once and for all. */
export interface OutOfLimitsIds {
  /** The corrective work order. */
  work_order: string;
  create_op: string;
  /** The comment on the PM work order. */
  comment: string;
  comment_op: string;
  /** The notification of one person, and the op that creates it. */
  notification(personId: string): string;
  notification_op(personId: string): string;
}

/**
 * The ids of the corrective, the comment and the notifications for the answer `resultOpId` to
 * item `itemId` of work order `workOrderId`; `at` is the answer's time (the ULIDs sort with it).
 * `assetKey` (contracts §62.4): the listed asset of a round the answer is for; null (the main
 * asset) gives the ids answers had before rounds.
 */
export function outOfLimitsIds(
  workOrderId: string,
  itemId: string,
  resultOpId: string,
  at: number,
  assetKey: string | null = null,
): OutOfLimitsIds {
  const key =
    assetKey === null
      ? `ool|${workOrderId}|${itemId}|${resultOpId}`
      : `ool|${workOrderId}|${itemId}|${resultOpId}|${assetKey}`;
  return {
    // The web app derives this one too (`correctiveWorkOrderId` of @lkup/sync): the checklist
    // links the corrective the moment it arrives.
    work_order: derivedUlid(at, correctiveWorkOrderKey(workOrderId, itemId, resultOpId, assetKey)),
    create_op: derivedUlid(at, `${key}|create`),
    comment: derivedUlid(at, `${key}|comment`),
    comment_op: derivedUlid(at, `${key}|comment_op`),
    notification: (personId) => derivedUlid(at, `${key}|notify|${personId}`),
    notification_op: (personId) => derivedUlid(at, `${key}|notify_op|${personId}`),
  };
}

/** A number as a person typed it: up to three decimals, no trailing zeros. */
export function formatReading(value: number): string {
  return Number.isInteger(value) ? String(value) : String(Number(value.toFixed(3)));
}

/** `172 °C`, or `172` without a unit. */
export function formatValue(value: number, unit: string | null): string {
  return unit ? `${formatReading(value)} ${unit}` : formatReading(value);
}

/** `150–180 °C`, `≥ 150 °C`, `≤ 180 °C` (an item without limits: an empty string). */
export function formatLimits(min: number | null, max: number | null, unit: string | null): string {
  const tail = unit ? ` ${unit}` : "";
  if (min !== null && max !== null) return `${formatReading(min)}–${formatReading(max)}${tail}`;
  if (min !== null) return `≥ ${formatReading(min)}${tail}`;
  if (max !== null) return `≤ ${formatReading(max)}${tail}`;
  return "";
}

/** Whether `value` lies outside the item's limits (an item without limits is never out). */
export function outOfLimits(
  item: { min: number | null; max: number | null },
  value: number,
): boolean {
  return (item.min !== null && value < item.min) || (item.max !== null && value > item.max);
}

/**
 * Why the rule acts on an answer: a reading outside its limits (contracts §38) or a Fail on a
 * pass/fail item that asks for a work order (`fail_creates_wo`, contracts §48).
 */
export type CorrectiveReason = "limits" | "failed";

/** One answer the rule acts on: the row, its item, its work order. */
export interface OutOfLimitsCase {
  row: AppendRow;
  workOrder: EntityState & { cls: "editable" };
  item: SnapshotItem;
  reason: CorrectiveReason;
  /** The reading (`limits`); null for a failed item. */
  value: number | null;
  /** The name (else the code) of the answer's asset; a failed item's title names it. */
  asset: string | null;
  /** The asset the corrective is for (§62.4): the answer's asset of a round, else the main one. */
  asset_id: string | null;
  ids: OutOfLimitsIds;
}

/** The asset's name, else its code, else nothing (a work order without an asset). */
function assetLabel(state: PmStateView, assetId: unknown): string | null {
  if (typeof assetId !== "string" || assetId === "") return null;
  const asset = state.get("asset", assetId);
  if (asset?.cls !== "editable") return null;
  return str(asset.fields.name) ?? str(asset.fields.code);
}

/**
 * The `checklist_result` rows of one work order, retracted ones included (a correction's own row
 * counts; a retracted row held until its correction, contracts §59.1).
 */
export function answersOf(state: PmStateView, workOrderId: string): EntityState[] {
  const out: EntityState[] = [];
  for (const row of state.scan("checklist_result")) {
    if (row.cls === "row" && row.fields.work_order_id === workOrderId) out.push(row);
  }
  return out;
}

/**
 * What a work order's copy counts now (contracts §53, §58.1, §59.1): `countingAnswers` over the
 * work order's rows — the function Done and `checklist_incomplete` read. `answers` are the work
 * order's rows when the caller has them (`answersOf`); else the state is scanned. `slot`
 * (contracts §62.3): one asset of a round — the main one (null) or a listed one — read alone.
 */
export function countingOf(
  state: PmStateView,
  workOrderId: string,
  items: readonly SnapshotItem[],
  answers?: readonly EntityState[],
  slot: string | null = null,
): CountingAnswers {
  const wo = state.get("work_order", workOrderId);
  const main = wo?.cls === "editable" ? wo.fields.asset_id : null;
  return countingAnswers(workOrderId, items, answers ?? answersOf(state, workOrderId), {
    key: slot,
    main,
  });
}

/** What counts per asset of a round, computed once per asset on demand (contracts §62.3). */
export type CountingBySlot = (slot: string | null) => CountingAnswers;

/**
 * The case behind a `checklist_result` row, or null: a live row on a live work order whose
 * snapshot has the item, the answer **counting** now (contracts §58.1, §59.1: an answer to a
 * hidden item never acts, nor one a change of the item's conditions spent), and either a finite
 * `value` on a `number` item with limits the value breaks, or `pass: false` on a `pass_fail` item
 * with `fail_creates_wo` (contracts §48). `counting` is what the work order counts per asset of
 * the round (`countingOf` of the row's asset) when the caller computed it.
 */
export function outOfLimitsOf(
  state: PmStateView,
  row: EntityState,
  counting?: CountingBySlot,
): OutOfLimitsCase | null {
  if (row.cls !== "row" || row.entity !== "checklist_result" || row.retracted_by !== null) {
    return null;
  }
  const f = row.fields;
  if (typeof f.work_order_id !== "string" || typeof f.item_id !== "string") return null;
  const wo = state.get("work_order", f.work_order_id);
  if (wo?.cls !== "editable" || wo.fields.deleted_at != null) return null;
  const items = checklistItemsOf(wo.fields.checklist_snapshot);
  const item = items?.find((i) => i.id === f.item_id);
  if (!items || !item) return null;
  // Contracts §62.4: the asset of a round the answer is for (null = the main asset).
  const slot = answerAssetKey(f.asset_id, wo.fields.asset_id);
  // Contracts §58.1, §59.1: only an answer that counts acts — among its asset's answers (§62.3).
  // Without conditions every live answer counts.
  if (items.some((i) => i.show_if !== null)) {
    const counts = counting
      ? counting(slot)
      : countingOf(state, f.work_order_id, items, undefined, slot);
    if (!counts.counts(row)) return null;
  }
  let reason: CorrectiveReason;
  let value: number | null = null;
  if (item.kind === "number") {
    if (typeof f.value !== "number" || !Number.isFinite(f.value)) return null;
    if (!outOfLimits(item, f.value)) return null;
    reason = "limits";
    value = f.value;
  } else if (item.kind === "pass_fail") {
    if (!item.fail_creates_wo || f.pass !== false) return null;
    reason = "failed";
  } else {
    return null;
  }
  const at = typeof f.at === "number" ? f.at : 0;
  const assetId = slot ?? str(wo.fields.asset_id);
  return {
    row,
    workOrder: wo,
    item,
    reason,
    value,
    asset: assetLabel(state, assetId),
    asset_id: assetId,
    ids: outOfLimitsIds(f.work_order_id, f.item_id, row.op_id, at, slot),
  };
}

const TITLE_MAX = 200;

function str(value: unknown): string | null {
  return typeof value === "string" && value !== "" ? value : null;
}

function clip(title: string): string {
  return title.length > TITLE_MAX ? `${title.slice(0, TITLE_MAX - 1)}…` : title;
}

/**
 * `"<item label>: <value> <unit> (limits <min>–<max>)"` for a reading; `"Failed: <item label> —
 * <asset>"` for a failed item (contracts §48; without the asset's name: `"Failed: <item label>"`);
 * at most 200 characters.
 */
export function correctiveTitle(
  c: Pick<OutOfLimitsCase, "item" | "value" | "reason" | "asset">,
): string {
  const { item, value } = c;
  if (c.reason === "failed" || value === null) {
    return clip(c.asset ? `Failed: ${item.label} — ${c.asset}` : `Failed: ${item.label}`);
  }
  const limits = formatLimits(item.min, item.max, item.unit);
  return clip(`${item.label}: ${formatValue(value, item.unit)} (limits ${limits})`);
}

/** The corrective work order's create, unassigned; the manager triages (contracts §38). */
export function correctiveWrite(c: OutOfLimitsCase, now: number): InstanceWrite {
  const pm = c.workOrder.fields;
  const pmNumber = str(pm.number) ?? "the PM work order";
  const limits = formatLimits(c.item.min, c.item.max, c.item.unit);
  const description =
    c.reason === "failed" || c.value === null
      ? `Checklist item failed on ${pmNumber} (${str(pm.title) ?? ""}): ${c.item.label}.`
      : `Out of limits on ${pmNumber} (${str(pm.title) ?? ""}): ${c.item.label} read ${formatValue(c.value, c.item.unit)}, limits ${limits}.`;
  const payload: Record<string, unknown> = {
    type: "corrective",
    status: "open",
    site_id: pm.site_id,
    title: correctiveTitle(c),
    description,
    priority: "high",
    source_work_order_id: c.workOrder.entity_id,
    created_at: now,
    updated_at: now,
  };
  // Contracts §62.4: the corrective is for the answer's asset of a round.
  if (c.asset_id) payload.asset_id = c.asset_id;
  return {
    op_id: c.ids.create_op,
    entity: "work_order",
    entity_id: c.ids.work_order,
    kind: "create",
    payload,
  };
}

/** The comment on the PM work order once the corrective has its number. */
export function commentWrite(
  c: OutOfLimitsCase,
  correctiveNumber: string | null,
  now: number,
): InstanceWrite {
  const limits = formatLimits(c.item.min, c.item.max, c.item.unit);
  const target = correctiveNumber ?? "a corrective work order";
  const body =
    c.reason === "failed" || c.value === null
      ? `Failed → ${target} (${c.item.label})`
      : `Out of limits → ${target} (${c.item.label}: ${formatValue(c.value, c.item.unit)}, limits ${limits})`;
  return {
    op_id: c.ids.comment_op,
    entity: "comment",
    entity_id: c.ids.comment,
    kind: "append",
    payload: {
      entity: "work_order",
      entity_id: c.workOrder.entity_id,
      body,
      by: SYSTEM_ACTOR_ID,
      at: now,
    },
  };
}

/**
 * The people told (contracts §38): the site's managers and admins and the PM work order's
 * assignee, never the person who wrote the answer and never the system; one draft each, its id
 * fixed by the case and the person.
 */
export function outOfLimitsDrafts(
  state: PmStateView,
  c: OutOfLimitsCase,
  corrective: { number: string | null; title: string },
): NotificationDraft[] {
  const pm = c.workOrder.fields;
  const site = str(pm.site_id);
  if (!site) return [];
  const ctx = { get: state.get.bind(state), scan: state.scan.bind(state) };
  const people = siteLeads(ctx, site);
  const assignee = str(pm.assignee_id);
  if (assignee && !people.includes(assignee)) people.unshift(assignee);
  const actor = str(c.row.fields.by) ?? c.row.actor_id;
  // Contracts §114.5: an answer that came through a contractor's link names the contractor
  // (`by`, `by_kind: "contractor"`, as §110.5 does for the other kinds); the notice of a staff
  // member's answer names no one, as before.
  const byParams: NotificationParams = isContractor(ctx, actor) ? actorBy(ctx, actor) : {};
  // Contracts §48: a failed item's notice says so (`reason: "failed"`) and names the item and
  // the asset; the texts table renders its own sentence for it (`notify-texts.ts`).
  const params: NotificationParams =
    c.reason === "failed"
      ? {
          number: corrective.number,
          title: corrective.title,
          item: c.item.label,
          asset: c.asset,
          pm_number: str(pm.number),
          reason: "failed",
          ...byParams,
        }
      : {
          number: corrective.number,
          title: corrective.title,
          item: c.item.label,
          value: c.value,
          unit: c.item.unit,
          limits: formatLimits(c.item.min, c.item.max, c.item.unit),
          pm_number: str(pm.number),
          ...byParams,
        };
  const out: NotificationDraft[] = [];
  for (const person_id of people) {
    if (person_id === actor || person_id === SYSTEM_ACTOR_ID) continue;
    if (!isLivePerson(ctx, person_id)) continue;
    out.push({
      id: c.ids.notification(person_id),
      op_id: c.ids.notification_op(person_id),
      person_id,
      kind: "checklist_out_of_limits",
      entity: "work_order",
      entity_id: c.ids.work_order,
      params,
    });
  }
  return out;
}

/** What one handled answer did (tests and the log). */
export interface OutOfLimitsEvent {
  work_order_id: string;
  item_id: string;
  result_op_id: string;
  corrective_id: string;
  /** This run committed the corrective (false: it existed — a replay, a sweep, another runner). */
  created: boolean;
}

export interface OutOfLimitsOptions {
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

export class OutOfLimitsRule {
  private readonly opts: OutOfLimitsOptions;
  private readonly clock: ClockSource;
  private readonly log: (message: string) => void;
  private readonly onError: (err: unknown) => void;
  private readonly listeners = new Set<(event: OutOfLimitsEvent) => void>();
  private chain: Promise<unknown> = Promise.resolve();
  private pending = 0;
  private muted = false;
  private closed = false;

  constructor(opts: OutOfLimitsOptions) {
    this.opts = opts;
    this.clock = opts.clock ?? systemClock;
    this.log = opts.log ?? (() => {});
    this.onError = opts.onError ?? ((err) => console.error("[lkup] out-of-limits failed:", err));
  }

  /** Silences the rule (the demo seeder writes history with its own correctives). */
  mute(on: boolean): void {
    this.muted = on;
  }

  /** A closed rule handles nothing more (the runtime closes). */
  stop(): void {
    this.closed = true;
  }

  start(): void {
    this.closed = false;
  }

  onChanged(listener: (event: OutOfLimitsEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /**
   * Called right after the authority accepted an op; never while replaying (like the notifier).
   * An answer or a correction re-runs the rule over every live answer of its work order
   * (contracts §58.1): the new verdict may show an item whose earlier answers now act.
   */
  onAccepted(op: AcceptedOp): void {
    if (this.muted || this.closed) return;
    if (op.entity !== "checklist_result" || (op.kind !== "append" && op.kind !== "retract")) return;
    if (op.result.status !== "accepted") return;
    const workOrderId = op.payload.work_order_id;
    if (typeof workOrderId !== "string") return;
    this.enqueue(() => this.handleWorkOrder(workOrderId));
  }

  /** A sweep over every live answer: whatever lacks its corrective, comment or notices gets them. */
  runNow(): Promise<number> {
    return this.enqueue(async () => {
      let handled = 0;
      const state = this.opts.state();
      // Every row, retracted ones too: they held for a while (contracts §59.1).
      const byWorkOrder = new Map<string, EntityState[]>();
      for (const row of state.scan("checklist_result")) {
        if (row.cls !== "row") continue;
        const woId = row.fields.work_order_id;
        if (typeof woId !== "string") continue;
        const rows = byWorkOrder.get(woId);
        if (rows) rows.push(row);
        else byWorkOrder.set(woId, [row]);
      }
      for (const [woId, rows] of byWorkOrder) {
        if (this.closed || this.opts.paused?.() === true) break;
        handled += await this.handleRows(state, woId, rows);
      }
      return handled;
    });
  }

  /** Every live answer of one work order, against what its checklist counts now. */
  private async handleWorkOrder(workOrderId: string): Promise<number> {
    const state = this.opts.state();
    return this.handleRows(state, workOrderId, answersOf(state, workOrderId));
  }

  private async handleRows(
    state: PmStateView,
    workOrderId: string,
    rows: readonly EntityState[],
  ): Promise<number> {
    const wo = state.get("work_order", workOrderId);
    if (wo?.cls !== "editable") return 0;
    const items = checklistItemsOf(wo.fields.checklist_snapshot);
    if (!items) return 0;
    // What counts is read once per asset of the round: the rule's own writes (work orders,
    // comments, notices) never change a checklist; a newer answer re-runs the work order after
    // this run.
    const bySlot = new Map<string | null, CountingAnswers>();
    const counting: CountingBySlot = (slot) => {
      let c = bySlot.get(slot);
      if (!c) {
        c = countingOf(state, workOrderId, items, rows, slot);
        bySlot.set(slot, c);
      }
      return c;
    };
    let handled = 0;
    for (const row of rows) {
      if (this.closed || this.opts.paused?.() === true) break;
      if (row.cls !== "row" || row.retracted_by !== null) continue;
      if (await this.handle(row, counting)) handled += 1;
    }
    return handled;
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
   * One answer: the corrective and the comment it still lacks, and — when this run had to write
   * one of them — the notices. A sweep over cases that are complete tells nobody again (a restart
   * is not news); two runners that both found the corrective missing both notify, and the second
   * one's creates are repeated op ids the authority never logs.
   */
  private async handle(row: EntityState, counting?: CountingBySlot): Promise<boolean> {
    if (this.muted || this.closed || this.opts.paused?.() === true) return false;
    const state = this.opts.state();
    const c = outOfLimitsOf(state, row, counting);
    if (!c) return false;
    const now = this.clock.now();
    let created = false;
    let fresh = false;
    if (!state.get("work_order", c.ids.work_order)) {
      fresh = true;
      const res = await this.opts.push([correctiveWrite(c, now)]);
      created = res.accepted.includes(c.ids.create_op);
      for (const r of res.rejected) {
        // Another runner committed it first: carry on with what is in state.
        if (r.reason === "op_id_reused") continue;
        this.log(`out of limits: the corrective work order was refused: ${r.reason}`);
        return false;
      }
    }
    const corrective = this.opts.state().get("work_order", c.ids.work_order);
    if (corrective?.cls !== "editable") return false;
    const number = str(corrective.fields.number);
    if (!this.opts.state().get("comment", c.ids.comment)) {
      fresh = true;
      const res = await this.opts.push([commentWrite(c, number, now)]);
      for (const r of res.rejected) {
        if (r.reason !== "op_id_reused")
          this.log(`out of limits: the comment was refused: ${r.reason}`);
      }
    }
    if (fresh && this.opts.notify) {
      const drafts = outOfLimitsDrafts(this.opts.state(), c, {
        number,
        title: str(corrective.fields.title) ?? correctiveTitle(c),
      });
      if (drafts.length > 0) await this.opts.notify(drafts);
    }
    const event: OutOfLimitsEvent = {
      work_order_id: c.workOrder.entity_id,
      item_id: c.item.id,
      result_op_id: c.row.op_id,
      corrective_id: c.ids.work_order,
      created,
    };
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch (err) {
        this.log(`out of limits listener failed: ${String(err)}`);
      }
    }
    if (created)
      this.log(
        `${c.reason === "failed" ? "checklist item failed" : "out of limits"} on ${str(c.workOrder.fields.number) ?? c.workOrder.entity_id}: ${number ?? c.ids.work_order} created`,
      );
    return true;
  }
}
