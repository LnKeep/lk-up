// The authority (plan 5.2, 5.11) as a pure state machine: no I/O, no clock of its own, no
// persistence. `apps/server` wraps it with SQLite (ops log + state in one transaction) and HTTP.
//
// Commit model: an op is committed when its log entry (epoch_id, server_seq, content_hash, result)
// and its state change are recorded together — here one synchronous block, in the server one SQLite
// transaction with synchronous=FULL. The receipt is produced *after* that. A "crash between commit
// and response" is therefore: the log has the entry, the client never saw the receipt; the client
// retries the push and the duplicate op_id returns the original receipt (idempotency).

import { hasOnlySafeKeys } from "./canonical.ts";
import {
  importPublicKeyB64,
  type KeyPair,
  signReceipt,
  verifyOp,
  verifyReceipt,
} from "./crypto.ts";
import {
  type ClockSource,
  HLC_MAX_DRIFT_MS,
  HlcDriftError,
  HybridClock,
  isHlc,
  parseHlc,
  systemClock,
} from "./hlc.ts";
import { EntityStore } from "./merge.ts";
import {
  type AcceptedOp,
  contentHash,
  isMetaKey,
  isOpKind,
  type Op,
  type OpResult,
  type Receipt,
  stripServerFields,
} from "./op.ts";
import type { ActorCtx, PolicyRegistry, ReadPredicate, WriteCheck } from "./policy.ts";
import { compareStamp, type EntityState, entityKey } from "./state.ts";
import { isUlid, type RandomSource, ulid } from "./ulid.ts";

export interface NodeRecord {
  node_id: string;
  /** Person signed in on this node; ops must carry the same actor_id. */
  actor_id: string;
  /** Raw Ed25519 public key, base64. */
  public_key: string;
  revoked: boolean;
}

export interface Epoch {
  id: string;
  restored_from_epoch: string | null;
  restored_seq: number | null;
}

export interface NodeCtx {
  node_id: string;
}

export interface EntityRef {
  entity: string;
  entity_id: string;
}

export interface PushResult {
  accepted: string[];
  rejected: Array<{ op_id: string; reason: string }>;
  epoch: string;
  seq_high: number;
  /** One receipt per logged op in this push (duplicates get their original receipt). */
  receipts: Receipt[];
}

export interface PullResult {
  epoch: string;
  epochs: Epoch[];
  seq_high: number;
  /** The client's cursor this response was computed against; apply only if it is still current. */
  base_cursor: number;
  /** New cursor for the node: send it with the next pull. */
  cursor: number;
  /** Accepted ops with server_seq > since on records the node may read, in server order. */
  ops: AcceptedOp[];
  /** Receipts for every op in `ops` plus the node's own ops (accepted or rejected) in range. */
  receipts: Receipt[];
  /** Records that stopped being visible to this node since its last pull/bootstrap. */
  forget: EntityRef[];
  /** Full states of records that became visible and whose history predates `since`. */
  resend: EntityState[];
}

export interface BootstrapResult {
  epoch: string;
  epochs: Epoch[];
  seq_high: number;
  cursor: number;
  states: EntityState[];
  /** Receipts for the node's own ops present in the current epoch's log. */
  receipts: Receipt[];
}

export interface HeldOp {
  op: Op;
  receipt: Receipt;
}

export interface RecoverPayload {
  node_id: string;
  /** Ops with receipts from earlier epochs (own and others'), as the client holds them. */
  held: HeldOp[];
  /** The client's outbox: ops never confirmed by any pull. */
  outbox: Op[];
}

export interface RecoverReport {
  /** Ops re-applied with their original results (numbers unchanged), new to this epoch. */
  restored: number;
  /** Unsent, unverifiable or previously rejected ops that went through normal validation. */
  revalidated: { accepted: number; rejected: number };
  /** Ops the restored log already had (seq within the snapshot, or sent twice). */
  already_present: number;
  /** op_ids rejected during revalidation, with reasons (client moves them to Needs attention). */
  rejected: Array<{ op_id: string; reason: string }>;
  /** Holes in the previous epochs' sequence, over everything recovered so far from all devices. */
  known_gaps: {
    count: number;
    ranges: Array<{ epoch_id: string; from_seq: number; to_seq: number }>;
  };
  missing_blobs: string[];
  /** Receipts in the new epoch for every op in the payload that is now in the log. */
  receipts: Receipt[];
  epoch: string;
  seq_high: number;
}

/** One committed op: what the log holds and what the journal export writes per line. */
export interface LogEntry {
  op: AcceptedOp;
  receipt: Receipt;
}

export interface AuthorityHooks {
  /**
   * Side effects (notifications, PM generation, webhooks) and registry upkeep (the server
   * re-derives a person's `ActorCtx` after an accepted `membership` op). Not called while
   * recovering; the authority is passed so the hook can call `setActor` and read state.
   */
  onAccepted?: (op: AcceptedOp, authority: Authority) => void;
  /** Blob presence check for `missing_blobs`; default: every blob is missing. */
  hasBlob?: (sha256: string) => boolean;
  /**
   * The transaction boundary of `commit` (plan 5.2). Called once per logged op with the entry
   * about to be recorded; the hook must call `apply()` exactly once, which performs the in-memory
   * change (log, state, counters). The server wraps it in one SQLite transaction: write the
   * `ops` row, `apply()`, write the projection. If the hook throws, the receipt is not returned
   * and the caller decides what to do with a possibly half-applied memory (the server exits and
   * rebuilds from the durable log). Not called by `loadLog`, whose entries are already durable.
   */
  commit?: (entry: LogEntry, apply: () => void) => void;
  /**
   * Contracts §90: whom a node may act for. `undefined` (or no hook) = the default rule: the op's
   * `actor_id` must be the person bound to the node, who acts with their own `ActorCtx`. A shared
   * station answers instead — the actor to check the op with (the person scoped to the station's
   * site) while that person's PIN session on the station is live, otherwise the reason the op is
   * refused. Called for every authentic op in `validate` (pushes and recovery) and for the bound
   * person on pull and bootstrap (a reason there throws `AuthorityError` with it as the code).
   */
  nodeActor?: (node: NodeRecord, actorId: string) => ActorCtx | string | undefined;
}

