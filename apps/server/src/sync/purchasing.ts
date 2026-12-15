// The purchasing rule (plan 6.1 П3; contracts §103.8), in the style of the PM generator: a server
// task — at start, every 10 minutes and soon after an accepted op that can change what a site
// should order or what a PO received — that writes through `instanceOps` (the normal commit path,
// judged by every invariant) and tells nobody (no notification: «Drafted by the server» is the
// PO's `auto` badge). Two jobs:
//   - the received states: a PO `approved` / `sent` / `partly_received` whose live receipts cover
//     every line becomes `received`; one with something received and still `approved` / `sent`
//     becomes `partly_received` (never backwards). Two offline receivers of the last halves each
//     wrote `partly_received`; the server makes it `received` once.
//   - auto-PO: for each site whose `org.settings.purchasing[<site>].auto_po` is on, the reorder
//     proposals of `@lkup/schema` (`reorderProposals`: rooms with their own limits, the site's
//     limits into the default storeroom, available — on hand minus what open work orders hold,
//     §109.1 — and on order counted, the preferred offer or the part's own vendor) become one draft PO per vendor and site per day — the PO's id derived from the site,
//     the vendor and the site's calendar day, each line's from the part and the storeroom. A PO of
//     the day that is no longer a live draft takes nothing more that day; a line that exists (live
//     or removed by a manager) is never proposed again that day.
// Every id is derived, so a second run, a restart, a replay or a second runner proposes the very
// same ops, which the authority answers `op_id_reused` without logging them. Runs come from the
// timer and from `onAccepted` (never for replays or recovery); paused while a restore swaps the
// database; muted while the demo seeder writes history (`holdSideEffects`).

import {
  autoPoOn,
  heldByPart,
  instantOf,
  isPoStatus,
  type OnOrderLine,
  PO_ON_ORDER_STATUSES,
  PO_RECEIVABLE_STATUSES,
  type ProposalInput,
  type ProposalOffer,
  type ProposalPart,
  type ProposalRoom,
  type ProposalRoomLimits,
  type ProposalVendor,
  pmZone,
  poReceiveTarget,
  poRemaining,
  type ReorderProposal,
  type ReservationMovement,
  type ReservationRef,
  receivedByLine,
  reorderProposals,
  reservationLines,
  type SiteLimitsRow,
  stockByPart,
  wallOf,
} from "@lkup/schema";
import {
  type AcceptedOp,
  type ClockSource,
  type EntityState,
  type PushResult,
  systemClock,
  ulidTime,
} from "@lkup/sync";
import { derivedUlid, type PmStateView } from "./pm.ts";
import type { InstanceWrite } from "./runtime.ts";

export const PURCHASING_INTERVAL_MS = 10 * 60 * 1000;

/** The entities whose accepted ops can change a proposal or a received state. */
const TRIGGERS: ReadonlySet<string> = new Set([
  "inventory_movement",
  "part",
  "part_site_limits",
  "part_storeroom_limits",
  "storeroom",
  "vendor",
  "vendor_part",
  "purchase_order",
  "purchase_order_line",
  "org",
  // Contracts §109.1: what the open work orders hold lowers available.
  "part_reservation",
]);

/**
 * Whether a work order op can change what it holds (contracts §109.1): a status (done, closed,
 * reopened) or a removal. Any other edit of a work order leaves its reservations as they were.
 */
function changesHolds(op: AcceptedOp): boolean {
  if (op.entity !== "work_order") return false;
  if (op.kind === "delete") return true;
  const payload = op.payload as Record<string, unknown> | null | undefined;
  return payload != null && ("status" in payload || "deleted_at" in payload);
}

function str(v: unknown): string | null {
  return typeof v === "string" && v !== "" ? v : null;
}

