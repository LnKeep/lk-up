// A client node (phone, browser profile, station) as pure state (plan 5.2, 5.10, 5.11).
//
// Two stores, as the plan requires:
//   - `replica`: what the server sent and the node may read. Disposable; wiped on sign-out.
//   - one `Outbox` per person: their unsent ops, and their confirmed ops with receipts. Sealed
//     (kept but untouchable) when that person signs out with "Keep for later".
// The optimistic view is `replica` + the active person's pending ops, recomputed on demand, so a
// rejected op simply disappears from the view when it leaves the outbox. Contracts §57: the view
// is a `StoreView` — the replica's records shared, the ops' effects copied on write — built once
// per change of the replica or of the pending ops and handed to every reader until the next one.
//
// The one rule everything else hangs on: an op leaves the outbox only when the server's log shows
// it — a receipt in `pull` (or in `bootstrap`, which lists the node's own receipts). Never on the
// push response. A lost push response or a server crash after commit is then just a retry.

import type {
  BootstrapResult,
  Epoch,
  HeldOp,
  PullResult,
  PushResult,
  RecoverPayload,
  RecoverReport,
} from "./authority.ts";
import { type KeyPair, nodeProofMessage, signBytes, signOp } from "./crypto.ts";
import { type ClockSource, compareHlc, HlcDriftError, HybridClock, systemClock } from "./hlc.ts";
import { EntityStore, StoreView } from "./merge.ts";
import type { AcceptedOp, Op, OpKind, Payload, Receipt } from "./op.ts";
import type { PolicyRegistry } from "./policy.ts";
import type { EntityState } from "./state.ts";
import { type RandomSource, ulid } from "./ulid.ts";

export interface Outbox {
  actor_id: string;
  /** Sealed = the person signed out and kept their queue; nothing is pushed until they return. */
  sealed: boolean;
  /** Unconfirmed ops by op_id, in insertion order. */
  pending: Map<string, Op>;
  /** This person's ops the server has logged, with receipts — recovery material. */
  confirmed: Map<string, HeldOp>;
}

export interface AttentionItem {
  op: Op;
  /**
   * The server's receipt of the rejection, or null when the push answer refused the op before
   * the log (`rejectUnlogged`): no pull will ever carry a receipt for such an op.
   */
  receipt: Receipt | null;
  reason: string;
  status: "open" | "retried" | "discarded";
  /** op_id of the fixed op that replaced this one. */
  retried_as?: string;
  /**
   * op_id of the item this one rides with (contracts §60.2: a refused status transition with its
   * refused status change, `EntityPolicy.attentionPairing`): not listed by `attention()` on its
   * own — `attentionRiders` of its partner names it — and discarded and retried with it.
   */
  paired_with?: string;
}

/** A retry of a Needs attention item and what happened to the items riding with it. */
export interface RetryOutcome {
  op: Op;
  riders: Array<{ item: AttentionItem; op: Op | null }>;
}

export interface LocalWrite {
  entity: string;
  entity_id?: string;
  kind: OpKind;
  payload: Payload;
}

export interface ClientNodeOptions {
  node_id: string;
  keys: KeyPair;
  policies: PolicyRegistry;
  clock?: ClockSource;
  random?: RandomSource;
}

/**
 * Fills what every payload schema requires when the caller left it out (plan 5.2 payload
 * conventions): `created_at`/`updated_at` on `create`, `updated_at` on `update`, `by` (the
 * actor) and `at` on `append`/`retract`, `deleted_at` on `delete`. Keys already present win.
 */
export function fillOpPayload(
  kind: OpKind,
  payload: Payload,
  actorId: string,
  now: number,
): Payload {
  const filled: Payload = { ...payload };
  const put = (key: string, value: unknown) => {
    if (!(key in filled)) filled[key] = value;
  };
  switch (kind) {
    case "create":
      put("created_at", now);
      put("updated_at", now);
      break;
    case "update":
      put("updated_at", now);
      break;
    case "append":
    case "retract":
      put("by", actorId);
      put("at", now);
      break;
    case "delete":
      put("deleted_at", now);
      break;
  }
  return filled;
}