export interface AuthorityOptions {
  instanceKey: KeyPair;
  policies: PolicyRegistry;
  writeCheck: WriteCheck;
  readPredicate: ReadPredicate;
  clock?: ClockSource;
  random?: RandomSource;
  instanceId?: string;
  /** Id of the single initial epoch. Ignored when `epochs` is given. */
  epochId?: string;
  /** The whole epoch chain as persisted by the server, oldest first; the last one is current. */
  epochs?: readonly Epoch[];
  hooks?: AuthorityHooks;
}

const MAX_CURSORS_PER_NODE = 64;

export class AuthorityError extends Error {
  readonly code: string;
  constructor(code: string, message?: string) {
    super(message ?? code);
    this.name = "AuthorityError";
    this.code = code;
  }
}

/** State an authority is restored from: what a snapshot backup contains (plan 5.2 layer 2). */
export interface AuthoritySnapshot {
  epoch: Epoch;
  seq_high: number;
  states: EntityState[];
  log: LogEntry[];
  counters: Array<[string, number]>;
  nodes: NodeRecord[];
  actors: ActorCtx[];
  epochs: Epoch[];
}

/**
 * What the server loads before the log tail once retention has pruned the log (plan 5.2,
 * docs/PHASE1_CONTRACTS.md §11): the highest pruned `server_seq` of the current epoch, every
 * record as it was when the floor was written, and the numbering counters. `seq` is 0 when the
 * floor belongs to an earlier epoch (a restored snapshot): the states still count, the current
 * epoch's log starts at 1.
 */
export interface LogFloor {
  seq: number;
  states: readonly EntityState[];
  counters: Readonly<Record<string, number>>;
}

export class Authority {
  readonly instanceKey: KeyPair;
  readonly policies: PolicyRegistry;
  readonly store: EntityStore;
  readonly epochs: Epoch[];
  readonly counters = new Map<string, number>();
  readonly log: LogEntry[] = [];
  readonly recoveryInbox: HeldOp[] = [];
  /** Old-epoch sequence numbers seen in verified receipts, to compute known gaps. */
  readonly recoveredSeqs = new Map<string, Set<number>>();

  private readonly writeCheck: WriteCheck;
  private readonly readPredicate: ReadPredicate;
  private readonly clock: ClockSource;
  private readonly random: RandomSource;
  private readonly hooks: AuthorityHooks;
  private readonly hlc: HybridClock;
  private readonly nodes = new Map<string, NodeRecord>();
  private readonly nodeKeys = new Map<string, CryptoKey>();
  private readonly actors = new Map<string, ActorCtx>();
  private readonly byOpId = new Map<string, LogEntry>();
  /**
   * Per node and record, the last op the node logged there (accepted or rejected): what
   * `InvariantCtx.priorOfNode` answers (contracts §60.2). Kept in log order by `enter`, `loadLog`
   * and `restoreFrom`; `pruneLog` drops what it prunes, so a restart from the pruned log agrees.
   */
  private readonly lastOfNode = new Map<string, AcceptedOp>();
  private readonly firstSeq = new Map<string, number>();
  /**
   * Per node, the set of visible records at each pull/bootstrap cursor the server handed out.
   * `forget`/`resend` are computed against the cursor the client echoes back, never against the
   * last response the server *generated* — that response may have been lost on the wire.
   * Old cursors are pruned; a client echoing a pruned cursor is told to bootstrap.
   */
  private readonly visibleAt = new Map<string, Map<number, Set<string>>>();
  private cursorSeq = 0;
  private seqHigh = 0;
  private floorSeq = 0;
  private recovering = false;
  /** Tail of the queue of mutating calls (`push`, `recover`); see `exclusive`. */
  private mutations: Promise<void> = Promise.resolve();

  constructor(opts: AuthorityOptions) {
    this.instanceKey = opts.instanceKey;
    this.policies = opts.policies;
    this.writeCheck = opts.writeCheck;
    this.readPredicate = opts.readPredicate;
    this.clock = opts.clock ?? systemClock;
    this.random = opts.random ?? Math.random;
    this.hooks = opts.hooks ?? {};
    const instanceId = opts.instanceId ?? ulid(this.clock.now(), this.random);
    this.hlc = new HybridClock(instanceId, this.clock);
    this.store = new EntityStore(opts.policies);
    if (opts.epochs && opts.epochs.length > 0) {
      this.epochs = opts.epochs.map((e) => ({ ...e }));
    } else {
      this.epochs = [
        {
          id: opts.epochId ?? ulid(this.clock.now(), this.random),
          restored_from_epoch: null,
          restored_seq: null,
        },
      ];
    }
  }

