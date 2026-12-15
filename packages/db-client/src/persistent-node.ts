// `ClientNode` (pure state, @lkup/sync) plus write-through to a `ClientDb` after every mutation and
// a `load()` that rebuilds the node at start (phase 1 contracts §3; plan 5.10, 5.11).
//
// Every method that changes the node writes the affected rows in one `ClientDb.write` (one SQLite
// transaction), so a crash between two writes cannot leave the tables half-updated. The node key
// pair is generated once per install and kept in `meta`; the queue is encrypted at rest when the
// database was opened with an `OutboxCipher` (§12). `meta` is mirrored in memory so the app can
// read keys such as `last_contact_at` (§9) synchronously; every write goes through `write()`,
// which keeps the mirror in step. The blob queue (contracts §23) is mirrored the same way without
// its bytes: a photo attached here waits in `pending_blob`, sealed with the person's queue key,
// until the sync loop has uploaded it.

import {
  type AppendRow,
  type AttentionItem,
  type BootstrapResult,
  ClientNode,
  type ClockSource,
  compareStamp,
  type Epoch,
  entityKey,
  exportPrivateKeyB64,
  generateKeyPair,
  type HeldOp,
  HlcDriftError,
  hlcPhysical,
  importKeyPair,
  type KeyPair,
  type LocalWrite,
  type Op,
  type Outbox,
  type Payload,
  type PolicyRegistry,
  type PullResult,
  type RandomSource,
  type Receipt,
  type RecoverPayload,
  type RecoverReport,
  systemClock,
  ulid,
} from "@lkup/sync";
import type { ClientDb, ClientDbWrite, OutboxRow, PendingBlobInfo } from "./types.ts";

export const META = {
  node_id: "node_id",
  public_key: "node_public_key",
  private_key: "node_private_key",
  epoch: "epoch",
  epochs: "epochs",
  confirmed_seq: "confirmed_seq",
  cursor: "cursor",
  active_actor: "active_actor",
  hlc_last: "hlc_last",
  /** `sealed:<actor_id>` = "1" while that person's outbox is sealed. */
  sealed: "sealed:",
  /** Server time (unix ms) of the last successful authenticated response (§9). */
  last_contact_at: "last_contact_at",
  /** The server's offline limit in seconds from pair/session; `0` or absent = no limit (§9). */
  offline_limit_s: "offline_limit_s",
} as const;

/** Retention of confirmed ops and held receipts on the device (§11): 180 days. */
export const RETENTION_MS = 180 * 24 * 60 * 60 * 1000;

/** The bytes `localWrite` queues with an op (§23): an attached photo or document. */
export interface QueuedBlob {
  /** SHA-256 of `bytes`, lowercase hex; the op's `blob_sha`. */
  sha: string;
  mime: string;
  bytes: Uint8Array;
}

export interface LocalWriteOptions {
  /** Queued in the same transaction as the op; waits for the loop to upload it (§23). */
  blob?: QueuedBlob;
}

export interface LocalWriteManyOptions {
  /**
   * Bytes the batch's ops name (an `attachment_link` append and the checklist answer naming the
   * same hash, contracts §53): queued in the same transaction as the ops.
   */
  blobs?: readonly QueuedBlob[];
}

const blobKey = (actorId: string, sha: string) => `${actorId}\u0000${sha}`;

export interface PersistentClientNodeOptions {
  db: ClientDb;
  policies: PolicyRegistry;
  clock?: ClockSource;
  random?: RandomSource;
}

export class PersistentClientNode {
  readonly node: ClientNode;
  readonly db: ClientDb;
  private readonly clock: ClockSource;
  /** Mirror of the `meta` table (without `schema_version`), kept in step by `write()`. */
  private readonly metaCache: Map<string, string>;
  /** Mirror of `pending_blob` without the bytes, every person's rows (§23). */
  private readonly blobs = new Map<string, PendingBlobInfo>();

  private constructor(
    node: ClientNode,
    db: ClientDb,
    clock: ClockSource,
    meta: Map<string, string>,
  ) {
    this.node = node;
    this.db = db;
    this.clock = clock;
    this.metaCache = meta;
  }