export class ClientNode {
  readonly node_id: string;
  readonly keys: KeyPair;
  readonly policies: PolicyRegistry;
  readonly hlc: HybridClock;
  readonly outboxes = new Map<string, Outbox>();
  readonly needsAttention: AttentionItem[] = [];
  /** Others' ops received with receipts; part of the replica, wiped with it. */
  readonly replicaHeld = new Map<string, HeldOp>();
  replica: EntityStore;
  epoch: string | null = null;
  epochs: Epoch[] = [];
  confirmed_seq = 0;
  /** Cursor of the last pull/bootstrap response applied; echoed with every pull request. */
  cursor = 0;
  activeActor: string | null = null;

  private readonly clock: ClockSource;
  private readonly random: RandomSource;
  /**
   * The last view and what it was built from: the replica, its change count and its number of
   * conflict notes (a note pushed to the array directly is seen too), the ops.
   */
  private lastView: {
    replica: EntityStore;
    stamp: string;
    ops: readonly Op[];
    view: StoreView;
  } | null = null;
  private lastConfirmed: { replica: EntityStore; stamp: string; view: StoreView } | null = null;
  /** Ops of a batch still being written: in the outbox and the view, not pushed yet. */
  private readonly unfinished = new Set<string>();

  constructor(opts: ClientNodeOptions) {
    this.node_id = opts.node_id;
    this.keys = opts.keys;
    this.policies = opts.policies;
    this.clock = opts.clock ?? systemClock;
    this.random = opts.random ?? Math.random;
    this.hlc = new HybridClock(opts.node_id, this.clock);
    this.replica = new EntityStore(opts.policies);
  }

  newId(): string {
    return ulid(this.clock.now(), this.random);
  }

  /**
   * Proof that this device holds its key (contracts §128.3): the server's instance id (from
   * `/api/health`), the node id and the clock's now, signed. A sign-in that re-binds the device to
   * another person carries it (`node_proof`); it holds on that server only.
   */
  async nodeProof(instanceId: string): Promise<{ at: number; sig: string }> {
    // An integer: a corrected clock may carry a fraction, the server wants whole milliseconds.
    const at = Math.round(this.clock.now());
    return {
      at,
      sig: await signBytes(this.keys.privateKey, nodeProofMessage(instanceId, this.node_id, at)),
    };
  }

  // ----- people -----

  /** A person signs in. A different person than before means the replica is wiped first. */
  signIn(actorId: string): void {
    if (this.activeActor !== null && this.activeActor !== actorId) this.clearReplica();
    this.activeActor = actorId;
    const box = this.outboxFor(actorId);
    box.sealed = false;
  }

  /**
   * Sign-out wipes the replica. The person's queue is never dropped silently: "keep" seals it
   * (encrypted at rest in the real app, inaccessible to the next person), "discard" needs the
   * explicit confirmation the UI collects before calling this.
   */
  signOut(mode: "keep" | "discard"): void {
    if (this.activeActor === null) return;
    const box = this.outboxFor(this.activeActor);
    if (mode === "discard") box.pending.clear();
    box.sealed = true;
    this.activeActor = null;
    this.clearReplica();
  }

  private outboxFor(actorId: string): Outbox {
    let box = this.outboxes.get(actorId);
    if (!box) {
      box = { actor_id: actorId, sealed: false, pending: new Map(), confirmed: new Map() };
      this.outboxes.set(actorId, box);
    }
    return box;
  }

  private requireActive(): { actorId: string; box: Outbox } {
    if (this.activeActor === null) throw new Error("no person signed in on this node");
    return { actorId: this.activeActor, box: this.outboxFor(this.activeActor) };
  }

  clearReplica(): void {
    this.replica = new EntityStore(this.policies);
    this.replicaHeld.clear();
    this.epoch = null;
    this.epochs = [];
    this.confirmed_seq = 0;
    this.cursor = 0;
  }

  // ----- writes -----