  get epoch(): string {
    const current = this.epochs[this.epochs.length - 1];
    if (!current) throw new Error("authority has no epoch");
    return current.id;
  }

  get seq_high(): number {
    return this.seqHigh;
  }

  /** The log floor: the highest `server_seq` of the current epoch that retention pruned (0 = none). */
  get floor_seq(): number {
    return this.floorSeq;
  }

  // ----- registry (server-only tables, never synced) -----

  async registerNode(record: NodeRecord): Promise<void> {
    this.nodeKeys.set(record.node_id, await importPublicKeyB64(record.public_key));
    this.nodes.set(record.node_id, { ...record });
  }

  revokeNode(nodeId: string): void {
    const n = this.nodes.get(nodeId);
    if (n) n.revoked = true;
  }

  /** Switches the person signed in on a node (station/kiosk, or a phone changing user). */
  bindNode(nodeId: string, actorId: string): void {
    const n = this.nodes.get(nodeId);
    if (!n) throw new AuthorityError("node_unknown");
    n.actor_id = actorId;
  }

  getNode(nodeId: string): NodeRecord | undefined {
    return this.nodes.get(nodeId);
  }

  /** Adds or updates a person's role and sites (admin action; changes visibility on next pull). */
  setActor(actor: ActorCtx): void {
    const copy: ActorCtx = { ...actor, site_ids: [...actor.site_ids] };
    if (actor.site_roles) copy.site_roles = { ...actor.site_roles };
    // Contracts §118.3: the switches a custom role takes away, copied list by list.
    if (actor.site_switches) {
      copy.site_switches = Object.fromEntries(
        Object.entries(actor.site_switches).map(([site, keys]) => [site, [...keys]]),
      );
    }
    this.actors.set(actor.actor_id, copy);
  }

  getActor(actorId: string): ActorCtx | undefined {
    return this.actors.get(actorId);
  }

  receiptOf(opId: string): Receipt | undefined {
    return this.byOpId.get(opId)?.receipt;
  }

  // ----- push -----

  /**
   * @param clientEpoch the epoch the client believes it is in; a mismatch means the server was
   * restored since the client last synced, and nothing is committed until the client recovers.
   */
  push(ops: readonly Op[], ctx: NodeCtx, clientEpoch?: string): Promise<PushResult> {
    return this.exclusive(() => this.pushNow(ops, ctx, clientEpoch));
  }

  /**
   * Runs one mutating call (push, recover) after every earlier one has finished. A commit takes
   * `seq_high + 1` and then awaits the receipt signature; validation reads state before that.
   * Two calls interleaving at those awaits would validate against the same state and log the
   * same `server_seq` (the server's `UNIQUE(epoch_id, server_seq)` then fails and it exits).
   */
  private exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.mutations.then(fn);
    this.mutations = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private async pushNow(
    ops: readonly Op[],
    ctx: NodeCtx,
    clientEpoch?: string,
  ): Promise<PushResult> {
    if (clientEpoch !== undefined && clientEpoch !== this.epoch) {
      throw new AuthorityError("epoch_changed", "recover, then push again");
    }
    const result: PushResult = {
      accepted: [],
      rejected: [],
      epoch: this.epoch,
      seq_high: this.seqHigh,
      receipts: [],
    };
    const node = this.nodes.get(ctx.node_id);
    for (const op of ops) {
      const outcome = await this.pushOne(op, ctx, node);
      if (outcome.receipt) {
        result.receipts.push(outcome.receipt);
        if (outcome.receipt.result.status === "accepted") result.accepted.push(op.op_id);
        else result.rejected.push({ op_id: op.op_id, reason: outcome.receipt.result.reason ?? "" });
      } else {
        result.rejected.push({ op_id: op.op_id, reason: outcome.reason ?? "rejected" });
      }
    }
    result.seq_high = this.seqHigh;
    return result;
  }

  private async pushOne(
    op: Op,
    ctx: NodeCtx,
    node: NodeRecord | undefined,
  ): Promise<{ receipt?: Receipt; reason?: string }> {
    // Identity checks: failures here are not logged and get no receipt (the op may be forged).
    if (!node) return { reason: "node_unknown" };
    if (node.revoked) return { reason: "node_revoked" };
    if (op.node_id !== ctx.node_id) return { reason: "node_mismatch" };
    if (typeof op.op_id !== "string" || !isUlid(op.op_id)) return { reason: "op_id_invalid" };

    const hash = await contentHash(op);
    const existing = this.byOpId.get(op.op_id);
    if (existing) {
      // Idempotency: the same op again returns the original receipt; a different op under a
      // known op_id is refused without touching the log.
      return existing.op.content_hash === hash
        ? { receipt: existing.receipt }
        : { reason: "op_id_reused" };
    }

    const key = this.nodeKeys.get(ctx.node_id);
    if (!key || !(await verifyOp(op, key))) return { reason: "bad_signature" };

    // From here on the op is authentic: every outcome is logged and receives a receipt.
    const reason = this.validate(op, node);
    if (reason) return { receipt: await this.commit(op, hash, { status: "rejected", reason }) };

    const assigned = this.assignNumber(op);
    const opResult: OpResult = assigned ? { status: "accepted", assigned } : { status: "accepted" };
    return { receipt: await this.commit(op, hash, opResult) };
  }