  /**
   * Opens the node on `db`: reads (or generates and stores) the node identity, then loads the
   * replica, held ops, every person's outbox, Needs attention and the sync position, and prunes
   * what is older than the retention (§11).
   */
  static async open(opts: PersistentClientNodeOptions): Promise<PersistentClientNode> {
    const clock = opts.clock ?? systemClock;
    const random = opts.random ?? Math.random;
    const meta = await opts.db.allMeta();
    let nodeId = meta.get(META.node_id);
    let keys: KeyPair;
    const pub = meta.get(META.public_key);
    const priv = meta.get(META.private_key);
    if (nodeId && pub && priv) {
      keys = await importKeyPair(pub, priv);
    } else {
      nodeId = ulid(clock.now(), random);
      keys = await generateKeyPair();
      const privB64 = await exportPrivateKeyB64(keys.privateKey);
      await opts.db.write([
        { t: "meta", key: META.node_id, value: nodeId },
        { t: "meta", key: META.public_key, value: keys.publicKeyB64 },
        { t: "meta", key: META.private_key, value: privB64 },
      ]);
      meta.set(META.node_id, nodeId);
      meta.set(META.public_key, keys.publicKeyB64);
      meta.set(META.private_key, privB64);
    }
    const node = new ClientNode({ node_id: nodeId, keys, policies: opts.policies, clock, random });
    const persistent = new PersistentClientNode(node, opts.db, clock, meta);
    await persistent.load(meta);
    await persistent.repairStaleRetracts();
    await persistent.prune(clock.now());
    return persistent;
  }

  /**
   * Contracts §3.1, "Repair at open": a database written before the retract-on-pull fix holds a
   * pulled retract's row but not the mark (`retracted_by`) on the row it cancels. Marks every
   * such live target as `markRetracted` (merge.ts) does, the earliest retract first, and
   * persists the targets in one write. Nothing to repair, a target never pulled and a target
   * already marked all leave the database alone, so a second open repairs nothing.
   */
  private async repairStaleRetracts(): Promise<void> {
    const replica = this.node.replica;
    const retracts = [...replica.rows.values()].filter(
      (r) => typeof r.fields.retracts === "string",
    );
    retracts.sort(compareStamp);
    const writes: ClientDbWrite[] = [];
    for (const retract of retracts) {
      const targetId = retract.fields.retracts as string;
      const target = replica.rows.get(entityKey(retract.entity, targetId));
      if (!target || target.retracted_by !== null) continue;
      const state: AppendRow = { ...target, retracted_by: retract.entity_id };
      replica.put(state);
      writes.push({ t: "state", state });
    }
    if (writes.length > 0) await this.write(writes);
  }

  /** Applies the writes and mirrors the `meta` and blob ones. Every mutation goes through here. */
  private async write(writes: readonly ClientDbWrite[]): Promise<void> {
    await this.db.write(writes);
    for (const w of writes) {
      switch (w.t) {
        case "meta":
          if (w.value === null) this.metaCache.delete(w.key);
          else this.metaCache.set(w.key, w.value);
          break;
        case "blob": {
          const k = blobKey(w.row.actor_id, w.row.sha);
          if (!this.blobs.has(k)) {
            const { bytes: _bytes, ...info } = w.row;
            this.blobs.set(k, info);
          }
          break;
        }
        case "blob_attempt": {
          const info = this.blobs.get(blobKey(w.actor_id, w.sha));
          if (info) {
            info.attempts = w.attempts;
            info.last_error = w.last_error;
          }
          break;
        }
        case "blob_del":
          this.blobs.delete(blobKey(w.actor_id, w.sha));
          break;
        case "blob_del_actor":
          for (const [k, info] of this.blobs) {
            if (info.actor_id === w.actor_id) this.blobs.delete(k);
          }
          break;
        case "wipe":
          this.metaCache.clear();
          this.blobs.clear();
          break;
      }
    }
  }