  /**
   * Creates a signed op for the active person and queues it; the view shows it at once. The
   * payload is completed from the node clock (`fillOpPayload`); a `retract` whose target row is
   * in the view copies that row's fields (a retract row is a full copy naming `retracts`, see
   * `@lkup/schema`), the caller's keys winning. For an update of an editable record the payload
   * gets `_base`: the op_id of the value seen for each field written, so conflicts can be told
   * apart from sequential edits (see merge.ts).
   */
  async localWrite(input: LocalWrite, opts: { holdBack?: boolean } = {}): Promise<Op> {
    const { actorId, box } = this.requireActive();
    const entityId = input.entity_id ?? this.newId();
    let payload = input.payload;
    if (input.kind === "retract" && typeof payload.retracts === "string") {
      const target = this.get(input.entity, payload.retracts);
      if (target?.cls === "row") {
        const { by: _by, at: _at, retracts: _r, ...copied } = target.fields;
        payload = { ...copied, ...payload };
      }
    }
    payload = fillOpPayload(input.kind, payload, actorId, this.clock.now());
    if (input.kind === "update" && !("_base" in payload)) {
      const current = this.get(input.entity, entityId);
      const clocks = current?.cls === "editable" ? current._clocks : {};
      const base: Record<string, string | null> = {};
      for (const field of Object.keys(payload)) base[field] = clocks[field]?.op_id ?? null;
      payload = { ...payload, _base: base };
    }
    const op = await signOp(
      {
        op_id: this.newId(),
        hlc: this.hlc.send(),
        node_id: this.node_id,
        actor_id: actorId,
        entity: input.entity,
        entity_id: entityId,
        kind: input.kind,
        payload,
        schema_v: this.policies.schema_v,
      },
      this.keys.privateKey,
    );
    box.pending.set(op.op_id, op);
    if (opts.holdBack) this.unfinished.add(op.op_id);
    return op;
  }

  /**
   * Lets the held-back ops of a finished batch go out with the next push (`localWrite` with
   * `holdBack`, `PersistentClientNode.localWriteMany`).
   */
  release(opIds: Iterable<string>): void {
    for (const id of opIds) this.unfinished.delete(id);
  }

  /**
   * What the next push carries: the pending ops minus those of a batch still being written. A
   * multi-step write is one unit (STATUS → Decisions 28.09): its ops are signed one by one — each
   * sees the ones before it in the view — and a sync round running between two of them must not
   * send the first alone.
   */
  pushableOps(): Op[] {
    const ops = this.pendingOps();
    return this.unfinished.size === 0 ? ops : ops.filter((op) => !this.unfinished.has(op.op_id));
  }

  /** Everything the active person has not seen confirmed, in HLC order; pushed whole every time. */
  pendingOps(): Op[] {
    if (this.activeActor === null) return [];
    const box = this.outboxFor(this.activeActor);
    if (box.sealed) return [];
    return [...box.pending.values()].sort((a, b) => compareHlc(a.hlc, b.hlc));
  }

  /**
   * Server-confirmed state plus the active person's pending ops applied on top (contracts §57):
   * the same object until the replica or the pending ops change, then a new one built in O(ops).
   * Read-only; it reads as `replica.clone()` with every pending op applied would.
   */
  view(): StoreView {
    const ops = this.pendingOps();
    const stamp = this.replicaStamp();
    const last = this.lastView;
    if (
      last !== null &&
      last.replica === this.replica &&
      last.stamp === stamp &&
      last.ops.length === ops.length &&
      last.ops.every((op, i) => op === ops[i])
    ) {
      return last.view;
    }
    const view = new StoreView(this.replica, ops);
    this.lastView = { replica: this.replica, stamp, ops, view };
    return view;
  }

  /**
   * The server-confirmed replica alone, as a view: a new object whenever the replica changes, so
   * a reader that keeps what it derived from one (a React memo) sees the change.
   */
  confirmedView(): StoreView {
    const stamp = this.replicaStamp();
    const last = this.lastConfirmed;
    if (last !== null && last.replica === this.replica && last.stamp === stamp) return last.view;
    const view = new StoreView(this.replica);
    this.lastConfirmed = { replica: this.replica, stamp, view };
    return view;
  }

  /** What a view of the replica depends on besides its identity. */
  private replicaStamp(): string {
    return `${this.replica.changes}/${this.replica.conflictNotes.length}`;
  }

  get(entity: string, entityId: string): EntityState | undefined {
    return this.view().get(entity, entityId);
  }

  // ----- server responses -----