function num(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

const live = (s: EntityState): s is EntityState & { cls: "editable" } =>
  s.cls === "editable" && s.fields.deleted_at == null;

function liveRow(s: EntityState): boolean {
  return s.cls === "row" && s.retracted_by === null && s.fields.retracts == null;
}

/** The site's calendar day of `now`: `YYYY-MM-DD` and the instant it starts. */
export function siteDay(now: number, zone: string): { day: string; start: number } {
  const w = wallOf(now, zone);
  const day = `${String(w.y).padStart(4, "0")}-${String(w.mo).padStart(2, "0")}-${String(w.d).padStart(2, "0")}`;
  const start = instantOf({ y: w.y, mo: w.mo, d: w.d, h: 0, mi: 0, s: 0, ms: 0 }, zone);
  return { day, start };
}

/** The ids of the day's auto-PO of a site and a vendor, and of its lines. */
export function autoPoIds(siteId: string, vendorId: string, day: string, start: number) {
  const key = `auto-po|${siteId}|${vendorId}|${day}`;
  return {
    po: derivedUlid(start, key),
    create_op: derivedUlid(start, `${key}|create`),
    line: (partId: string, roomId: string) => derivedUlid(start, `${key}|${partId}|${roomId}`),
    line_op: (partId: string, roomId: string) =>
      derivedUlid(start, `${key}|${partId}|${roomId}|op`),
  };
}

/** Line id → received, over every live receipt naming a line. */
function receivedOf(state: PmStateView): Map<string, number> {
  const rows: Array<{
    po_line_id: string | null;
    reason: string;
    delta: number;
  }> = [];
  for (const s of state.scan("inventory_movement")) {
    if (!liveRow(s)) continue;
    const line = str(s.fields.po_line_id);
    const delta = num(s.fields.delta);
    if (!line || delta === null) continue;
    rows.push({ po_line_id: line, reason: String(s.fields.reason), delta });
  }
  return receivedByLine(rows);
}

/** The live lines of every live PO, by PO id. */
function linesByPo(state: PmStateView): Map<string, Array<EntityState & { cls: "editable" }>> {
  const out = new Map<string, Array<EntityState & { cls: "editable" }>>();
  for (const s of state.scan("purchase_order_line")) {
    if (!live(s)) continue;
    const po = str(s.fields.purchase_order_id);
    if (!po) continue;
    const list = out.get(po) ?? [];
    list.push(s);
    out.set(po, list);
  }
  return out;
}

/** The status updates the received figures call for (contracts §103.8). Pure over the state. */
export function planReceivedStates(state: PmStateView, now: number): InstanceWrite[] {
  const received = receivedOf(state);
  const lines = linesByPo(state);
  const writes: InstanceWrite[] = [];
  for (const po of state.scan("purchase_order")) {
    if (!live(po)) continue;
    const status = po.fields.status ?? "draft";
    if (!isPoStatus(status) || !PO_RECEIVABLE_STATUSES.has(status)) continue;
    const mine = (lines.get(po.entity_id) ?? []).map((l) => ({
      id: l.entity_id,
      qty: num(l.fields.qty) ?? 0,
    }));
    const to = poReceiveTarget(status, mine, received);
    if (!to) continue;
    const clock = po._clocks.status?.op_id ?? "-";
    writes.push({
      op_id: derivedUlid(ulidTime(po.entity_id), `po-status|${po.entity_id}|${to}|${clock}`),
      entity: "purchase_order",
      entity_id: po.entity_id,
      kind: "update",
      payload: { status: to, updated_at: now },
    });
  }
  return writes;
}

/** What the proposals of one site read from the state. */
export function proposalInputOf(state: PmStateView, siteId: string): ProposalInput {
  const parts: ProposalPart[] = [];
  for (const p of state.scan("part")) {
    if (!live(p) || p.fields.merged_into_id != null) continue;
    const site = str(p.fields.site_id);
    if (site !== null && site !== siteId) continue;
    parts.push({
      id: p.entity_id,
      site_id: site,
      min_qty: num(p.fields.min_qty),
      max_qty: num(p.fields.max_qty),
      unit: str(p.fields.unit),
      unit_cost: num(p.fields.unit_cost),
      vendor_id: str(p.fields.vendor_id),
    });
  }
  const rooms: ProposalRoom[] = [];
  for (const r of state.scan("storeroom")) {
    if (r.cls !== "editable") continue;
    const site = str(r.fields.site_id);
    if (site) rooms.push({ id: r.entity_id, site_id: site, deleted: r.fields.deleted_at != null });
  }
  const movements: ReservationMovement[] = [];
  for (const m of state.scan("inventory_movement")) {
    if (!liveRow(m) || m.fields.site_id !== siteId) continue;
    const delta = num(m.fields.delta);
    const part = str(m.fields.part_id);
    const room = str(m.fields.storeroom_id);
    if (delta !== null && part && room)
      movements.push({
        part_id: part,
        storeroom_id: room,
        delta,
        reason: String(m.fields.reason ?? ""),
        work_order_id: str(m.fields.work_order_id),
      });
  }
  // Contracts §109.1: what the site's open work orders hold (§105's projection, as the web).
  const reservations: ReservationRef[] = [];
  for (const r of state.scan("part_reservation")) {
    if (!live(r) || r.fields.site_id !== siteId) continue;
    const wo = str(r.fields.work_order_id);
    const part = str(r.fields.part_id);
    const room = str(r.fields.storeroom_id);
    const qty = num(r.fields.qty);
    if (wo && part && room && qty !== null)
      reservations.push({
        id: r.entity_id,
        work_order_id: wo,
        part_id: part,
        storeroom_id: room,
        qty,
      });
  }
  const held = heldByPart(
    reservationLines(reservations, movements, (id) => {
      const wo = state.get("work_order", id);
      if (wo?.cls !== "editable") return undefined;
      return {
        status: str(wo.fields.status) ?? "open",
        deleted: wo.fields.deleted_at != null,
      };
    }),
  );
  const siteLimits: SiteLimitsRow[] = [];
  for (const s of state.scan("part_site_limits")) {
    if (!live(s) || s.fields.site_id !== siteId) continue;
    siteLimits.push({
      part_id: String(s.fields.part_id),
      site_id: siteId,
      min_qty: num(s.fields.min_qty),
      max_qty: num(s.fields.max_qty),
    });
  }
  const roomLimits: ProposalRoomLimits[] = [];
  for (const s of state.scan("part_storeroom_limits")) {
    if (!live(s) || s.fields.site_id !== siteId) continue;
    roomLimits.push({
      part_id: String(s.fields.part_id),
      storeroom_id: String(s.fields.storeroom_id),
      min_qty: num(s.fields.min_qty),
      max_qty: num(s.fields.max_qty),
    });
  }
  const vendors = new Map<string, ProposalVendor>();
  for (const v of state.scan("vendor")) {
    if (live(v)) vendors.set(v.entity_id, { id: v.entity_id, site_id: str(v.fields.site_id) });
  }
  const offers: ProposalOffer[] = [];
  for (const o of state.scan("vendor_part")) {
    if (!live(o)) continue;
    offers.push({
      part_id: String(o.fields.part_id),
      vendor_id: String(o.fields.vendor_id),
      site_id: str(o.fields.site_id),
      preferred: o.fields.preferred === true,
      unit_price: num(o.fields.unit_price),
      vendor_part_no: str(o.fields.vendor_part_no),
      min_order_qty: num(o.fields.min_order_qty),
    });
  }
  const received = receivedOf(state);
  const lines = linesByPo(state);
  const onOrder: OnOrderLine[] = [];
  for (const po of state.scan("purchase_order")) {
    if (!live(po) || po.fields.site_id !== siteId) continue;
    const status = po.fields.status ?? "draft";
    if (!isPoStatus(status) || !PO_ON_ORDER_STATUSES.has(status)) continue;
    for (const l of lines.get(po.entity_id) ?? []) {
      const remaining = poRemaining(num(l.fields.qty) ?? 0, received.get(l.entity_id) ?? 0);
      if (remaining > 0) {
        onOrder.push({
          part_id: String(l.fields.part_id),
          storeroom_id: String(l.fields.storeroom_id),
          remaining,
        });
      }
    }
  }
  return {
    siteId,
    parts,
    rooms,
    stock: stockByPart(movements),
    siteLimits,
    roomLimits,
    offers,
    vendors,
    onOrder,
    held,
  };
}

/** One vendor's day of one site: the ops to push together. */
export interface AutoPoStep {
  site_id: string;
  vendor_id: string;
  po_id: string;
  /** The PO's create is among the writes (a new PO for the day). */
  creates: boolean;
  writes: InstanceWrite[];
}

/** The auto-PO steps at `now` (contracts §103.8). Pure over the state. */
export function planAutoPo(state: PmStateView, now: number): AutoPoStep[] {
  let settings: unknown = null;
  for (const o of state.scan("org")) {
    if (live(o)) settings = o.fields.settings;
  }
  const lines = linesByPo(state);
  const steps: AutoPoStep[] = [];
  for (const site of state.scan("site")) {
    if (!live(site) || !autoPoOn(settings, site.entity_id)) continue;
    const siteId = site.entity_id;
    const { day, start } = siteDay(now, pmZone(site.fields.timezone));
    const byVendor = new Map<string, ReorderProposal[]>();
    for (const p of reorderProposals(proposalInputOf(state, siteId))) {
      if (!p.vendor_id) continue;
      const list = byVendor.get(p.vendor_id) ?? [];
      list.push(p);
      byVendor.set(p.vendor_id, list);
    }
    for (const [vendorId, proposals] of [...byVendor].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
      const ids = autoPoIds(siteId, vendorId, day, start);
      const existing = state.get("purchase_order", ids.po);
      if (existing && (!live(existing) || (existing.fields.status ?? "draft") !== "draft")) {
        continue;
      }
      const taken = new Set(
        (lines.get(ids.po) ?? []).map((l) => `${l.fields.part_id}|${l.fields.storeroom_id}`),
      );
      const writes: InstanceWrite[] = [];
      for (const p of proposals) {
        const lineId = ids.line(p.part_id, p.storeroom_id);
        if (state.get("purchase_order_line", lineId)) continue;
        if (taken.has(`${p.part_id}|${p.storeroom_id}`)) continue;
        writes.push({
          op_id: ids.line_op(p.part_id, p.storeroom_id),
          entity: "purchase_order_line",
          entity_id: lineId,
          kind: "create",
          payload: {
            site_id: siteId,
            purchase_order_id: ids.po,
            part_id: p.part_id,
            storeroom_id: p.storeroom_id,
            qty: p.qty,
            unit_price: p.unit_price,
            vendor_part_no: p.vendor_part_no,
            created_at: now,
            updated_at: now,
          },
        });
      }
      if (writes.length === 0) continue;
      const creates = !existing;
      if (creates) {
        writes.unshift({
          op_id: ids.create_op,
          entity: "purchase_order",
          entity_id: ids.po,
          kind: "create",
          payload: {
            site_id: siteId,
            vendor_id: vendorId,
            status: "draft",
            auto: true,
            created_at: now,
            updated_at: now,
          },
        });
      }
      steps.push({ site_id: siteId, vendor_id: vendorId, po_id: ids.po, creates, writes });
    }
  }
  return steps;
}

export interface PurchasingRunReport {
  /** Received states this run committed. */
  statuses: number;
  /** Day POs this run created, and lines it added to any. */
  drafted: number;
  lines: number;
  /** Refusals other than a repeated op id. */
  refused: Array<{ op_id: string; reason: string }>;
}

export interface PurchasingOptions {
  /** The state to plan from; read on every run (a restore swaps the authority). */
  state: () => PmStateView;
  /** Commits instance-signed ops with the given op ids, in order, in one push. */
  push: (writes: readonly InstanceWrite[]) => Promise<PushResult>;
  clock?: ClockSource;
  /** Default 10 minutes; 0 = no timer (tests call `runNow()`). */
  intervalMs?: number;
  /** True while the runtime is busy (a restore): runs do nothing. */
  paused?: () => boolean;
  log?: (message: string) => void;
  onError?: (err: unknown) => void;
}

export class PurchasingRule {
  private readonly opts: PurchasingOptions;
  private readonly clock: ClockSource;
  private readonly intervalMs: number;
  private readonly log: (message: string) => void;
  private readonly onError: (err: unknown) => void;
  /** The last refusal logged per op id, so a stuck proposal is logged once. */
  private readonly lastRefusal = new Map<string, string>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private scheduled: ReturnType<typeof setTimeout> | null = null;
  private chain: Promise<unknown> = Promise.resolve();
  private pending = 0;
  private stopped = true;
  private closed = false;
  private muted = false;

  constructor(opts: PurchasingOptions) {
    this.opts = opts;
    this.clock = opts.clock ?? systemClock;
    this.intervalMs = opts.intervalMs ?? PURCHASING_INTERVAL_MS;
    this.log = opts.log ?? (() => {});
    this.onError = opts.onError ?? ((err) => console.error("[lkup] purchasing failed:", err));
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

  /** Silences the rule (the demo seeder writes history). */
  mute(on: boolean): void {
    this.muted = on;
  }

  /** Right after the authority accepted an op; never while replaying (like the notifier). */
  onAccepted(op: AcceptedOp): void {
    if (this.muted || this.closed) return;
    if (op.result.status !== "accepted") return;
    if (!TRIGGERS.has(op.entity) && !changesHolds(op)) return;
    this.trigger();
  }

  /** A run soon; triggers in a burst share one run. */
  trigger(): void {
    if (this.stopped || this.scheduled) return;
    this.scheduled = setTimeout(() => {
      this.scheduled = null;
      this.runNow().catch((err) => this.onError(err));
    }, 0);
    this.scheduled.unref?.();
  }

  /** Resolves once no run is scheduled or in progress (tests, the seeder). */
  async idle(): Promise<void> {
    while (this.scheduled || this.pending > 0) {
      await this.chain;
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
  }

  /** One run, after any run in progress: the received states, then the day's drafts. */
  runNow(): Promise<PurchasingRunReport> {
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
    return this.closed || this.muted || this.opts.paused?.() === true;
  }

  private note(rejected: PushResult["rejected"], report: PurchasingRunReport): void {
    for (const r of rejected) {
      // A repeated op id: another runner (or an earlier run) committed this very op.
      if (r.reason === "op_id_reused") continue;
      report.refused.push({ op_id: r.op_id, reason: r.reason });
      if (this.lastRefusal.get(r.op_id) !== r.reason) {
        this.lastRefusal.set(r.op_id, r.reason);
        this.log(`purchasing: an op was refused: ${r.reason}`);
      }
    }
  }

  private async pass(): Promise<PurchasingRunReport> {
    const report: PurchasingRunReport = { statuses: 0, drafted: 0, lines: 0, refused: [] };
    if (this.halted()) return report;
    const statuses = planReceivedStates(this.opts.state(), this.clock.now());
    for (const write of statuses) {
      if (this.halted()) return report;
      const res = await this.opts.push([write]);
      if (res.accepted.includes(write.op_id ?? "")) report.statuses += 1;
      this.note(res.rejected, report);
    }
    for (const step of planAutoPo(this.opts.state(), this.clock.now())) {
      if (this.halted()) return report;
      const res = await this.opts.push(step.writes);
      const accepted = new Set(res.accepted);
      for (const w of step.writes) {
        if (!accepted.has(w.op_id ?? "")) continue;
        if (w.entity === "purchase_order") report.drafted += 1;
        else report.lines += 1;
      }
      this.note(res.rejected, report);
    }
    if (report.drafted + report.lines > 0) {
      this.log(`purchasing: ${report.drafted} draft PO(s), ${report.lines} line(s) by the server`);
    }
    return report;
  }
}