  /** Validation chain in the order fixed by the plan. Returns a rejection reason or null. */
  private validate(op: Op, node: NodeRecord): string | null {
    // Contracts §90: a station's key acts only for a person with a live PIN session on it.
    const gated = this.hooks.nodeActor?.(node, op.actor_id);
    if (typeof gated === "string") return gated;
    if (gated === undefined && op.actor_id !== node.actor_id) return "actor_mismatch";

    if (!isHlc(op.hlc)) return "hlc_invalid";
    try {
      this.hlc.receive(op.hlc);
    } catch (e) {
      if (e instanceof HlcDriftError) return "hlc_drift";
      throw e;
    }
    if (parseHlc(op.hlc).physical > this.clock.now() + HLC_MAX_DRIFT_MS) return "hlc_drift";

    if (!Number.isInteger(op.schema_v) || op.schema_v < 1) return "schema_v_invalid";
    if (op.schema_v > this.policies.schema_v) return "schema_v_unsupported";

    const policy = this.policies.get(op.entity);
    if (!policy) return "unknown_entity";
    if (!isOpKind(op.kind)) return "kind_invalid";
    if (!isUlid(op.entity_id)) return "entity_id_invalid";
    if (op.payload === null || typeof op.payload !== "object" || Array.isArray(op.payload)) {
      return "payload_invalid";
    }
    if (!hasOnlySafeKeys(op.payload)) return "payload_key_forbidden";
    const editable = policy.kind === "editable";
    if (editable && (op.kind === "append" || op.kind === "retract")) return "kind_mismatch";
    if (!editable && op.kind !== "append" && op.kind !== "retract") return "kind_mismatch";
    if (editable && policy.lwwFields && op.kind !== "delete") {
      const allowed = new Set(policy.lwwFields);
      for (const f of Object.keys(op.payload)) {
        if (!isMetaKey(f) && !allowed.has(f)) return `field_not_allowed: ${f}`;
      }
    }
    if ("_base" in op.payload) {
      const base = op.payload._base;
      if (base === null || typeof base !== "object" || Array.isArray(base))
        return "payload_invalid";
      for (const v of Object.values(base as Record<string, unknown>)) {
        if (v !== null && typeof v !== "string") return "payload_invalid";
      }
    }
    // The entity's own payload schema (Zod in @lkup/schema): types, enums, required fields.
    if (policy.validatePayload) {
      const invalid = policy.validatePayload(op);
      if (invalid) return invalid;
    }

    const actor = gated ?? this.actors.get(node.actor_id);
    if (!actor) return "actor_unknown";
    const current = this.store.get(op.entity, op.entity_id);
    const { lookup, scan } = this.store;
    const denied = this.writeCheck({ actor, op, current, lookup, scan });
    if (denied) return denied;

    // Generic invariants, then the entity's own (status machine etc.).
    switch (op.kind) {
      case "create":
      case "append":
        if (current) return "already_exists";
        break;
      case "update":
      case "delete":
        if (!current) return "not_found";
        if (op.kind === "update" && current.cls === "editable" && policy.strictFields) {
          // A write that would lose LWW on a guarded field is refused rather than accepted and
          // silently ignored; the client sees it in Needs attention with the current value.
          const stamp = { hlc: op.hlc, op_id: op.op_id };
          for (const f of policy.strictFields) {
            const existing = current._clocks[f];
            if (f in op.payload && existing && compareStamp(stamp, existing) <= 0) {
              return `stale_write: ${f}`;
            }
          }
        }
        break;
      case "retract": {
        if (current) return "already_exists";
        const targetId = op.payload.retracts;
        if (typeof targetId !== "string") return "retract_target_missing";
        const target = this.store.get(op.entity, targetId);
        if (target?.cls !== "row") return "retract_target_not_found";
        if (target.retracted_by !== null) return "already_retracted";
        break;
      }
      default:
        return "kind_invalid";
    }
    const priorOfNode = (entity: string, entityId: string): AcceptedOp | undefined =>
      this.lastOfNode.get(nodeRecordKey(op.node_id, entity, entityId));
    for (const inv of policy.invariants ?? []) {
      const r = inv({ op, current, lookup, scan, priorOfNode });
      if (r) return r;
    }
    return null;
  }

  /**
   * Dense numbering per counter on the first accepted `create` of a numbered entity, unless the
   * rule's `unless` says the payload already carries the value (an imported asset code). Values
   * the rule's `taken` reports as used (an imported `A-0042`) are skipped. The rule formats with
   * the op and a scan of current state, so the organization's own format applies (contracts §44).
   */
  private assignNumber(op: Op): Record<string, unknown> | undefined {
    const numbering = this.policies.get(op.entity)?.numbering;
    if (!numbering || op.kind !== "create") return undefined;
    if (numbering.unless?.(op)) return undefined;
    const { scan } = this.store;
    let value = (this.counters.get(numbering.counter) ?? 0) + 1;
    let formatted = numbering.format(value, op, scan);
    while (numbering.taken?.(formatted, op, scan)) {
      value += 1;
      formatted = numbering.format(value, op, scan);
    }
    this.counters.set(numbering.counter, value);
    return {
      [numbering.field]: formatted,
      _counter: { name: numbering.counter, value },
    };
  }