  /**
   * The push response confirms nothing: the receipts are kept as information (the UI may show
   * "sent, awaiting confirmation") but every op stays in the outbox until a pull shows it.
   */
  applyPushResponse(res: PushResult): { epochChanged: boolean } {
    return { epochChanged: this.epoch !== null && res.epoch !== this.epoch };
  }

  /**
   * Applies a pull response. A response computed against a cursor we no longer hold (a stale or
   * reordered response) is discarded: its `forget`/`resend` would not match our replica.
   */
  applyPull(res: PullResult): { epochChanged: boolean; applied: boolean } {
    if (this.epoch !== null && res.epoch !== this.epoch) {
      return { epochChanged: true, applied: false };
    }
    if (res.base_cursor !== this.cursor) return { epochChanged: false, applied: false };
    this.epoch = res.epoch;
    this.epochs = res.epochs;

    const receipts = new Map(res.receipts.map((r) => [r.op_id, r]));
    for (const op of res.ops) {
      this.observe(op.hlc);
      this.replica.apply(op);
      const receipt = receipts.get(op.op_id);
      if (receipt && op.node_id !== this.node_id) {
        this.replicaHeld.set(op.op_id, { op: stripAccepted(op), receipt });
      }
    }
    for (const receipt of res.receipts) this.confirmOwn(receipt);
    // Contracts §127.3: one sweep. A person left without a site is told to forget everything they
    // held — thousands of keys in one batch — so the held ops are scanned once against a set of the
    // forgotten keys, not once per key.
    if (res.forget.length > 0) {
      const forgotten = new Set<string>();
      for (const ref of res.forget) {
        this.replica.remove(ref.entity, ref.entity_id);
        forgotten.add(`${ref.entity}/${ref.entity_id}`);
      }
      for (const [id, h] of this.replicaHeld) {
        if (forgotten.has(`${h.op.entity}/${h.op.entity_id}`)) this.replicaHeld.delete(id);
      }
    }
    for (const state of res.resend) {
      this.observeState(state);
      this.replica.put(state);
    }
    this.confirmed_seq = res.seq_high;
    this.cursor = res.cursor;
    return { epochChanged: false, applied: true };
  }

  /**
   * A filtered snapshot replaces the replica; own receipts in it confirm or reject outbox ops.
   * A bootstrap from an epoch we do not know is not applied: recovery comes first.
   */
  applyBootstrap(res: BootstrapResult): { epochChanged: boolean } {
    if (this.epoch !== null && res.epoch !== this.epoch) return { epochChanged: true };
    this.replica = new EntityStore(this.policies);
    this.replicaHeld.clear();
    for (const s of res.states) {
      this.observeState(s);
      this.replica.put(s);
    }
    this.epoch = res.epoch;
    this.epochs = res.epochs;
    this.confirmed_seq = res.seq_high;
    this.cursor = res.cursor;
    for (const receipt of res.receipts) this.confirmOwn(receipt);
    return { epochChanged: false };
  }

  /**
   * A state that arrives without its ops (bootstrap, `resend`) carries the stamps of the writes
   * behind it; the clock must pass them too, or the first local edit of a field the server wrote
   * "later" by a phone's lagging clock is refused as `stale_write` on a strict field.
   */
  private observeState(state: EntityState): void {
    if (state.cls === "row") {
      this.observe(state.hlc);
      return;
    }
    for (const stamp of Object.values(state._clocks)) this.observe(stamp.hlc);
  }

  /** Keeps the local clock ahead of everything it has seen; a far-future op cannot drag it. */
  private observe(hlc: string): void {
    try {
      this.hlc.receive(hlc);
    } catch (e) {
      if (!(e instanceof HlcDriftError)) throw e;
    }
  }

  /**
   * A receipt for one of this node's ops: accepted -> out of the outbox into `confirmed`;
   * rejected -> out of the outbox into Needs attention (already discarded when the entity's policy
   * calls the refusal quiet, contracts §60.1). Receipts for ops the node does not hold any more are
   * ignored (already confirmed, or discarded).
   */
  private confirmOwn(receipt: Receipt): void {
    for (const box of this.outboxes.values()) {
      const op = box.pending.get(receipt.op_id);
      if (!op) continue;
      box.pending.delete(receipt.op_id);
      if (receipt.result.status === "accepted") {
        box.confirmed.set(op.op_id, { op, receipt });
      } else {
        const reason = receipt.result.reason ?? "rejected";
        // Contracts §60.1: a refusal the policy calls quiet (a refused auto-start) is kept as
        // evidence for recovery but never shown: it is born discarded.
        const quiet = this.policies.get(op.entity)?.quietRefusal?.(op, reason) === true;
        this.addAttention({ op, receipt, reason, status: quiet ? "discarded" : "open" });
      }
      return;
    }
  }