  private async load(meta: Map<string, string>): Promise<void> {
    const node = this.node;
    node.epoch = meta.get(META.epoch) ?? null;
    node.epochs = parseJson<Epoch[]>(meta.get(META.epochs)) ?? [];
    node.confirmed_seq = Number(meta.get(META.confirmed_seq) ?? 0);
    node.cursor = Number(meta.get(META.cursor) ?? 0);
    node.activeActor = meta.get(META.active_actor) ?? null;
    const hlcLast = meta.get(META.hlc_last);
    if (hlcLast) {
      try {
        node.hlc.receive(hlcLast);
      } catch (e) {
        // A stored clock more than an hour ahead of this machine: start from physical time.
        if (!(e instanceof HlcDriftError)) throw e;
      }
    }
    for (const state of await this.db.states()) node.replica.put(state);
    for (const held of await this.db.held()) node.replicaHeld.set(held.op.op_id, held);
    for (const row of await this.db.outbox()) {
      const box = this.outboxFor(row.actor_id);
      if (row.status === "pending") box.pending.set(row.op_id, row.op);
      else if (row.receipt) box.confirmed.set(row.op_id, { op: row.op, receipt: row.receipt });
    }
    for (const [key, value] of meta) {
      if (key.startsWith(META.sealed) && value === "1") {
        this.outboxFor(key.slice(META.sealed.length)).sealed = true;
      }
    }
    if (node.activeActor !== null) this.outboxFor(node.activeActor).sealed = false;
    for (const row of await this.db.attention()) node.needsAttention.push(row.item);
    for (const info of await this.db.pendingBlobs()) {
      this.blobs.set(blobKey(info.actor_id, info.sha), info);
    }
  }

  private outboxFor(actorId: string): Outbox {
    let box = this.node.outboxes.get(actorId);
    if (!box) {
      box = { actor_id: actorId, sealed: false, pending: new Map(), confirmed: new Map() };
      this.node.outboxes.set(actorId, box);
    }
    return box;
  }

  // ----- reads (delegated to the node) -----

  get node_id(): string {
    return this.node.node_id;
  }
  get keys(): KeyPair {
    return this.node.keys;
  }
  get epoch(): string | null {
    return this.node.epoch;
  }
  get epochs(): Epoch[] {
    return this.node.epochs;
  }
  get confirmed_seq(): number {
    return this.node.confirmed_seq;
  }
  get cursor(): number {
    return this.node.cursor;
  }
  get activeActor(): string | null {
    return this.node.activeActor;
  }
  view(): ReturnType<ClientNode["view"]> {
    return this.node.view();
  }
  get(entity: string, entityId: string): ReturnType<ClientNode["get"]> {
    return this.node.get(entity, entityId);
  }
  /** What the next push carries: the outbox minus a batch still being written. */
  pushableOps(): Op[] {
    return this.node.pushableOps();
  }

  pendingOps(): Op[] {
    return this.node.pendingOps();
  }
  attention(): AttentionItem[] {
    return this.node.attention();
  }
  /** Open items riding with `opId` (contracts §60.2). */
  attentionRiders(opId: string): AttentionItem[] {
    return this.node.attentionRiders(opId);
  }
  /** Sealed outboxes of people who signed out with "Keep for later", with their pending counts. */
  sealedOutboxes(): Array<{ actor_id: string; pending: number }> {
    return [...this.node.outboxes.values()]
      .filter((b) => b.sealed && b.pending.size > 0)
      .map((b) => ({ actor_id: b.actor_id, pending: b.pending.size }));
  }

  /**
   * Ops waiting on this device: the active person's pending ops plus every sealed queue (the
   * `X-Lkup-Unsynced` report of §10 and the background-sync budget of §13).
   */
  unsyncedCount(): number {
    let n = 0;
    for (const box of this.node.outboxes.values()) {
      if (box.actor_id === this.node.activeActor || box.sealed) n += box.pending.size;
    }
    return n;
  }

  // ----- the blob queue (§23) -----

  /**
   * The signed-in person's queued blobs, oldest first. Other people's rows stay sealed on the
   * device until they sign in again ("Keep for later"); nobody else sees or uploads them.
   */
  pendingBlobs(): PendingBlobInfo[] {
    const actorId = this.node.activeActor;
    if (actorId === null) return [];
    return [...this.blobs.values()].filter((b) => b.actor_id === actorId).map((b) => ({ ...b }));
  }