  /** Append to the log and apply to state as one unit, then sign the receipt. */
  private async commit(op: Op, hash: string, result: OpResult): Promise<Receipt> {
    const seq = this.seqHigh + 1;
    const accepted: AcceptedOp = {
      ...stripServerFields(op),
      epoch_id: this.epoch,
      server_seq: seq,
      content_hash: hash,
      result,
    };
    const receipt = await signReceipt(
      {
        op_id: op.op_id,
        epoch_id: this.epoch,
        server_seq: seq,
        content_hash: hash,
        result,
      },
      this.instanceKey.privateKey,
    );
    // --- transaction boundary (one SQLite transaction in the server) ---
    const entry: LogEntry = { op: accepted, receipt };
    let applied = false;
    const apply = (): void => {
      if (applied) throw new Error("commit hook applied the entry twice");
      applied = true;
      this.enter(entry);
    };
    if (this.hooks.commit) {
      this.hooks.commit(entry, apply);
      if (!applied) throw new Error("commit hook returned without applying the entry");
    } else {
      apply();
    }
    // --- end transaction ---
    if (result.status === "accepted" && !this.recovering) this.hooks.onAccepted?.(accepted, this);
    return receipt;
  }

  /** Records a current-epoch entry in memory: sequence, log, idempotency index, state. */
  private enter(entry: LogEntry): void {
    const { op } = entry;
    this.seqHigh = op.server_seq;
    this.log.push(entry);
    this.byOpId.set(op.op_id, entry);
    this.noteOfNode(op);
    if (op.result.status === "accepted") {
      const k = entityKey(op.entity, op.entity_id);
      // The first accepted op of a record (create, append, retract) is where its history starts,
      // even when a log floor already carried the record as "older than everything".
      const origin = op.kind === "create" || op.kind === "append" || op.kind === "retract";
      const known = this.firstSeq.get(k);
      if (known === undefined || (origin && known === 0)) this.firstSeq.set(k, op.server_seq);
      this.store.apply(op);
    }
  }

  /** Remembers `op` as its node's latest on its record (`lastOfNode`). */
  private noteOfNode(op: AcceptedOp): void {
    this.lastOfNode.set(nodeRecordKey(op.node_id, op.entity, op.entity_id), op);
  }

  /**
   * Retention (plan 5.2): loads the state the server kept when it pruned the log, before
   * `loadLog` replays the remaining tail. Sets `seq_high` and the floor to `floor.seq`, so the
   * tail must be dense from `floor.seq + 1`; every record enters with `firstSeq = 0` ("older
   * than everything"), the counters continue from the floor. `pull(since < floor)` is answered
   * with `log_pruned` and the client bootstraps. May be called once per floor row (a restored
   * snapshot carries the floor of an earlier epoch with `seq` 0), always before `loadLog`.
   */
  loadFloor(floor: LogFloor): void {
    if (this.log.length > 0) throw new Error("loadFloor: must be called before loadLog");
    if (!Number.isInteger(floor.seq) || floor.seq < 0) {
      throw new Error(`loadFloor: invalid seq ${floor.seq}`);
    }
    this.seqHigh = floor.seq;
    this.floorSeq = floor.seq;
    for (const state of floor.states) {
      this.store.put(state);
      this.firstSeq.set(entityKey(state.entity, state.entity_id), 0);
    }
    for (const [name, value] of Object.entries(floor.counters)) {
      this.counters.set(name, Math.max(this.counters.get(name) ?? 0, value));
    }
  }

  /**
   * Drops the entries the server has just deleted from its `ops` table (retention): everything of
   * the current epoch up to `floorSeq` and every entry of earlier epochs. State and counters stay;
   * the idempotency of the dropped ops is gone with them (by design, contracts §11). Returns how
   * many entries were dropped.
   */
  pruneLog(floorSeq: number): number {
    if (!Number.isInteger(floorSeq) || floorSeq < this.floorSeq || floorSeq > this.seqHigh) {
      throw new Error(`pruneLog: floor ${floorSeq} outside [${this.floorSeq}, ${this.seqHigh}]`);
    }
    let dropped = 0;
    for (const [opId, entry] of this.byOpId) {
      if (entry.op.epoch_id !== this.epoch || entry.op.server_seq <= floorSeq) {
        this.byOpId.delete(opId);
        dropped += 1;
      }
    }
    for (const [key, op] of this.lastOfNode) {
      if (op.epoch_id !== this.epoch || op.server_seq <= floorSeq) this.lastOfNode.delete(key);
    }
    const keep = this.log.findIndex((e) => e.op.server_seq > floorSeq);
    this.log.splice(0, keep < 0 ? this.log.length : keep);
    this.floorSeq = floorSeq;
    return dropped;
  }

  /**
   * Rebuilds memory from a durable log at server start (plan 5.2 layer 1). `ops` must be in
   * `(epoch chain order, server_seq)` order over every epoch the authority knows: entries of the
   * current epoch re-enter the log and must be dense from `seq_high + 1`; entries of earlier
   * epochs are kept for idempotency and state only, as `restoreFrom` keeps a snapshot's log.
   * Receipts are re-signed with the instance key (Ed25519 is deterministic, so they equal the
   * originals). No hooks run: everything here was committed before.
   */
  async loadLog(ops: readonly AcceptedOp[]): Promise<{ loaded: number }> {
    const current = this.epoch;
    let loaded = 0;
    for (const raw of ops) {
      const op = structuredClone(raw);
      if (this.byOpId.has(op.op_id)) throw new Error(`loadLog: duplicate op_id ${op.op_id}`);
      const order = this.epochs.findIndex((e) => e.id === op.epoch_id);
      if (order < 0) throw new Error(`loadLog: unknown epoch ${op.epoch_id} for op ${op.op_id}`);
      const receipt = await signReceipt(
        {
          op_id: op.op_id,
          epoch_id: op.epoch_id,
          server_seq: op.server_seq,
          content_hash: op.content_hash,
          result: op.result,
        },
        this.instanceKey.privateKey,
      );
      if (op.result.status === "accepted") this.restoreCounter(op.result);
      const entry: LogEntry = { op, receipt };
      if (op.epoch_id === current) {
        if (op.server_seq !== this.seqHigh + 1) {
          throw new Error(
            `loadLog: gap in epoch ${current}: expected seq ${this.seqHigh + 1}, got ${op.server_seq}`,
          );
        }
        this.enter(entry);
      } else {
        this.byOpId.set(op.op_id, entry);
        this.noteOfNode(op);
        if (op.result.status === "accepted") {
          const k = entityKey(op.entity, op.entity_id);
          if (!this.firstSeq.has(k)) this.firstSeq.set(k, 0);
          this.store.apply(op);
        }
      }
      loaded += 1;
    }
    return { loaded };
  }