  /**
   * A refused op enters Needs attention; when its entity pairs it with an earlier refused op of
   * the same person (`attentionPairing`, contracts §60.2) it rides with that one: hidden on its
   * own, discarded with it (at once, when the partner is already discarded).
   */
  private addAttention(item: AttentionItem): void {
    const pairing = this.policies.get(item.op.entity)?.attentionPairing;
    if (pairing) {
      const earlier = this.needsAttention.filter(
        (i) =>
          i.status !== "retried" &&
          i.paired_with === undefined &&
          i.op.actor_id === item.op.actor_id,
      );
      const partnerId = pairing.partner(
        item.op,
        earlier.map((i) => i.op),
      );
      const partner = partnerId ? earlier.find((i) => i.op.op_id === partnerId) : undefined;
      if (partner) {
        item.paired_with = partner.op.op_id;
        if (partner.status === "discarded") item.status = "discarded";
      }
    }
    this.needsAttention.push(item);
  }

  // ----- recovery (plan 5.2 layer 2) -----

  /**
   * The server answered with an epoch we do not know: walk the chain and collect everything we
   * hold from our epoch past the point the server was restored to — own and others' ops with
   * their receipts — plus the active person's outbox. Returns null when nothing changed.
   */
  detectEpochChange(serverEpoch: string, epochs: Epoch[]): RecoverPayload | null {
    if (this.epoch === null || serverEpoch === this.epoch) return null;
    const lostAfter = new Map<string, number>();
    for (const e of epochs) {
      if (e.restored_from_epoch !== null) lostAfter.set(e.restored_from_epoch, e.restored_seq ?? 0);
    }
    const held: HeldOp[] = [];
    const consider = (h: HeldOp) => {
      const threshold = lostAfter.get(h.receipt.epoch_id);
      // Unknown epoch on the server side (keys lost, new instance): send it, the server decides.
      if (threshold === undefined || h.receipt.server_seq > threshold) held.push(h);
    };
    for (const h of this.replicaHeld.values()) consider(h);
    for (const box of this.outboxes.values()) {
      for (const h of box.confirmed.values()) consider(h);
    }
    // Rejections carry receipts too: evidence that those sequence numbers were not gaps. An op
    // refused before the log has none and is no evidence of anything.
    for (const item of this.needsAttention) {
      if (item.receipt) consider({ op: item.op, receipt: item.receipt });
    }
    return { node_id: this.node_id, held, outbox: this.pendingOps() };
  }

  /**
   * After `recover` the client re-bootstraps; the report's receipts are information only. Ops
   * that were re-validated and rejected reach Needs attention through the bootstrap receipts.
   */
  applyRecoverReport(_report: RecoverReport): void {
    // The next `applyBootstrap` moves confirmed ops out of the outbox and rejected ones to
    // Needs attention. Nothing to do here: the rule "confirmed only by the server's log" holds.
  }

  // ----- Needs attention -----

  /** Open items, one per decision: an item riding with another is listed under it only. */
  attention(): AttentionItem[] {
    return this.needsAttention.filter((i) => i.status === "open" && i.paired_with === undefined);
  }

  /** Open items riding with `opId` (contracts §60.2): shown, discarded and retried with it. */
  attentionRiders(opId: string): AttentionItem[] {
    return this.needsAttention.filter((i) => i.status === "open" && i.paired_with === opId);
  }

  /**
   * Fix and retry: a new op (new id, new clock) with the corrected payload replaces the old. The
   * old `_base` and `updated_at` are dropped so the retry is stamped against what the node sees
   * now; the fix may set them explicitly.
   */
  async retry(opId: string, fix: (payload: Payload) => Payload): Promise<Op> {
    return (await this.retryWithRiders(opId, fix)).op;
  }