  /** The signed-in person's queued blob with this hash, or null. */
  pendingBlob(sha: string): PendingBlobInfo | null {
    const actorId = this.node.activeActor;
    if (actorId === null) return null;
    const info = this.blobs.get(blobKey(actorId, sha));
    return info ? { ...info } : null;
  }

  /** How many blobs the signed-in person has waiting ("Photos waiting: N" on `/sync`). */
  pendingBlobCount(): number {
    const actorId = this.node.activeActor;
    if (actorId === null) return 0;
    let n = 0;
    for (const b of this.blobs.values()) if (b.actor_id === actorId) n += 1;
    return n;
  }

  /** The bytes of a queued blob (unsealed), or null when the row is gone; throws when unreadable. */
  pendingBlobBytes(actorId: string, sha: string): Promise<Uint8Array | null> {
    return this.db.pendingBlobBytes(actorId, sha);
  }

  /** The server has the blob (`complete` answered, or `HEAD` found it): the row goes. */
  async blobUploaded(actorId: string, sha: string): Promise<void> {
    await this.write([{ t: "blob_del", actor_id: actorId, sha }]);
  }

  /** A failed upload attempt: counted with its error, the bytes stay. */
  async blobFailed(actorId: string, sha: string, error: string): Promise<void> {
    const info = this.blobs.get(blobKey(actorId, sha));
    if (!info) return;
    await this.write([
      { t: "blob_attempt", actor_id: actorId, sha, attempts: info.attempts + 1, last_error: error },
    ]);
  }

  // ----- meta -----

  /** A `meta` value (`last_contact_at`, `offline_limit_s`, …) from the in-memory mirror. */
  meta(key: string): string | null {
    return this.metaCache.get(key) ?? null;
  }

  /** Writes (or with `null` deletes) one `meta` value. */
  async setMeta(key: string, value: string | null): Promise<void> {
    await this.write([{ t: "meta", key, value }]);
  }

  // ----- people -----

  async signIn(actorId: string): Promise<void> {
    const previous = this.node.activeActor;
    this.node.signIn(actorId);
    const writes: ClientDbWrite[] = [];
    if (previous !== null && previous !== actorId) writes.push(...this.replicaResetWrites());
    writes.push(
      { t: "meta", key: META.active_actor, value: actorId },
      { t: "meta", key: META.sealed + actorId, value: null },
    );
    await this.write(writes);
  }

  /**
   * "keep" seals the queue for the person's return, queued blobs included; "discard" drops the
   * pending ops and the queued blobs (the UI confirmed).
   */
  async signOut(mode: "keep" | "discard"): Promise<void> {
    const actorId = this.node.activeActor;
    if (actorId === null) return;
    this.node.signOut(mode);
    const writes: ClientDbWrite[] = [];
    if (mode === "discard") {
      writes.push(
        { t: "outbox_del_pending", actor_id: actorId },
        { t: "blob_del_actor", actor_id: actorId },
      );
    }
    writes.push(
      { t: "meta", key: META.sealed + actorId, value: "1" },
      { t: "meta", key: META.active_actor, value: null },
      ...this.replicaResetWrites(),
    );
    await this.write(writes);
  }

  async clearReplica(): Promise<void> {
    this.node.clearReplica();
    await this.write(this.replicaResetWrites());
  }

  /**
   * Forget device (§10): one transaction deletes the replica, held ops, every outbox (sealed ones
   * too), every queued blob (§23), Needs attention, the sync position, the active person and the
   * node key pair — only `schema_version` stays. The in-memory node is emptied as well, but its identity cannot change:
   * the caller opens the database again and gets a node with a new id and key pair.
   */
  async wipe(): Promise<void> {
    await this.write([{ t: "wipe" }]);
    const n = this.node;
    n.clearReplica();
    n.outboxes.clear();
    n.needsAttention.length = 0;
    n.activeActor = null;
  }