  // ----- pull / bootstrap -----

  private requireActiveNode(ctx: NodeCtx): { node: NodeRecord; actor: ActorCtx } {
    const node = this.nodes.get(ctx.node_id);
    if (!node) throw new AuthorityError("node_unknown");
    if (node.revoked) throw new AuthorityError("node_revoked");
    const gated = this.hooks.nodeActor?.(node, node.actor_id);
    if (typeof gated === "string") throw new AuthorityError(gated);
    const actor = gated ?? this.actors.get(node.actor_id);
    if (!actor) throw new AuthorityError("actor_unknown");
    return { node, actor };
  }

  /** Keys of every record the actor may read right now. */
  visibleKeys(actor: ActorCtx): Set<string> {
    const keys = new Set<string>();
    const { lookup, scan } = this.store;
    for (const state of this.store.states()) {
      if (this.readPredicate({ actor, state, lookup, scan })) {
        keys.add(entityKey(state.entity, state.entity_id));
      }
    }
    return keys;
  }

  /** The authority's state restricted to what the actor may read (the target for every replica). */
  projectionFor(actor: ActorCtx): EntityState[] {
    const keys = this.visibleKeys(actor);
    return this.store.snapshot().filter((s) => keys.has(entityKey(s.entity, s.entity_id)));
  }

  private visibleAtCursor(nodeId: string, cursor: number): Set<string> | undefined {
    if (cursor === 0) return new Set();
    return this.visibleAt.get(nodeId)?.get(cursor);
  }

  private rememberVisible(nodeId: string, keys: Set<string>): number {
    const cursor = ++this.cursorSeq;
    let byCursor = this.visibleAt.get(nodeId);
    if (!byCursor) {
      byCursor = new Map();
      this.visibleAt.set(nodeId, byCursor);
    }
    byCursor.set(cursor, keys);
    while (byCursor.size > MAX_CURSORS_PER_NODE) {
      const oldest = byCursor.keys().next().value;
      if (oldest === undefined) break;
      byCursor.delete(oldest);
    }
    return cursor;
  }

  /**
   * @param sinceSeq the last server_seq the client applied (`confirmed_seq`)
   * @param cursor the cursor from the last pull/bootstrap response the client applied; 0 = none
   */
  async pull(sinceSeq: number, ctx: NodeCtx, cursor = 0): Promise<PullResult> {
    const { node, actor } = this.requireActiveNode(ctx);
    if (sinceSeq < this.floorSeq) {
      throw new AuthorityError(
        "log_pruned",
        "the log before the retention floor is gone: bootstrap",
      );
    }
    const visible = this.visibleKeys(actor);
    const previous = this.visibleAtCursor(node.node_id, cursor);
    if (!previous) throw new AuthorityError("cursor_unknown", "bootstrap again");

    const forget: EntityRef[] = [];
    for (const k of previous) {
      if (!visible.has(k)) {
        const [entity, entity_id] = splitKey(k);
        forget.push({ entity, entity_id });
      }
    }
    // Newly visible records whose history started before `since` are sent whole; those whose
    // history lies entirely inside the pulled range arrive as ops like everything else.
    const resendKeys = new Set<string>();
    for (const k of visible) {
      if (!previous.has(k) && (this.firstSeq.get(k) ?? Number.POSITIVE_INFINITY) <= sinceSeq) {
        resendKeys.add(k);
      }
    }
    const resend: EntityState[] = [];
    for (const k of resendKeys) {
      const [entity, entity_id] = splitKey(k);
      const s = this.store.get(entity, entity_id);
      if (s) resend.push(structuredClone(s));
    }

    const ops: AcceptedOp[] = [];
    const receipts: Receipt[] = [];
    for (const entry of this.log) {
      if (entry.op.server_seq <= sinceSeq) continue;
      const k = entityKey(entry.op.entity, entry.op.entity_id);
      const own = entry.op.node_id === node.node_id;
      const sendOp = entry.op.result.status === "accepted" && visible.has(k) && !resendKeys.has(k);
      if (sendOp) ops.push(structuredClone(entry.op));
      // A node always gets its own receipts: that is how an op leaves the outbox (plan 5.2).
      if (sendOp || own) receipts.push(entry.receipt);
    }

    return {
      epoch: this.epoch,
      epochs: this.epochs.map((e) => ({ ...e })),
      seq_high: this.seqHigh,
      base_cursor: cursor,
      cursor: this.rememberVisible(node.node_id, visible),
      ops,
      receipts,
      forget,
      resend,
    };
  }

