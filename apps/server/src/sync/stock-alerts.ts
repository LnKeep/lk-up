// The stock alerts (contracts §36; plan 4.3 item 6), beside the out-of-limits rule: after an
// accepted `inventory_movement` the server computes the part's stock in its storeroom before and
// after the op (the stock module of @lkup/schema over the store — never stored, decision 1 of
// part VII) and tells the site's managers and admins, never the person who moved the part:
// `stock_negative` when the stock went below zero (the "−1 with a notification to the manager"
// of 4.3 item 6, with the work order's number), `stock_low` when it crossed from at or above the
// part's minimum to below it — per site (§100.9), so an org-wide part (contracts §76.1) crosses at each
// site on its own and tells that site's managers. Only the crossing tells: a second consumption at −2 says nothing
// more, a receipt that lifts the stock back above the minimum arms the alert again.
//
// The hook runs synchronously inside the authority's `onAccepted`, right after the op was applied
// and before the next op of the push: "after" is Σ delta of the live rows at that moment and
// "before" is that sum without this op's delta, so two offline consumptions of the last bearing
// give exactly one crossing (0 → −1) whatever push they arrive in. The notification ids derive
// from `(part, storeroom, the movement's op id, the kind, the person)`: a replay, a restart or a
// second runner proposes the same rows and `Notifier.notify` (an existing id is left out) and the
// authority (`op_id_reused`) write nothing twice. A sweep at start (`runNow`) replays the live
// history in commit order and hands over the crossings of the last days whose notice is missing
// (a crash between the commit and the notifier's write); older ones are not news on an upgrade,
// and a notice the demo plant wrote for the same movement counts as present
// (`params.movement_op_id`).
//
// Contracts §100.9: with several storerooms per site the crossing is judged on the part's **site
// total** (Σ of its live movements at the movement's site) — with one storeroom per site that is
// exactly the old per-storeroom figure, so nothing changes for existing data or the derived ids —
// and a `transfer` row raises nothing by itself: its two halves arrive one by one, and the out half
// alone would cross for nothing.

import { reorderQty } from "@lkup/schema";
import type { AcceptedOp, AppendRow, ClockSource, EditableState } from "@lkup/sync";
import { systemClock } from "@lkup/sync";
import { isLivePerson, type NotificationDraft, siteLeads } from "./notify-rules.ts";
import { derivedUlid, type PmStateView } from "./pm.ts";
import { SYSTEM_ACTOR_ID } from "./policies.ts";

export type StockAlertKind = "stock_negative" | "stock_low";

/** How far back the start-up sweep tells about crossings whose notice never landed. */
export const SWEEP_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

/** The ids one crossing decides once and for all: per person, the row and the op that creates it. */
export interface StockAlertIds {
  notification(personId: string): string;
  notification_op(personId: string): string;
}

/**
 * The ids of the notices for `kind` raised by the movement op `movementOpId` on `partId` in
 * `storeroomId`; `at` is the movement's time (the ULIDs sort with it).
 */
export function stockAlertIds(
  partId: string,
  storeroomId: string,
  movementOpId: string,
  kind: StockAlertKind,
  at: number,
): StockAlertIds {
  const key = `stock|${partId}|${storeroomId}|${movementOpId}|${kind}`;
  return {
    notification: (personId) => derivedUlid(at, `${key}|notify|${personId}`),
    notification_op: (personId) => derivedUlid(at, `${key}|notify_op|${personId}`),
  };
}

/** A quantity as the part page shows it: whole numbers whole, fractions to three places. */
export function formatStock(value: number): string {
  return Number.isInteger(value) ? String(value) : String(Number(value.toFixed(3)));
}

function str(value: unknown): string | null {
  return typeof value === "string" && value !== "" ? value : null;
}