  /**
   * Retention (§11): drops held receipts and confirmed outbox rows whose op is older than
   * `RETENTION_MS` by the physical time of its HLC. Pending ops and Needs attention are never
   * pruned. Returns the number of rows removed.
   */
  async prune(now: number = this.clock.now()): Promise<number> {
    const cutoff = now - RETENTION_MS;
    const writes: ClientDbWrite[] = [];
    for (const [id, held] of this.node.replicaHeld) {
      if (hlcPhysical(held.op.hlc) < cutoff) {
        this.node.replicaHeld.delete(id);
        writes.push({ t: "held_del", op_id: id });
      }
    }
    for (const box of this.node.outboxes.values()) {
      for (const [id, held] of box.confirmed) {
        if (hlcPhysical(held.op.hlc) < cutoff) {
          box.confirmed.delete(id);
          writes.push({ t: "outbox_del", op_id: id });
        }
      }
    }
    if (writes.length > 0) await this.write(writes);
    return writes.length;
  }

  private replicaResetWrites(): ClientDbWrite[] {
    return [{ t: "replica_clear" }, ...this.positionWrites()];
  }

  private positionWrites(): ClientDbWrite[] {
    const n = this.node;
    return [
      { t: "meta", key: META.epoch, value: n.epoch },
      { t: "meta", key: META.epochs, value: JSON.stringify(n.epochs) },
      { t: "meta", key: META.confirmed_seq, value: String(n.confirmed_seq) },
      { t: "meta", key: META.cursor, value: String(n.cursor) },
      { t: "meta", key: META.hlc_last, value: n.hlc.peek() },
    ];
  }

  // ----- writes -----

  /**
   * Signs and queues an op; `ClientNode.localWrite` completes the payload (contracts §1). With
   * `opts.blob` the bytes are queued in the same transaction (§23: an `attachment_link` append and
   * the photo it names are stored together or not at all).
   */
  async localWrite(input: LocalWrite, opts: LocalWriteOptions = {}): Promise<Op> {
    const actorId = this.node.activeActor;
    if (actorId === null) throw new Error("no person signed in on this node");
    const op = await this.node.localWrite(input);
    const writes: ClientDbWrite[] = [
      {
        t: "outbox",
        row: { actor_id: actorId, op_id: op.op_id, op, status: "pending", receipt: null },
      },
      { t: "meta", key: META.hlc_last, value: this.node.hlc.peek() },
    ];
    const blob = opts.blob;
    if (blob && !this.blobs.has(blobKey(actorId, blob.sha))) {
      writes.push({
        t: "blob",
        row: {
          actor_id: actorId,
          sha: blob.sha,
          mime: blob.mime,
          size: blob.bytes.byteLength,
          bytes: blob.bytes,
          created_at: this.clock.now(),
          attempts: 0,
          last_error: null,
        },
      });
    }
    await this.write(writes);
    return op;
  }

  /**
   * Signs and queues several ops as one unit (a component replacement, contracts §37; a photo or
   * signature answer, §53): each is completed and applied in order exactly as `localWrite` would,
   * then all of them go to the outbox in **one** transaction — with `opts.blobs` queued beside
   * them — so a crash or a closed tab keeps all or none, and nothing in between reaches the queue
   * alone.
   */
  async localWriteMany(
    inputs: readonly LocalWrite[],
    opts: LocalWriteManyOptions = {},
  ): Promise<Op[]> {
    const actorId = this.node.activeActor;
    if (actorId === null) throw new Error("no person signed in on this node");
    const ops: Op[] = [];
    try {
      // Held back from pushes until the whole batch is in the database: a round between two
      // signatures would otherwise send the first op alone (one unit of writing, p12).
      for (const input of inputs) ops.push(await this.node.localWrite(input, { holdBack: true }));
      if (ops.length === 0) return ops;
      await this.write(this.batchWrites(actorId, ops, opts));
      return ops;
    } finally {
      this.node.release(ops.map((op) => op.op_id));
    }
  }