  async bootstrap(ctx: NodeCtx): Promise<BootstrapResult> {
    const { node, actor } = this.requireActiveNode(ctx);
    const visible = this.visibleKeys(actor);
    const states = this.store
      .snapshot()
      .filter((s) => visible.has(entityKey(s.entity, s.entity_id)));
    const receipts = this.log.filter((e) => e.op.node_id === node.node_id).map((e) => e.receipt);
    return {
      epoch: this.epoch,
      epochs: this.epochs.map((e) => ({ ...e })),
      seq_high: this.seqHigh,
      cursor: this.rememberVisible(node.node_id, visible),
      states,
      receipts,
    };
  }
  // ----- snapshot / restore / recover (plan 5.2, recovery layer 2) -----

  /** What a backup snapshot holds. Server-only tables included; nothing here is sent to clients. */
  snapshot(): AuthoritySnapshot {
    const current = this.epochs[this.epochs.length - 1];
    if (!current) throw new Error("authority has no epoch");
    return structuredClone({
      epoch: current,
      seq_high: this.seqHigh,
      states: this.store.states(),
      log: this.log,
      counters: [...this.counters.entries()],
      nodes: [...this.nodes.values()],
      actors: [...this.actors.values()],
      epochs: this.epochs,
    });
  }

  /**
   * A new authority from a snapshot taken at `snapshot.seq_high` of the old epoch. Everything the
   * old server accepted after that is gone unless clients bring it back through `recover`.
   * The instance key must be the one from the `keys` backup, otherwise old receipts cannot be
   * verified and every op degrades to "unsent".
   */
  static async restoreFrom(
    snapshot: AuthoritySnapshot,
    opts: Omit<AuthorityOptions, "epochId">,
  ): Promise<Authority> {
    const a = new Authority(opts);
    a.epochs.length = 0;
    for (const e of snapshot.epochs) a.epochs.push({ ...e });
    a.epochs.push({
      id: ulid(a.clock.now(), a.random),
      restored_from_epoch: snapshot.epoch.id,
      restored_seq: snapshot.seq_high,
    });
    for (const s of snapshot.states) a.store.put(s);
    for (const [name, value] of snapshot.counters) a.counters.set(name, value);
    for (const n of snapshot.nodes) await a.registerNode(n);
    for (const actor of snapshot.actors) a.setActor(actor);
    // The old log is kept for idempotency (op_id lookup) and for `firstSeq`; the new epoch's
    // sequence starts at 1 — clients compare epochs before sequence numbers.
    for (const entry of snapshot.log) {
      a.byOpId.set(entry.op.op_id, entry);
      a.noteOfNode(entry.op);
      if (entry.op.result.status === "accepted") {
        const k = entityKey(entry.op.entity, entry.op.entity_id);
        // Restored history predates any `since` in the new epoch: mark as "older than everything".
        if (!a.firstSeq.has(k)) a.firstSeq.set(k, 0);
      }
    }
    return a;
  }

  /** The epoch chain from the current epoch back to (and excluding) `epochId`, or null if unknown. */
  private chainSince(epochId: string): Epoch[] | null {
    const idx = this.epochs.findIndex((e) => e.id === epochId);
    if (idx < 0) return null;
    return this.epochs.slice(idx + 1);
  }

  /** `restored_seq` of the epoch that replaced `epochId`: ops with a greater seq were lost. */
  private lostAfter(epochId: string): number | null {
    const chain = this.chainSince(epochId);
    if (!chain || chain.length === 0) return null; // current epoch or unknown: nothing to restore
    const next = chain[0];
    return next?.restored_from_epoch === epochId ? (next.restored_seq ?? 0) : null;
  }

  recover(payload: RecoverPayload): Promise<RecoverReport> {
    return this.exclusive(() => this.recoverNow(payload));
  }

