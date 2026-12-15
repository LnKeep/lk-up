// The sync loop (plan 5.2, 5.10; contracts §3): push the whole outbox, pull since `confirmed_seq`
// with the cursor; `epoch_changed` / `cursor_unknown` / `log_pruned` (tails §11) / an unknown epoch
// in the bootstrap → detectEpochChange → recover → bootstrap. A live channel (WebSocket, then SSE)
// only hints that a pull is due; a timer is the last resort. Runs while the app is visible and on
// `online`. A `426 client_too_old` (tails §7) stops the loop for good: the app must be updated.
//
// Queued blobs (contracts §23): after every successful round the loop uploads the signed-in
// person's pending blobs — `HEAD` first (skip when the server has it), then the chunked upload,
// then the row goes. Ops first: a blob whose `attachment_link` op is still in the outbox waits for
// the next push. The upload runs beside the rounds, never inside them, so a slow photo never holds
// back an op; a failure backs off for that blob alone (5 s doubling to 10 min, cleared by `online`
// and by an explicit "Sync now").
//
// The push answer confirms nothing (an op leaves the outbox through a pull, contracts §3), but
// the loop does read it (§34): an op the server refused *before* the log — no receipt, so no pull
// will ever mention it — would otherwise wait for good with every round passing. A refusal that
// names the node (`node_mismatch`: the session's node is not the one that signed, as after a
// fresh database under an old token) fails the round and `onNodeRejected` lets the app fix the
// session; a refusal that names the op (`op_id_reused`) moves it to Needs attention. What the last
// push answered is kept in `state.lastPush`.
//
// No browser globals are required: `live` and `timerMs` are optional, so the same loop drives
// emulated nodes in Node (the e2e stand) with another `SyncTransport`.

import type { PendingBlobInfo } from "@lkup/db-client";
import type {
  BootstrapResult,
  Epoch,
  Op,
  PullResult,
  PushResult,
  RecoverPayload,
  RecoverReport,
} from "@lkup/sync";
import {
  type BlobTransport,
  isSyncError,
  minClientVersionOf,
  SyncError,
  type SyncTransport,
} from "./transport.ts";

type MaybePromise<T> = T | Promise<T>;

/** What the loop needs from a node; `ClientNode` and `PersistentClientNode` both satisfy it. */
export interface SyncNode {
  readonly node_id: string;
  readonly epoch: string | null;
  readonly confirmed_seq: number;
  readonly cursor: number;
  pendingOps(): Op[];
  /** The outbox minus a multi-step write still being written (what a push may carry). */
  pushableOps?(): Op[];
  applyPushResponse(res: PushResult): { epochChanged: boolean };
  applyPull(res: PullResult): MaybePromise<{ epochChanged: boolean; applied: boolean }>;
  applyBootstrap(res: BootstrapResult): MaybePromise<{ epochChanged: boolean }>;
  detectEpochChange(serverEpoch: string, epochs: Epoch[]): RecoverPayload | null;
  applyRecoverReport(report: RecoverReport): MaybePromise<void>;
  clearReplica(): MaybePromise<void>;
  /**
   * A push refused this pending op without a receipt (§34): out of the outbox into Needs
   * attention with the reason. A node without it keeps such an op queued.
   */
  rejectUnlogged?(opId: string, reason: string): MaybePromise<boolean>;
  /** The signed-in person's queued blobs (§23); a node without a blob queue leaves these out. */
  pendingBlobs?(): PendingBlobInfo[];
  /** Unsealed bytes, or null when the row is gone; throws when the row cannot be decrypted. */
  pendingBlobBytes?(actorId: string, sha: string): Promise<Uint8Array | null>;
  blobUploaded?(actorId: string, sha: string): MaybePromise<void>;
  blobFailed?(actorId: string, sha: string, error: string): MaybePromise<void>;
}

/** What one pass over the blob queue did. */
export interface BlobOutcome {
  /** Uploaded now. */
  uploaded: number;
  /** Already on the server (`HEAD` said so): not sent again. */
  present: number;
  failed: number;
}