function num(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/** Whole numbers stay whole; fractions are rounded to six places against drift (as `stock.ts`). */
function tidy(sum: number): number {
  const rounded = Math.round(sum * 1e6) / 1e6;
  return rounded === 0 ? 0 : rounded;
}

/** The stock of the part in the storeroom now: Σ delta of the live rows in the store. */
export function stockNow(state: PmStateView, partId: string, storeroomId: string): number {
  let sum = 0;
  for (const s of state.scan("inventory_movement")) {
    if (s.cls !== "row" || s.retracted_by !== null || s.fields.retracts != null) continue;
    if (s.fields.part_id !== partId || s.fields.storeroom_id !== storeroomId) continue;
    sum += num(s.fields.delta) ?? 0;
  }
  return tidy(sum);
}

/**
 * The stock of the part at a site now (contracts §100.9): Σ delta of its live rows whose
 * `site_id` is the site — every storeroom of the site, removed ones too.
 */
export function siteStockNow(state: PmStateView, partId: string, siteId: string): number {
  let sum = 0;
  for (const s of state.scan("inventory_movement")) {
    if (s.cls !== "row" || s.retracted_by !== null || s.fields.retracts != null) continue;
    if (s.fields.part_id !== partId || s.fields.site_id !== siteId) continue;
    sum += num(s.fields.delta) ?? 0;
  }
  return tidy(sum);
}

/** The kinds a step from `before` to `after` raises against `minQty` (null = no minimum). */
export function crossingsOf(
  before: number,
  after: number,
  minQty: number | null,
): StockAlertKind[] {
  const out: StockAlertKind[] = [];
  if (before >= 0 && after < 0) out.push("stock_negative");
  if (minQty !== null && Number.isFinite(minQty) && before >= minQty && after < minQty) {
    out.push("stock_low");
  }
  return out;
}

/** One movement the rule looked at: the row, its part, the stock around it and what it raised. */
export interface StockCase {
  row: AppendRow;
  part: EditableState;
  storeroomId: string;
  siteId: string;
  before: number;
  after: number;
  kinds: StockAlertKind[];
}

/**
 * The case behind an accepted movement op, read right after its commit: the row (a retract op's
 * row is the correction itself, whose delta is the cancelled row's), the stock after (the store
 * now) and before (without this op's effect). Null for anything but a live part's movement.
 */
export function stockCaseOf(state: PmStateView, op: AcceptedOp): StockCase | null {
  if (op.entity !== "inventory_movement" || op.result.status !== "accepted") return null;
  if (op.kind !== "append" && op.kind !== "retract") return null;
  const row = state.get("inventory_movement", op.entity_id);
  if (row?.cls !== "row") return null;
  const delta = num(row.fields.delta);
  const partId = str(row.fields.part_id);
  const storeroomId = str(row.fields.storeroom_id);
  if (delta === null || !partId || !storeroomId) return null;
  const siteId = siteOfRow(state, row, partId);
  if (!siteId) return null;
  const after = siteStockNow(state, partId, siteId);
  const before = tidy(op.kind === "append" ? after - delta : after + delta);
  return caseFor(state, row, partId, storeroomId, before, after);
}

/** The site a movement counts at: its own `site_id`, else (very old rows) its part's. */
function siteOfRow(state: PmStateView, row: AppendRow, partId: string): string | null {
  const own = str(row.fields.site_id);
  if (own) return own;
  const part = state.get("part", partId);
  return part?.cls === "editable" ? str(part.fields.site_id) : null;
}

/**
 * The minimum and the maximum the part's stock at `siteId` is held against (contracts §94.1): an
 * org-wide part's live `part_site_limits` row for that site, else the part's own.
 */
export function limitsOf(
  state: PmStateView,
  part: EditableState,
  siteId: string,
): { min_qty: number | null; max_qty: number | null } {
  const own = { min_qty: num(part.fields.min_qty), max_qty: num(part.fields.max_qty) };
  if (part.fields.site_id != null) return own;
  for (const r of state.scan("part_site_limits")) {
    if (r.cls !== "editable" || r.fields.deleted_at != null) continue;
    if (r.fields.part_id === part.entity_id && r.fields.site_id === siteId) {
      return { min_qty: num(r.fields.min_qty), max_qty: num(r.fields.max_qty) };
    }
  }
  return own;
}

function caseFor(
  state: PmStateView,
  row: AppendRow,
  partId: string,
  storeroomId: string,
  before: number,
  after: number,
  /** The minimum at a site; a sweep passes a memoised one (`limitsOf` scans the limits rows). */
  minOf: (part: EditableState, siteId: string) => number | null = (part, siteId) =>
    limitsOf(state, part, siteId).min_qty,
): StockCase | null {
  const part = state.get("part", partId);
  if (part?.cls !== "editable" || part.fields.deleted_at != null) return null;
  // Contracts §94.2: a part being merged into another says nothing (its stock moves away).
  if (part.fields.merged_into_id != null) return null;
  const siteId = str(row.fields.site_id) ?? str(part.fields.site_id);
  if (!siteId) return null;
  // Contracts §100.9: a transfer half says nothing by itself.
  const transfer = row.fields.reason === "transfer";
  return {
    row,
    part,
    storeroomId,
    siteId,
    before,
    after,
    kinds: transfer ? [] : crossingsOf(before, after, minOf(part, siteId)),
  };
}

/** The key a movement's running stock is counted under: the part at the site the row counts at. */
export function stockKeyOf(state: PmStateView, row: AppendRow): string | null {
  const partId = str(row.fields.part_id);
  if (!partId) return null;
  const siteId = siteOfRow(state, row, partId);
  return siteId ? `${partId}|${siteId}` : null;
}

/**
 * The replay behind both sweeps: movements in commit order with a running stock per (part, site).
 * `keys` (as `stockKeyOf` makes them) limits it to those pairs — a pair's running stock depends on
 * its own rows only, so its cases are the full replay's — and the minimum of a pair is looked up
 * once (`limitsOf` scans every limits row of an org-wide part).
 */
function replay(state: PmStateView, keys: ReadonlySet<string> | null): StockCase[] {
  const running = new Map<string, number>();
  const minimums = new Map<string, number | null>();
  const minOf = (part: EditableState, siteId: string): number | null => {
    const key = `${part.entity_id}|${siteId}`;
    if (minimums.has(key)) return minimums.get(key) ?? null;
    const min = limitsOf(state, part, siteId).min_qty;
    minimums.set(key, min);
    return min;
  };
  // A row of another part is passed over on its part id alone: no site, no key, no string built.
  let partsAsked: Set<string> | null = null;
  if (keys) {
    partsAsked = new Set();
    for (const key of keys) partsAsked.add(key.slice(0, key.indexOf("|")));
  }
  const out: StockCase[] = [];
  for (const s of state.scan("inventory_movement")) {
    if (s.cls !== "row") continue;
    const partId = str(s.fields.part_id);
    if (!partId || (partsAsked && !partsAsked.has(partId))) continue;
    const delta = num(s.fields.delta);
    const storeroomId = str(s.fields.storeroom_id);
    if (delta === null || !storeroomId) continue;
    const siteId = siteOfRow(state, s, partId);
    if (!siteId) continue;
    const key = `${partId}|${siteId}`;
    if (keys && !keys.has(key)) continue;
    const before = running.get(key) ?? 0;
    const after = tidy(s.fields.retracts != null ? before - delta : before + delta);
    running.set(key, after);
    const c = caseFor(state, s, partId, storeroomId, before, after, minOf);
    if (c && c.kinds.length > 0) out.push(c);
  }
  return out;
}

/**
 * The cases of the whole history in commit order: every row is replayed at its place (a row a
 * later retract cancelled counted while it was live; the retract row takes it out where the
 * retract was committed), so the sweep sees the same steps the hook saw.
 */
export function sweepCases(state: PmStateView): StockCase[] {
  return replay(state, null);
}

/**
 * `sweepCases` for the given (part, site) keys only (`stockKeyOf`): exactly the full sweep's cases
 * of those pairs, in the same order, without the work of the others. The webhooks' follower batch
 * asks for the pairs of its own movements (contracts §116.7, review M2).
 */
export function sweepCasesOf(state: PmStateView, keys: ReadonlySet<string>): StockCase[] {
  return keys.size === 0 ? [] : replay(state, keys);
}

/** When the movement happened (its `at`), else the op's time part, else 0. */
export function movementAt(row: AppendRow): number {
  return num(row.fields.at) ?? 0;
}

/** A site's name, or null when it is not in the state. */
function siteNameOf(state: PmStateView, siteId: string): string | null {
  const site = state.get("site", siteId);
  return site?.cls === "editable" ? str(site.fields.name) : null;
}

/** The number of the work order a movement names, or null. */
function workOrderNumber(state: PmStateView, row: AppendRow): string | null {
  const woId = str(row.fields.work_order_id);
  if (!woId) return null;
  const wo = state.get("work_order", woId);
  return wo?.cls === "editable" ? str(wo.fields.number) : null;
}

/**
 * The drafts of one case (contracts §36): one per kind and per manager or admin of the site,
 * never the actor of the movement and never the system; `number` is the part's code and
 * `title` its name, as every kind carries them, plus the stock after, the unit, the minimum and
 * the work order's number when there is one. `movement_op_id` is the sweep's key. Contracts
 * §72.1: a part with a maximum also carries it and `reorder` — how many to order to reach it —
 * and the `stock_low` text says «order N to reach the maximum». Contracts §76.1: an org-wide part's
 * notice also carries `site` (the movement's site, whose storeroom crossed) and its text names it;
 * a site's part says nothing more (one site, one storeroom).
 */
export function stockAlertDrafts(state: PmStateView, c: StockCase): NotificationDraft[] {
  if (c.kinds.length === 0) return [];
  const ctx = { get: state.get.bind(state), scan: state.scan.bind(state) };
  const people = siteLeads(ctx, c.siteId);
  const actor = str(c.row.fields.by) ?? c.row.actor_id;
  const at = movementAt(c.row);
  // Contracts §94.1: the site's limits of an org-wide part.
  const { min_qty: minQty, max_qty: maxQty } = limitsOf(state, c.part, c.siteId);
  const reorder =
    maxQty === null ? null : reorderQty(c.after, { min_qty: minQty, max_qty: maxQty });
  const params = {
    number: str(c.part.fields.code),
    title: str(c.part.fields.name) ?? "",
    stock: formatStock(c.after),
    unit: str(c.part.fields.unit),
    minimum: minQty === null ? null : formatStock(minQty),
    maximum: maxQty === null ? null : formatStock(maxQty),
    reorder: reorder === null ? null : formatStock(reorder),
    wo_number: workOrderNumber(state, c.row),
    // Contracts §76.1: an org-wide part's stock is per site — the notice names the site.
    site: c.part.fields.site_id == null ? siteNameOf(state, c.siteId) : null,
    movement_op_id: c.row.op_id,
  };
  const out: NotificationDraft[] = [];
  for (const kind of c.kinds) {
    const ids = stockAlertIds(c.part.entity_id, c.storeroomId, c.row.op_id, kind, at);
    for (const person_id of people) {
      if (person_id === actor || person_id === SYSTEM_ACTOR_ID) continue;
      if (!isLivePerson(ctx, person_id)) continue;
      out.push({
        id: ids.notification(person_id),
        op_id: ids.notification_op(person_id),
        person_id,
        kind,
        entity: "part",
        entity_id: c.part.entity_id,
        params,
      });
    }
  }
  return out;
}

/** What one handled movement raised (tests and the log). */
export interface StockAlertEvent {
  part_id: string;
  movement_op_id: string;
  before: number;
  after: number;
  kinds: StockAlertKind[];
}

export interface StockAlertsOptions {
  /** The state to read; on every call (a restore swaps the authority). */
  state: () => PmStateView;
  /** Hands the drafts to the notifier (`Notifier.notify`: an existing id is left out). */
  notify: (drafts: readonly NotificationDraft[]) => Promise<void>;
  clock?: ClockSource;
  /** True while the runtime is busy (a restore): the sweep waits for the next trigger. */
  paused?: () => boolean;
  /** How far back the sweep tells; default `SWEEP_WINDOW_MS`, `Infinity` for everything. */
  sweepWindowMs?: number;
  log?: (message: string) => void;
  onError?: (err: unknown) => void;
}

export class StockAlerts {
  private readonly opts: StockAlertsOptions;
  private readonly clock: ClockSource;
  private readonly log: (message: string) => void;
  private readonly onError: (err: unknown) => void;
  private readonly listeners = new Set<(event: StockAlertEvent) => void>();
  private readonly pending = new Set<Promise<unknown>>();
  private sweeping: Promise<number> | null = null;
  private muted = false;
  private closed = false;

  constructor(opts: StockAlertsOptions) {
    this.opts = opts;
    this.clock = opts.clock ?? systemClock;
    this.log = opts.log ?? (() => {});
    this.onError = opts.onError ?? ((err) => console.error("[lkup] stock alerts failed:", err));
  }

  /** Silences the rule (the demo seeder writes 90 days of movements and its own notices). */
  mute(on: boolean): void {
    this.muted = on;
  }

  stop(): void {
    this.closed = true;
  }

  start(): void {
    this.closed = false;
  }

  onChanged(listener: (event: StockAlertEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /**
   * Called right after the authority accepted an op, synchronously (never while replaying): the
   * stock before and after are read now, the notices are written behind the push.
   */
  onAccepted(op: AcceptedOp): void {
    if (this.muted || this.closed) return;
    try {
      const c = stockCaseOf(this.opts.state(), op);
      if (!c) return;
      this.emit(c);
      if (c.kinds.length === 0) return;
      const drafts = stockAlertDrafts(this.opts.state(), c);
      if (drafts.length > 0) this.hand(drafts);
      this.log(
        `stock alert on ${str(c.part.fields.code) ?? c.part.entity_id}: ${c.kinds.join(", ")} (${formatStock(c.before)} → ${formatStock(c.after)})`,
      );
    } catch (err) {
      this.onError(err);
    }
  }

  /**
   * A sweep over the live history: every crossing of the last days (`sweepWindowMs`) whose
   * notice is missing — by its derived id or by a notice naming the same movement — is handed
   * over again. Returns how many drafts it handed over.
   */
  runNow(): Promise<number> {
    if (this.sweeping) return this.sweeping;
    const run = this.sweepNow()
      .catch((err: unknown) => {
        this.onError(err);
        return 0;
      })
      .finally(() => {
        this.sweeping = null;
        this.pending.delete(run);
      });
    this.sweeping = run;
    this.pending.add(run);
    return run;
  }

  private async sweepNow(): Promise<number> {
    if (this.muted || this.closed || this.opts.paused?.() === true) return 0;
    const state = this.opts.state();
    const since = this.clock.now() - (this.opts.sweepWindowMs ?? SWEEP_WINDOW_MS);
    const seen = new Set<string>();
    for (const n of state.scan("notification")) {
      if (n.cls !== "editable" || n.fields.deleted_at != null) continue;
      const kind = n.fields.kind;
      if (kind !== "stock_negative" && kind !== "stock_low") continue;
      const params = n.fields.params as Record<string, unknown> | null | undefined;
      const opId = str(params?.movement_op_id);
      if (opId) seen.add(`${kind}|${n.fields.person_id}|${opId}`);
    }
    const drafts: NotificationDraft[] = [];
    for (const c of sweepCases(state)) {
      if (movementAt(c.row) < since) continue;
      for (const d of stockAlertDrafts(state, c)) {
        if (seen.has(`${d.kind}|${d.person_id}|${c.row.op_id}`)) continue;
        if (d.id && state.get("notification", d.id)) continue;
        drafts.push(d);
      }
    }
    if (drafts.length > 0) {
      await this.opts.notify(drafts);
      this.log(`stock alerts: the sweep handed over ${drafts.length} missing notice(s)`);
    }
    return drafts.length;
  }

  /** Resolves once every hand-off and sweep is done (tests, the seeder). */
  async idle(): Promise<void> {
    while (this.pending.size > 0) await Promise.allSettled([...this.pending]);
  }

  private hand(drafts: readonly NotificationDraft[]): void {
    const done = this.opts.notify(drafts).catch((err: unknown) => this.onError(err));
    this.pending.add(done);
    void done.finally(() => this.pending.delete(done));
  }

  private emit(c: StockCase): void {
    const event: StockAlertEvent = {
      part_id: c.part.entity_id,
      movement_op_id: c.row.op_id,
      before: c.before,
      after: c.after,
      kinds: c.kinds,
    };
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch (err) {
        this.log(`stock alert listener failed: ${String(err)}`);
      }
    }
  }
}