  private async recoverNow(payload: RecoverPayload): Promise<RecoverReport> {
    const node = this.nodes.get(payload.node_id);
    if (!node) throw new AuthorityError("node_unknown");
    if (node.revoked) throw new AuthorityError("node_revoked");

    const report: RecoverReport = {
      restored: 0,
      revalidated: { accepted: 0, rejected: 0 },
      already_present: 0,
      rejected: [],
      known_gaps: { count: 0, ranges: [] },
      missing_blobs: [],
      receipts: [],
      epoch: this.epoch,
      seq_high: this.seqHigh,
    };

    // 1. Sort what the client holds: verified accepted ops from a lost range are replayed;
    //    verified rejections are evidence (their seq is not a gap) but the op is re-validated;
    //    anything unverifiable is treated as unsent.
    const verified: Array<HeldOp & { order: number }> = [];
    const revalidate: Op[] = [];
    for (const held of payload.held) {
      const verdict = await this.classifyHeld(held);
      if (verdict.kind === "already_present") {
        report.already_present += 1;
        continue;
      }
      if (verdict.kind === "unsent") {
        revalidate.push(held.op);
        continue;
      }
      this.recoveryInbox.push(held);
      const seen = this.recoveredSeqs.get(held.receipt.epoch_id) ?? new Set<number>();
      seen.add(held.receipt.server_seq);
      this.recoveredSeqs.set(held.receipt.epoch_id, seen);
      if (verdict.kind === "restore") verified.push({ ...held, order: verdict.order });
      else revalidate.push(held.op);
    }

    // 2. Replay accepted ops in the original server order with their recorded results.
    verified.sort((a, b) => a.order - b.order || a.receipt.server_seq - b.receipt.server_seq);
    this.recovering = true;
    try {
      for (const { op, receipt } of verified) {
        if (this.byOpId.has(op.op_id)) {
          const r = this.receiptOf(op.op_id);
          if (r) report.receipts.push(r);
          continue;
        }
        this.restoreCounter(receipt.result);
        const newReceipt = await this.commit(op, receipt.content_hash, receipt.result);
        report.receipts.push(newReceipt);
        report.restored += 1;
        this.collectMissingBlobs(op, report.missing_blobs);
      }

      // 3. Unsent, unverifiable and previously rejected ops: normal validation in HLC order
      //    (a comment must follow its work order), no side effects. Ops already in the log
      //    (sent twice, or inside the snapshot) are skipped rather than counted as accepted.
      const pending = [...revalidate, ...payload.outbox]
        .filter((op) => !this.byOpId.has(op.op_id) || report.already_present++ < 0)
        .sort((a, b) => (a.hlc < b.hlc ? -1 : a.hlc > b.hlc ? 1 : a.op_id < b.op_id ? -1 : 1));
      for (const op of pending) {
        const res = await this.pushNow([op], { node_id: op.node_id });
        report.revalidated.accepted += res.accepted.length;
        report.revalidated.rejected += res.rejected.length;
        report.rejected.push(...res.rejected);
        report.receipts.push(...res.receipts);
        if (res.accepted.includes(op.op_id)) this.collectMissingBlobs(op, report.missing_blobs);
      }
    } finally {
      this.recovering = false;
    }

    report.known_gaps = this.knownGaps();
    report.epoch = this.epoch;
    report.seq_high = this.seqHigh;
    return report;
  }

  private async classifyHeld(
    held: HeldOp,
  ): Promise<
    | { kind: "already_present" }
    | { kind: "unsent" }
    | { kind: "restore"; order: number }
    | { kind: "rejected_evidence"; order: number }
  > {
    const { op, receipt } = held;
    const unsent = { kind: "unsent" } as const;
    if (receipt.op_id !== op.op_id) return unsent;
    if (!(await verifyReceipt(receipt, this.instanceKey.publicKey))) return unsent;
    if ((await contentHash(op)) !== receipt.content_hash) return unsent;
    const order = this.epochs.findIndex((e) => e.id === receipt.epoch_id);
    if (order < 0) return unsent; // receipt from an epoch we never had (foreign instance)
    const lost = this.lostAfter(receipt.epoch_id);
    if (lost === null) {
      return this.byOpId.has(op.op_id) ? { kind: "already_present" } : unsent;
    }
    if (receipt.server_seq <= lost) return { kind: "already_present" };
    if (this.byOpId.has(op.op_id)) return { kind: "already_present" };
    return receipt.result.status === "accepted"
      ? { kind: "restore", order }
      : { kind: "rejected_evidence", order };
  }

  /** Counters must not hand out a restored number again. */
  private restoreCounter(result: OpResult): void {
    const c = result.assigned?._counter;
    if (c && typeof c === "object" && "name" in c && "value" in c) {
      const { name, value } = c as { name: unknown; value: unknown };
      if (typeof name === "string" && typeof value === "number") {
        this.counters.set(name, Math.max(this.counters.get(name) ?? 0, value));
      }
    }
  }

  /** `attachment_link.blob_sha` is the only payload column that names a blob (plan 5.2). */
  private collectMissingBlobs(op: Op, into: string[]): void {
    const sha = op.payload.blob_sha;
    if (typeof sha !== "string") return;
    const has = this.hooks.hasBlob ?? (() => false);
    if (!has(sha) && !into.includes(sha)) into.push(sha);
  }

  /**
   * What has come back of a lost epoch so far — through the devices' `recover` calls and the
   * journal replay: how many of its sequence numbers past the restore point and the highest one.
   * The admin's readout after a restore (plan 4.3 item 7), beside `knownGaps()`.
   */
  recoveredFrom(epochId: string): { count: number; highest: number | null } {
    const seen = this.recoveredSeqs.get(epochId);
    let highest: number | null = null;
    for (const seq of seen ?? []) if (highest === null || seq > highest) highest = seq;
    return { count: seen?.size ?? 0, highest };
  }

  /** Holes between `restored_seq + 1` and the highest recovered seq, per lost epoch. */
  knownGaps(): RecoverReport["known_gaps"] {
    const ranges: Array<{ epoch_id: string; from_seq: number; to_seq: number }> = [];
    let count = 0;
    for (const [epochId, seen] of this.recoveredSeqs) {
      const lost = this.lostAfter(epochId);
      if (lost === null) continue;
      const max = Math.max(...seen);
      let start: number | null = null;
      for (let s = lost + 1; s <= max + 1; s++) {
        const missing = s <= max && !seen.has(s);
        if (missing && start === null) start = s;
        if (!missing && start !== null) {
          ranges.push({ epoch_id: epochId, from_seq: start, to_seq: s - 1 });
          count += s - start;
          start = null;
        }
      }
    }
    return { count, ranges };
  }
}

function splitKey(key: string): [string, string] {
  const i = key.indexOf("/");
  return [key.slice(0, i), key.slice(i + 1)];
}

/** Key of `Authority.lastOfNode`: a node and one record. */
function nodeRecordKey(nodeId: string, entity: string, entityId: string): string {
  return `${nodeId}\u0000${entity}/${entityId}`;
}