  private batchWrites(
    actorId: string,
    ops: readonly Op[],
    opts: LocalWriteManyOptions,
  ): ClientDbWrite[] {
    const writes: ClientDbWrite[] = ops.map((op) => ({
      t: "outbox",
      row: { actor_id: actorId, op_id: op.op_id, op, status: "pending", receipt: null },
    }));
    writes.push({ t: "meta", key: META.hlc_last, value: this.node.hlc.peek() });
    const queued = new Set<string>();
    for (const blob of opts.blobs ?? []) {
      const key = blobKey(actorId, blob.sha);
      if (this.blobs.has(key) || queued.has(key)) continue;
      queued.add(key);
      writes.push({
        t: "blob",
        row: {
          actor_id: actorId,
          sha: blob.sha,
          mime: blob.mime,
          size: blob.bytes.byteLength,
          bytes: blob.bytes,
          created_at: this.clock.now(),
          attempts: 0,
          last_error: null,
        },
      });
    }
    return writes;
  }

  // ----- server responses -----

  applyPushResponse(res: Parameters<ClientNode["applyPushResponse"]>[0]): {
    epochChanged: boolean;
  } {
    return this.node.applyPushResponse(res);
  }

  async applyPull(res: PullResult): Promise<{ epochChanged: boolean; applied: boolean }> {
    const pendingBefore = this.pendingIds();
    const r = this.node.applyPull(res);
    if (!r.applied) return r;
    const writes: ClientDbWrite[] = [];
    const touched = new Map<string, { entity: string; entity_id: string }>();
    const touch = (entity: string, entity_id: string) =>
      touched.set(`${entity}/${entity_id}`, { entity, entity_id });
    for (const op of res.ops) {
      touch(op.entity, op.entity_id);
      // A retract also changes the row it cancels (`retracted_by`, merge.ts `markRetracted`):
      // the only op that writes a record other than its own (contracts §3.1).
      if (op.kind === "retract" && typeof op.payload.retracts === "string") {
        touch(op.entity, op.payload.retracts);
      }
    }
    for (const s of res.resend) touch(s.entity, s.entity_id);
    for (const ref of res.forget) {
      touch(ref.entity, ref.entity_id);
      writes.push({ t: "held_del_entity", entity: ref.entity, entity_id: ref.entity_id });
    }
    for (const ref of touched.values()) {
      const state = this.node.replica.get(ref.entity, ref.entity_id);
      if (state) writes.push({ t: "state", state });
      else writes.push({ t: "state_del", entity: ref.entity, entity_id: ref.entity_id });
    }
    for (const op of res.ops) {
      const held = this.node.replicaHeld.get(op.op_id);
      if (held) writes.push({ t: "held", held });
    }
    writes.push(...this.receiptWrites(res.receipts, pendingBefore), ...this.positionWrites());
    await this.write(writes);
    return r;
  }

  async applyBootstrap(res: BootstrapResult): Promise<{ epochChanged: boolean }> {
    const pendingBefore = this.pendingIds();
    const r = this.node.applyBootstrap(res);
    if (r.epochChanged) return r;
    const writes: ClientDbWrite[] = [{ t: "replica_clear" }];
    for (const state of this.node.replica.states()) writes.push({ t: "state", state });
    writes.push(...this.receiptWrites(res.receipts, pendingBefore), ...this.positionWrites());
    await this.write(writes);
    return r;
  }

  detectEpochChange(serverEpoch: string, epochs: Epoch[]): RecoverPayload | null {
    return this.node.detectEpochChange(serverEpoch, epochs);
  }

  async applyRecoverReport(report: RecoverReport): Promise<void> {
    this.node.applyRecoverReport(report);
  }

  private pendingIds(): Set<string> {
    const ids = new Set<string>();
    for (const box of this.node.outboxes.values()) for (const id of box.pending.keys()) ids.add(id);
    return ids;
  }