/** The first retry of a failed blob; each further failure doubles it. */
export const BLOB_RETRY_MIN_MS = 5_000;
/** The longest a failed blob waits before the next attempt. */
export const BLOB_RETRY_MAX_MS = 10 * 60_000;

/** Wait after the `attempts`-th failure of a blob. */
export function blobRetryDelay(attempts: number): number {
  const exp = Math.min(Math.max(attempts, 1) - 1, 20);
  return Math.min(BLOB_RETRY_MAX_MS, BLOB_RETRY_MIN_MS * 2 ** exp);
}

const blobKey = (b: { actor_id: string; sha: string }) => `${b.actor_id}\u0000${b.sha}`;

function blobErrorCode(e: unknown): string {
  if (isSyncError(e)) return e.code;
  if (e instanceof Error && e.name === "CipherError") return "unreadable";
  if (e instanceof TypeError) return "network";
  return e instanceof Error ? e.message : String(e);
}

export type LiveKind = "ws" | "sse" | "polling" | "off";

/** What the last push answered (§34): why ops may still be waiting. */
export interface PushSummary {
  /** Unix ms of the answer (the loop's clock). */
  at: number;
  /** Ops in the push. */
  sent: number;
  accepted: number;
  rejected: number;
  /** Receipts in the answer; a refused op without one was never logged (see `unlogged`). */
  receipts: number;
  /** Refusals without a receipt, by reason: a pull will never confirm or reject these ops. */
  unlogged: Record<string, number>;
}

/**
 * Push refusals that name the node, not the op: the session's node is not the one that signed
 * the ops (a fresh database under an old token — storage reset, or the memory fallback), its key
 * is unknown to the server, or it was revoked. They come without a receipt and hold for every op
 * the node will ever send, so the round fails with the reason and `onNodeRejected` is called; the
 * ops stay in the outbox for when the device is paired again (§34).
 */
export const NODE_REJECTIONS: ReadonlySet<string> = new Set([
  "node_unknown",
  "node_revoked",
  "node_mismatch",
  "bad_signature",
]);

/** A push answer that refused the node (`NODE_REJECTIONS`); raised by the loop, not the transport. */
export class NodeRejectedError extends SyncError {
  constructor(reason: string) {
    super(403, reason, `the server refused this node's changes: ${reason}`);
    this.name = "NodeRejectedError";
  }
}

export interface SyncState {
  /** True while a round is running. */
  syncing: boolean;
  /** Unix ms of the last round that completed without error. */
  lastSyncAt: number | null;
  /** Ops in the active person's outbox. */
  pending: number;
  live: LiveKind;
  /** Code or message of the last failed round; cleared by the next good one. */
  lastError: string | null;
  epoch: string | null;
  /** Report of the last recovery, when the server was restored (plan 5.2 layer 2). */
  lastRecovery: RecoverReport | null;
  /** Blobs the signed-in person has waiting for the upload (§23): "Photos waiting". */
  blobs: number;
  /** Code of the last failed blob upload; cleared by a pass without failures. */
  blobError: string | null;
  /** The last push answer of this session, null before the first push (§34). */
  lastPush: PushSummary | null;
}

export type LiveFrame =
  | { type: "seq"; epoch: string; seq_high: number }
  | { type: "epoch"; epoch: string };

export interface LiveHandlers {
  onUp: () => void;
  onFrame: (frame: LiveFrame) => void;
  onDown: () => void;
  /** What to send when the channel opens (`hello`). */
  hello: () => { type: "hello"; since: number; cursor: number };
}

export interface LiveChannel {
  close(): void;
}

/** Opens a live channel of `kind`, or returns null when that kind is not possible here. */
export type LiveFactory = (kind: "ws" | "sse", handlers: LiveHandlers) => LiveChannel | null;