  /**
   * `retry`, plus the items riding with this one (contracts §60.2): each is written again after
   * it — with `attentionPairing.retryPayload` from the record as it was just before the retry, or
   * unchanged — or discarded when that says it no longer applies. With `holdBack` the new ops
   * wait for `release` before a push carries them (written as one unit).
   */
  async retryWithRiders(
    opId: string,
    fix: (payload: Payload) => Payload,
    opts: { holdBack?: boolean } = {},
  ): Promise<RetryOutcome> {
    const item = this.needsAttention.find((i) => i.op.op_id === opId && i.status === "open");
    if (!item) throw new Error(`no open Needs attention item for ${opId}`);
    const riders = this.attentionRiders(opId);
    const before = this.get(item.op.entity, item.op.entity_id);
    const { _base: _oldBase, ...fixed } = fix(item.op.payload);
    if (item.op.kind === "update" && fixed.updated_at === item.op.payload.updated_at) {
      delete fixed.updated_at;
    }
    const op = await this.localWrite(
      { entity: item.op.entity, entity_id: item.op.entity_id, kind: item.op.kind, payload: fixed },
      opts,
    );
    item.status = "retried";
    item.retried_as = op.op_id;
    const outcome: RetryOutcome = { op, riders: [] };
    for (const rider of riders) {
      const pairing = this.policies.get(rider.op.entity)?.attentionPairing;
      const payload = pairing?.retryPayload
        ? pairing.retryPayload(rider.op, op, before)
        : resendPayload(rider.op);
      if (payload === null) {
        rider.status = "discarded";
        outcome.riders.push({ item: rider, op: null });
        continue;
      }
      const append = rider.op.kind === "append";
      const again = await this.localWrite(
        {
          entity: rider.op.entity,
          entity_id: append ? undefined : rider.op.entity_id,
          kind: rider.op.kind,
          payload,
        },
        opts,
      );
      rider.status = "retried";
      rider.retried_as = again.op_id;
      outcome.riders.push({ item: rider, op: again });
    }
    return outcome;
  }

  /**
   * Discards an open item together with what rides with it (contracts §60.2: discarding a
   * status change or its transition discards both). Returns the items it changed.
   */
  discard(opId: string): AttentionItem[] {
    const item = this.needsAttention.find((i) => i.op.op_id === opId && i.status === "open");
    if (!item) return [];
    const lead =
      item.paired_with === undefined
        ? item
        : (this.needsAttention.find((i) => i.op.op_id === item.paired_with) ?? item);
    const changed: AttentionItem[] = [];
    for (const i of [lead, item, ...this.attentionRiders(lead.op.op_id)]) {
      if (i.status !== "open" || changed.includes(i)) continue;
      i.status = "discarded";
      changed.push(i);
    }
    return changed;
  }

  /**
   * The push answer named this op `rejected` without a receipt: the server refused it before
   * the log (`op_id_invalid`, `op_id_reused`), so no pull will ever confirm or reject it and it
   * would wait in the outbox for good. It goes to Needs attention with the reason and no receipt;
   * a retry gives it a new op id. Refusals that name the node rather than the op
   * (`node_mismatch`, `bad_signature`, `node_unknown`, `node_revoked`) do not belong here: the op
   * may be fine once the device is paired again, so it stays queued and the app fixes the
   * session (contracts §34). Returns false when the op is not pending.
   */
  rejectUnlogged(opId: string, reason: string): boolean {
    for (const box of this.outboxes.values()) {
      const op = box.pending.get(opId);
      if (!op) continue;
      box.pending.delete(opId);
      this.addAttention({ op, receipt: null, reason, status: "open" });
      return true;
    }
    return false;
  }
}

/** A refused op's payload to send again as it was: new `_base`, `updated_at` and `at` stamps. */
function resendPayload(op: Op): Payload {
  const { _base: _b, ...payload } = op.payload;
  if (op.kind === "update") delete payload.updated_at;
  if (op.kind === "append" || op.kind === "retract") delete payload.at;
  return payload;
}

function stripAccepted(op: AcceptedOp): Op {
  const { epoch_id: _e, server_seq: _s, content_hash: _h, result: _r, ...rest } = op;
  return rest;
}