  /** Rows for ops that left the outbox with these receipts: confirmed, or into Needs attention. */
  private receiptWrites(receipts: readonly Receipt[], pendingBefore: Set<string>): ClientDbWrite[] {
    const writes: ClientDbWrite[] = [];
    for (const receipt of receipts) {
      if (!pendingBefore.has(receipt.op_id)) continue;
      const confirmed = this.findConfirmed(receipt.op_id);
      if (confirmed) {
        writes.push({ t: "outbox", row: confirmed });
        continue;
      }
      const item = this.node.needsAttention.find((i) => i.op.op_id === receipt.op_id);
      if (item) {
        writes.push(
          { t: "outbox_del", op_id: receipt.op_id },
          { t: "attention", row: { op_id: receipt.op_id, actor_id: item.op.actor_id, item } },
        );
      }
    }
    return writes;
  }

  private findConfirmed(opId: string): OutboxRow | undefined {
    for (const box of this.node.outboxes.values()) {
      const held: HeldOp | undefined = box.confirmed.get(opId);
      if (held) {
        return {
          actor_id: box.actor_id,
          op_id: opId,
          op: held.op,
          status: "confirmed",
          receipt: held.receipt,
        };
      }
    }
    return undefined;
  }

  // ----- Needs attention -----

  /**
   * `ClientNode.retryWithRiders`, persisted: the new ops (the item's and its riders', contracts
   * §60.2) and the decided items in one transaction, held back from pushes until it is written.
   */
  async retry(opId: string, fix: (payload: Payload) => Payload): Promise<Op> {
    const outcome = await this.node.retryWithRiders(opId, fix, { holdBack: true });
    const ops = [outcome.op, ...outcome.riders.flatMap((r) => (r.op ? [r.op] : []))];
    try {
      const item = this.node.needsAttention.find((i) => i.op.op_id === opId);
      const writes: ClientDbWrite[] = ops.map((op) => ({
        t: "outbox",
        row: { actor_id: op.actor_id, op_id: op.op_id, op, status: "pending", receipt: null },
      }));
      writes.push({ t: "meta", key: META.hlc_last, value: this.node.hlc.peek() });
      for (const decided of [...(item ? [item] : []), ...outcome.riders.map((r) => r.item)]) {
        writes.push({
          t: "attention",
          row: { op_id: decided.op.op_id, actor_id: decided.op.actor_id, item: decided },
        });
      }
      await this.write(writes);
      return outcome.op;
    } finally {
      this.node.release(ops.map((op) => op.op_id));
    }
  }

  /** `ClientNode.rejectUnlogged`, persisted: the row leaves the outbox into `attention`. */
  async rejectUnlogged(opId: string, reason: string): Promise<boolean> {
    if (!this.node.rejectUnlogged(opId, reason)) return false;
    const item = this.node.needsAttention.find((i) => i.op.op_id === opId);
    if (item) {
      await this.write([
        { t: "outbox_del", op_id: opId },
        { t: "attention", row: { op_id: opId, actor_id: item.op.actor_id, item } },
      ]);
    }
    return true;
  }

  /**
   * Contracts §127.5: drops every Needs attention item of one person — open or decided — from
   * memory and from the database, and returns how many were still open. Needs attention is
   * device-wide and keeps the refused ops with their payloads (text the person wrote about plant
   * records): a removed person's must not be shown to the next person on a shared phone.
   */
  async dropAttentionOf(actorId: string): Promise<number> {
    const list = this.node.needsAttention;
    const mine = list.filter((i) => i.op.actor_id === actorId);
    if (mine.length === 0) return 0;
    for (const item of mine) list.splice(list.indexOf(item), 1);
    await this.write([{ t: "attention_del_actor", actor_id: actorId }]);
    return mine.filter((i) => i.status === "open").length;
  }

  /** `ClientNode.discard`, persisted: the item and those riding with it (contracts §60.2). */
  async discard(opId: string): Promise<void> {
    const changed = this.node.discard(opId);
    if (changed.length > 0) {
      await this.write(
        changed.map((item) => ({
          t: "attention" as const,
          row: { op_id: item.op.op_id, actor_id: item.op.actor_id, item },
        })),
      );
    }
  }

  close(): Promise<void> {
    return this.db.close();
  }
}

function parseJson<T>(value: string | undefined): T | undefined {
  if (value === undefined) return undefined;
  try {
    return JSON.parse(value) as T;
  } catch {
    return undefined;
  }
}