export interface SyncLoopOptions {
  node: SyncNode;
  transport: SyncTransport;
  /** Interval of the last-resort pull; default 30 s. `0` disables the timer. */
  timerMs?: number;
  live?: LiveFactory;
  /** Called on HTTP 401: the session is gone, the app must sign in again. */
  onUnauthorized?: () => void;
  /**
   * Called on HTTP 426 `client_too_old` with the server's `min_client_version` (tails §7). The
   * loop has already stopped itself; `state.lastError` is `client_too_old`.
   */
  onClientTooOld?: (minClientVersion: string) => void;
  /**
   * Called when a push refused the ops for a reason that names the node (`NODE_REJECTIONS`):
   * the round has failed with that code in `state.lastError`, the ops are still queued. The app
   * drops the session so the person signs in again, which pairs this node (§34).
   */
  onNodeRejected?: (reason: string) => void;
  now?: () => number;
  /** The blob endpoints; with a node that has a blob queue, queued blobs are uploaded (§23). */
  blobs?: BlobTransport;
}

export interface SyncOutcome {
  pushed: number;
  pulled: boolean;
  bootstrapped: boolean;
  recovered: RecoverReport | null;
}

const RECONNECT_MIN_MS = 2_000;
const RECONNECT_MAX_MS = 60_000;

export class SyncLoop {
  readonly state: SyncState = {
    syncing: false,
    lastSyncAt: null,
    pending: 0,
    live: "off",
    lastError: null,
    epoch: null,
    lastRecovery: null,
    blobs: 0,
    blobError: null,
    lastPush: null,
  };

  private readonly node: SyncNode;
  private readonly transport: SyncTransport;
  private readonly timerMs: number;
  private readonly live: LiveFactory | undefined;
  private readonly onUnauthorized: (() => void) | undefined;
  private readonly onClientTooOld: ((min: string) => void) | undefined;
  private readonly onNodeRejected: ((reason: string) => void) | undefined;
  private readonly now: () => number;
  private readonly blobTransport: BlobTransport | undefined;
  private readonly listeners = new Set<() => void>();
  private blobDrain: Promise<BlobOutcome> | null = null;
  private blobAgain = false;
  /** Per blob: not before this time (unix ms) after a failure. Memory only: a restart retries. */
  private readonly blobNextAt = new Map<string, number>();

  private started = false;
  private timer: ReturnType<typeof setInterval> | null = null;
  private channel: LiveChannel | null = null;
  private channelKind: "ws" | "sse" | null = null;
  private channelUp = false;
  private reconnect: ReturnType<typeof setTimeout> | null = null;
  private reconnectDelay = RECONNECT_MIN_MS;
  private chain: Promise<unknown> = Promise.resolve();
  private queued: Promise<SyncOutcome> | null = null;
  private readonly onVisibility = () => {
    if (typeof document === "undefined") return;
    if (document.visibilityState === "visible") {
      this.wake();
    } else {
      this.sleep();
    }
  };
  private readonly onOnline = () => {
    if (!this.started) return;
    // The network is back: photos that failed while it was gone need not wait for their back-off.
    this.blobNextAt.clear();
    this.kick();
  };

  constructor(opts: SyncLoopOptions) {
    this.node = opts.node;
    this.transport = opts.transport;
    this.timerMs = opts.timerMs ?? 30_000;
    this.live = opts.live;
    this.onUnauthorized = opts.onUnauthorized;
    this.onClientTooOld = opts.onClientTooOld;
    this.onNodeRejected = opts.onNodeRejected;
    this.now = opts.now ?? (() => Date.now());
    this.blobTransport = opts.blobs;
    this.state.pending = this.node.pendingOps().length;
    this.state.epoch = this.node.epoch;
    this.state.blobs = this.node.pendingBlobs?.().length ?? 0;
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(): void {
    this.state.pending = this.node.pendingOps().length;
    this.state.epoch = this.node.epoch;
    this.state.blobs = this.node.pendingBlobs?.().length ?? 0;
    if (this.state.blobs === 0) this.state.blobError = null;
    for (const l of this.listeners) l();
  }

  /** Recomputes the pending count after a local write and notifies subscribers. */
  touch(): void {
    this.emit();
  }

  /** Starts the timer, the live channel and the visibility/online listeners; syncs once. */
  start(): void {
    if (this.started) return;
    this.started = true;
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", this.onVisibility);
    }
    if (typeof globalThis.addEventListener === "function") {
      globalThis.addEventListener("online", this.onOnline);
    }
    if (typeof document === "undefined" || document.visibilityState === "visible") this.wake();
  }

  stop(): void {
    if (!this.started) return;
    this.started = false;
    if (typeof document !== "undefined") {
      document.removeEventListener("visibilitychange", this.onVisibility);
    }
    if (typeof globalThis.removeEventListener === "function") {
      globalThis.removeEventListener("online", this.onOnline);
    }
    this.sleep();
    this.state.live = "off";
    this.emit();
  }

  private wake(): void {
    if (!this.started) return;
    if (this.timerMs > 0 && this.timer === null) {
      this.timer = setInterval(() => this.kick(), this.timerMs);
    }
    // Until a live channel is up the timer is what drives the loop.
    this.setLive("polling");
    this.openLive("ws");
    this.kick();
  }

  private sleep(): void {
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.reconnect !== null) {
      clearTimeout(this.reconnect);
      this.reconnect = null;
    }
    this.closeLive();
  }

  private closeLive(): void {
    this.channel?.close();
    this.channel = null;
    this.channelKind = null;
    this.channelUp = false;
  }

  private openLive(kind: "ws" | "sse"): void {
    this.closeLive();
    if (!this.live || !this.started) {
      this.setLive("polling");
      return;
    }
    const handlers: LiveHandlers = {
      hello: () => ({ type: "hello", since: this.node.confirmed_seq, cursor: this.node.cursor }),
      onUp: () => {
        if (this.channelKind !== kind) return;
        this.channelUp = true;
        this.reconnectDelay = RECONNECT_MIN_MS;
        this.setLive(kind);
      },
      onFrame: (frame) => {
        if (frame.type === "epoch" || frame.epoch !== this.node.epoch) {
          this.kick();
        } else if (frame.type === "seq" && frame.seq_high > this.node.confirmed_seq) {
          this.kick();
        }
      },
      onDown: () => {
        if (this.channelKind !== kind) return;
        const wasUp = this.channelUp;
        this.closeLive();
        if (!this.started) return;
        if (kind === "ws" && !wasUp) {
          // The socket never opened: try the same frames over SSE.
          this.openLive("sse");
          return;
        }
        this.setLive("polling");
        this.scheduleReconnect();
      },
    };
    this.channelKind = kind;
    const channel = this.live(kind, handlers);
    if (channel === null) {
      this.channelKind = null;
      if (kind === "ws") this.openLive("sse");
      else this.setLive("polling");
      return;
    }
    this.channel = channel;
  }

  private scheduleReconnect(): void {
    if (this.reconnect !== null) return;
    const delay = this.reconnectDelay;
    this.reconnectDelay = Math.min(RECONNECT_MAX_MS, this.reconnectDelay * 2);
    this.reconnect = setTimeout(() => {
      this.reconnect = null;
      if (this.started) this.openLive("ws");
    }, delay);
  }

  private setLive(kind: LiveKind): void {
    if (this.state.live === kind) return;
    this.state.live = kind;
    this.emit();
  }

  /** A round triggered by the loop itself: failures land in `state.lastError`, nothing throws. */
  private kick(): void {
    this.syncNow().catch(() => undefined);
  }

  /**
   * Runs one round now, after the round in progress if there is one. Concurrent callers share
   * the queued round, so a burst of hints costs one extra pull at most.
   */
  syncNow(): Promise<SyncOutcome> {
    if (this.queued) return this.queued;
    const run = this.chain.then(() => {
      this.queued = null;
      return this.round();
    });
    this.queued = run;
    this.chain = run.catch(() => undefined);
    return run;
  }

  private async round(): Promise<SyncOutcome> {
    const out: SyncOutcome = { pushed: 0, pulled: false, bootstrapped: false, recovered: null };
    this.state.syncing = true;
    this.emit();
    try {
      await this.runRound(out);
      this.state.lastError = null;
      this.state.lastSyncAt = this.now();
      // The ops are out: the bytes they name follow, beside the next rounds (§23).
      if (this.hasBlobQueue() && (this.node.pendingBlobs?.().length ?? 0) > 0) {
        void this.uploadBlobs();
      }
    } catch (e) {
      this.state.lastError = isSyncError(e) ? e.code : e instanceof Error ? e.message : String(e);
      if (isSyncError(e) && e.status === 401) this.onUnauthorized?.();
      if (e instanceof NodeRejectedError) this.onNodeRejected?.(e.code);
      if (isSyncError(e, "client_too_old")) {
        // Nothing this bundle sends will be accepted any more: stop, the shell shows the screen.
        this.stop();
        this.onClientTooOld?.(minClientVersionOf(e));
      }
      throw e;
    } finally {
      this.state.syncing = false;
      this.emit();
    }
    return out;
  }

  private hasBlobQueue(): boolean {
    const n = this.node;
    return (
      this.blobTransport !== undefined &&
      typeof n.pendingBlobs === "function" &&
      typeof n.pendingBlobBytes === "function" &&
      typeof n.blobUploaded === "function" &&
      typeof n.blobFailed === "function"
    );
  }

  /** Forgets the per-blob back-off: the next pass tries every queued blob ("Sync now"). */
  retryBlobsNow(): void {
    this.blobNextAt.clear();
  }

  /**
   * Uploads the signed-in person's queued blobs that are due; a caller during a pass joins it
   * (and the pass looks once more for blobs queued meanwhile). Never rejects: failures are
   * counted on the blob and in `state.blobError`.
   */
  uploadBlobs(): Promise<BlobOutcome> {
    if (!this.hasBlobQueue()) return Promise.resolve({ uploaded: 0, present: 0, failed: 0 });
    if (this.blobDrain) {
      this.blobAgain = true;
      return this.blobDrain;
    }
    const run = this.drainBlobs()
      .catch(() => ({ uploaded: 0, present: 0, failed: 0 }))
      .finally(() => {
        this.blobDrain = null;
      });
    this.blobDrain = run;
    return run;
  }

  private async drainBlobs(): Promise<BlobOutcome> {
    const out: BlobOutcome = { uploaded: 0, present: 0, failed: 0 };
    try {
      do {
        this.blobAgain = false;
        const tried = new Set<string>();
        for (let next = this.nextBlob(tried); next; next = this.nextBlob(tried)) {
          tried.add(blobKey(next));
          await this.uploadBlob(next, out);
          this.emit();
        }
      } while (this.blobAgain);
      if (out.failed === 0) this.state.blobError = null;
    } finally {
      this.emit();
    }
    return out;
  }

  /** The oldest due blob not tried in this pass whose `attachment_link` op already left. */
  private nextBlob(tried: Set<string>): PendingBlobInfo | null {
    const now = this.now();
    const linkWaiting = new Set<string>();
    for (const op of this.node.pendingOps()) {
      if (op.entity === "attachment_link" && typeof op.payload.blob_sha === "string") {
        linkWaiting.add(op.payload.blob_sha);
      }
    }
    for (const b of this.node.pendingBlobs?.() ?? []) {
      const key = blobKey(b);
      if (tried.has(key) || linkWaiting.has(b.sha)) continue;
      if ((this.blobNextAt.get(key) ?? 0) > now) continue;
      return b;
    }
    return null;
  }

  private async uploadBlob(b: PendingBlobInfo, out: BlobOutcome): Promise<void> {
    const node = this.node;
    const transport = this.blobTransport;
    if (!transport || !node.pendingBlobBytes || !node.blobUploaded || !node.blobFailed) return;
    const key = blobKey(b);
    try {
      if (await transport.hasBlob(b.sha)) {
        await node.blobUploaded(b.actor_id, b.sha);
        out.present += 1;
      } else {
        const bytes = await node.pendingBlobBytes(b.actor_id, b.sha);
        if (bytes === null) return; // discarded or wiped meanwhile
        await transport.putBlob(b.sha, bytes, b.mime);
        await node.blobUploaded(b.actor_id, b.sha);
        out.uploaded += 1;
      }
      this.blobNextAt.delete(key);
    } catch (e) {
      const code = blobErrorCode(e);
      out.failed += 1;
      this.state.blobError = code;
      this.blobNextAt.set(key, this.now() + blobRetryDelay(b.attempts + 1));
      try {
        await node.blobFailed(b.actor_id, b.sha, code);
      } catch {
        // the database refused the count; the back-off above still holds for this session
      }
    }
  }

  /**
   * The answer confirms nothing, but it names the ops the server refused without logging them
   * (§34): those no pull will ever mention. A reason that names the node fails the round (the
   * ops stay queued; `onNodeRejected` follows from `round`); one that names the op moves it to
   * Needs attention. Only ops of this push are acted on: an answer naming others is ignored.
   */
  private async readPushAnswer(res: PushResult, sent: readonly Op[]): Promise<void> {
    const withReceipt = new Set(res.receipts.map((r) => r.op_id));
    const sentIds = new Set(sent.map((o) => o.op_id));
    const summary: PushSummary = {
      at: this.now(),
      sent: sent.length,
      accepted: res.accepted.length,
      rejected: res.rejected.length,
      receipts: res.receipts.length,
      unlogged: {},
    };
    let nodeReason: string | null = null;
    const opRefusals: Array<{ op_id: string; reason: string }> = [];
    for (const r of res.rejected) {
      if (withReceipt.has(r.op_id) || !sentIds.has(r.op_id)) continue;
      summary.unlogged[r.reason] = (summary.unlogged[r.reason] ?? 0) + 1;
      if (NODE_REJECTIONS.has(r.reason)) nodeReason ??= r.reason;
      else opRefusals.push(r);
    }
    this.state.lastPush = summary;
    if (nodeReason !== null) throw new NodeRejectedError(nodeReason);
    for (const r of opRefusals) await this.node.rejectUnlogged?.(r.op_id, r.reason);
  }

  private async runRound(out: SyncOutcome): Promise<void> {
    const node = this.node;
    let epochChanged = false;
    const ops = node.pushableOps?.() ?? node.pendingOps();
    if (ops.length > 0) {
      let res: PushResult | null = null;
      try {
        res = await this.transport.push(node.epoch, ops);
      } catch (e) {
        if (!isSyncError(e, "epoch_changed")) throw e;
        epochChanged = true;
      }
      if (res) {
        out.pushed = ops.length;
        if (node.applyPushResponse(res).epochChanged) epochChanged = true;
        await this.readPushAnswer(res, ops);
      }
    } else if (node.epoch === null) {
      // A first sync with nothing to send would open with the bootstrap, whose budget (60 s) is
      // the server's time to build the snapshot, not the time to reach it: against a server that
      // never answers, a press of Sync now waited that minute. An empty push first must be answered
      // within the request timeout, like the first request of any other round (contracts §126.3).
      // Its answer says nothing about ops: `lastPush` keeps the last push that carried some.
      await this.transport.push(null, []);
    }
    if (node.epoch !== null && !epochChanged) {
      try {
        const pull = await this.transport.pull(node.confirmed_seq, node.cursor);
        const r = await node.applyPull(pull);
        if (!r.epochChanged) {
          // `applied: false` = the response was computed against a cursor we no longer hold (a
          // reordered or stale response); the next round simply pulls again.
          out.pulled = r.applied;
          return;
        }
      } catch (e) {
        // `log_pruned` (tails §11): the server no longer holds the log since our position; the
        // bootstrap below replaces the replica, like `cursor_unknown`.
        if (
          !isSyncError(e, "cursor_unknown") &&
          !isSyncError(e, "epoch_changed") &&
          !isSyncError(e, "log_pruned")
        ) {
          throw e;
        }
      }
    }
    let boot = await this.transport.bootstrap();
    if ((await node.applyBootstrap(boot)).epochChanged) {
      const payload = node.detectEpochChange(boot.epoch, boot.epochs);
      if (payload) {
        const report = await this.transport.recover(payload);
        await node.applyRecoverReport(report);
        out.recovered = report;
        this.state.lastRecovery = report;
      }
      await node.clearReplica();
      boot = await this.transport.bootstrap();
      await node.applyBootstrap(boot);
    }
    out.bootstrapped = true;
  }
}
