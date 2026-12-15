// The log follower (contracts §116.1–116.5): named durable cursors over the accepted-op log by
// `server_seq`, driven like the journal exporter (a timer, nudged by `onAccepted`). A consumer sees
// the loud accepted ops of the current epoch in `server_seq` order, at least once and resuming
// after a restart; a cursor that fell behind the log floor (retention, §11) or belongs to another
// epoch (a restore) jumps forward and records the gap. The webhooks (§116.10) are the first
// consumer, the automations (§119) the second; each is idempotent by derived ids.
//
// An op is handed over only when it is accepted and *loud*: committed after this process built
// the authority and marked by `onAccepted` outside a hold (`holdSideEffects`), or committed before
// that and not yet followed (a stop or crash window). Rejected entries and quiet ones — committed
// while recovering (the restore's journal replay, `/sync/recover` with its re-validated outbox) or
// muted — are passed over, as the notifications are (§25, §33). The rule rests on
// `Authority.commit` calling `onAccepted` right after the commit hook with no `await` between, so
// a pass never sees an unmarked new entry that is in fact loud (pinned in `authority.test.ts`).

import type { SqliteDriver } from "@lkup/schema";
import type { AcceptedOp, Authority, ClockSource, EntityStore, LogEntry } from "@lkup/sync";

export const FOLLOWER_INTERVAL_MS = 2000;
export const FOLLOWER_BATCH = 200;
export const FOLLOWER_BATCH_MAX = 1000;
/** A consumer that keeps failing waits at most this long between tries (116.3). */
export const FOLLOWER_BACKOFF_MAX_MS = 60_000;
/** The longest `last_error` kept, in characters. */
export const FOLLOWER_ERROR_MAX = 500;
/** A `handle` that has not settled after this long fails its batch (review S2); a consumer may say its own. */
export const FOLLOWER_HANDLE_TIMEOUT_MS = 60_000;
/** What the restore waits at most for the followers to settle (review S2); then it logs who and goes on. */
export const FOLLOWER_IDLE_TIMEOUT_MS = 30_000;

const NAME = /^[a-z][a-z0-9_-]{0,39}$/;

/** What a consumer is handed besides the ops: the live state, the live log, the batch's database. */
export interface FollowCtx {
  store: EntityStore;
  /** The authority's current-epoch log (live: dense from `floor_seq + 1`, may grow and be pruned). */
  log: readonly LogEntry[];
  epoch: string;
  /** The database the batch began with (the one an `apply` consumer writes into). */
  db: SqliteDriver;
  now: number;
}

interface Base {
  /** `/^[a-z][a-z0-9_-]{0,39}$/`: the cursor's key. */
  name: string;
  /** Log entries per batch, 1–1000; default `FOLLOWER_BATCH`. */
  batchSize?: number;
}

/**
 * Runs in one SQLite transaction with the cursor update: its rows and the cursor commit together,
 * so each op lands exactly once in what it writes (a throw rolls both back). Synchronous.
 */
export interface ApplyConsumer extends Base {
  apply(ops: readonly AcceptedOp[], ctx: FollowCtx): void;
}

/**
 * Awaited, then the cursor is written in its own transaction: a crash or a failed write in between
 * hands the same ops again (at least once). Its effects must be idempotent by derived ids.
 */
export interface HandleConsumer extends Base {
  handle(ops: readonly AcceptedOp[], ctx: FollowCtx): Promise<void>;
  /**
   * A `handle` that has not settled within this many milliseconds (default
   * `FOLLOWER_HANDLE_TIMEOUT_MS`) fails its batch: the cursor does not move, `last_error` says
   * `handle_timeout` and the consumer's back-off applies. The abandoned call may still finish; its
   * result is ignored. A positive finite number.
   */
  handleTimeoutMs?: number;
}

export type FollowerConsumer = ApplyConsumer | HandleConsumer;

export type GapReason = "pruned" | "restore" | "cursor_ahead" | "epoch_unknown";

/** The last jump forward of a cursor: the entries `from … to` were never handed (116.4). */
export interface Gap {
  reason: GapReason;
  at: number;
  from_epoch: string | null;
  from_seq: number | null;
  to_epoch: string | null;
  to_seq: number | null;
}

export interface FollowerStatus {
  epoch: string;
  seq: number;
  seq_high: number;
  lag: number;
  last_error: string | null;
  last_error_at: number | null;
  gap: Gap | null;
}

export interface LogFollowersOptions {
  authority: () => Authority;
  db: () => SqliteDriver;
  clock?: ClockSource;
  /** Timer period; 0 = no timer and no nudge (tests call `runNow()`). */
  intervalMs?: number;
  /** True while a restore swaps the database: no pass begins or continues. */
  paused?: () => boolean;
  log?: (message: string) => void;
}

/** A failure the caller can switch on: `follower_late`, `follower_name`, `follower_batch`, … */
export class FollowerError extends Error {
  readonly code: string;
  constructor(code: string, detail?: string) {
    super(detail ? `${code}: ${detail}` : code);
    this.name = "FollowerError";
    this.code = code;
  }
}

interface CursorRow {
  name: string;
  epoch: string;
  seq: number;
  updated_at: number;
  last_error: string | null;
  last_error_at: number | null;
  gap_reason: GapReason | null;
  gap_at: number | null;
  gap_from_epoch: string | null;
  gap_from_seq: number | null;
  gap_to_epoch: string | null;
  gap_to_seq: number | null;
}

/** One registered consumer and its cursor as this process knows it (always equal to the row). */
interface Slot {
  consumer: FollowerConsumer;
  batch: number;
  /** A `handle` consumer's per-batch timeout. */
  handleTimeoutMs: number;
  epoch: string;
  seq: number;
  lastError: string | null;
  lastErrorAt: number | null;
  gap: Gap | null;
  /** Errors in a row; 0 after a success. */
  failures: number;
  /** No batch is tried before this time (the back-off). */
  retryAt: number;
}

function isApply(c: FollowerConsumer): c is ApplyConsumer {
  return typeof (c as ApplyConsumer).apply === "function";
}

function isHandle(c: FollowerConsumer): c is HandleConsumer {
  return typeof (c as HandleConsumer).handle === "function";
}

function gapOf(row: CursorRow): Gap | null {
  if (!row.gap_reason || row.gap_at === null) return null;
  return {
    reason: row.gap_reason,
    at: row.gap_at,
    from_epoch: row.gap_from_epoch,
    from_seq: row.gap_from_seq,
    to_epoch: row.gap_to_epoch,
    to_seq: row.gap_to_seq,
  };
}

const macrotask = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

export class LogFollowers {
  private readonly authority: () => Authority;
  private readonly db: () => SqliteDriver;
  private readonly clock: ClockSource;
  private readonly intervalMs: number;
  private readonly paused: () => boolean;
  private readonly logFn: (message: string) => void;
  private readonly slots: Slot[] = [];
  /** Seqs of the loud accepted ops committed since the last `rebase()` (116.2 a). */
  private readonly marks = new Set<number>();
  /** `seq_high` at the last `rebase()`: entries at or below it that are not followed yet are loud (b). */
  private bootSeq = 0;
  private rebased = false;
  private muted = false;
  /** `start()` has run and `stop()` has not: the timer and the nudge may begin passes. */
  private started = false;
  /** After `stop()` (the runtime closes) until `start()`: no pass begins, not even `runNow()`. */
  private stopped = false;
  /** Bumped by `stop()`: a pass of an older generation ends at its next batch. */
  private gen = 0;
  private timer: ReturnType<typeof setInterval> | null = null;
  private nudgeTimer: ReturnType<typeof setTimeout> | null = null;
  /** The pass in flight, and the one waiting for it (one at a time, at most one waiting). */
  private current: Promise<number> | null = null;
  private next: Promise<number> | null = null;
  private passCount = 0;
  /** The consumer a pass is working on now, for `idle(timeoutMs)` to name when it gives up. */
  private following: string | null = null;

  constructor(opts: LogFollowersOptions) {
    this.authority = opts.authority;
    this.db = opts.db;
    this.clock = opts.clock ?? { now: () => Date.now() };
    this.intervalMs = opts.intervalMs ?? FOLLOWER_INTERVAL_MS;
    this.paused = opts.paused ?? (() => false);
    this.logFn = opts.log ?? (() => {});
  }

  /** Passes that began work (a pass that finds nothing allowed to run does not count). */
  get passes(): number {
    return this.passCount;
  }

  /** Before the first `rebase()`, else `follower_late`: a consumer's cursor starts with the process. */
  register(consumer: FollowerConsumer): void {
    if (this.rebased) throw new FollowerError("follower_late", consumer.name);
    if (!NAME.test(consumer.name)) throw new FollowerError("follower_name", consumer.name);
    if (this.slots.some((s) => s.consumer.name === consumer.name)) {
      throw new FollowerError("follower_duplicate", consumer.name);
    }
    const batch = consumer.batchSize ?? FOLLOWER_BATCH;
    if (!Number.isInteger(batch) || batch < 1 || batch > FOLLOWER_BATCH_MAX) {
      throw new FollowerError("follower_batch", String(consumer.batchSize));
    }
    if (isApply(consumer) === isHandle(consumer)) {
      throw new FollowerError("follower_kind", consumer.name);
    }
    const handleTimeoutMs =
      (consumer as HandleConsumer).handleTimeoutMs ?? FOLLOWER_HANDLE_TIMEOUT_MS;
    if (!Number.isFinite(handleTimeoutMs) || handleTimeoutMs <= 0) {
      throw new FollowerError("follower_timeout", String(handleTimeoutMs));
    }
    this.slots.push({
      consumer,
      batch,
      handleTimeoutMs,
      epoch: "",
      seq: 0,
      lastError: null,
      lastErrorAt: null,
      gap: null,
      failures: 0,
      retryAt: 0,
    });
  }

  /**
   * Called last in the runtime's `build()` (start, restore, rollback): the authority is new, so
   * `bootSeq` is its `seq_high`, the marks are gone, and each cursor is brought into the current
   * epoch and the log's range (116.4). Writes the rows it has to.
   */
  rebase(): void {
    this.rebased = true;
    const auth = this.authority();
    const db = this.db();
    this.bootSeq = auth.seq_high;
    this.marks.clear();
    for (const slot of this.slots) {
      slot.failures = 0;
      slot.retryAt = 0;
      this.rebaseSlot(slot, auth, db);
    }
  }

  /** Starts the timer. Passes begin from the timer and the nudge only between `start()` and `stop()`. */
  start(): void {
    this.started = true;
    this.stopped = false;
    if (this.timer || this.intervalMs <= 0 || this.slots.length === 0) return;
    this.timer = setInterval(() => {
      void this.runNow();
    }, this.intervalMs);
    this.timer.unref?.();
    // What was committed and not followed before this start (the stop window) goes out at once.
    this.nudge();
  }

  /** Stops the timer and the nudge; a pass in flight ends at its next batch and writes no cursor. */
  stop(): void {
    this.started = false;
    this.stopped = true;
    this.gen += 1;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    if (this.nudgeTimer) clearTimeout(this.nudgeTimer);
    this.nudgeTimer = null;
  }

  /**
   * Hooked first in the runtime's `onAccepted` list (116.2; review L2: a hook after it may throw,
   * and an unmarked op is passed over as quiet for good): marks the op loud unless muted and
   * schedules a pass. Never called for recovered ops or a replay, so those stay unmarked.
   */
  onAccepted(op: AcceptedOp): void {
    if (this.muted || this.slots.length === 0) return;
    this.marks.add(op.server_seq);
    this.nudge();
  }

  /** `holdSideEffects`: ops committed while muted are quiet. */
  mute(on: boolean): void {
    this.muted = on;
  }

  /** One pass on the next macrotask, however many nudges come before it (a push of 25 ops: one pass). */
  nudge(): void {
    if (this.intervalMs <= 0 || !this.started || this.nudgeTimer || this.slots.length === 0) return;
    this.nudgeTimer = setTimeout(() => {
      this.nudgeTimer = null;
      if (this.started) void this.runNow();
    }, 0);
    this.nudgeTimer.unref?.();
  }

  /**
   * Runs one pass now (after the one in flight, if any) and answers how many ops it handed to
   * consumers, summed over consumers. A call while a pass is already waiting joins that pass.
   * Nothing happens while paused, muted or stopped.
   */
  runNow(): Promise<number> {
    if (this.next) return this.next;
    const after = this.current ?? Promise.resolve(0);
    const pass = after
      .catch(() => 0)
      .then(async () => {
        this.next = null;
        const running = this.pass();
        this.current = running;
        try {
          return await running;
        } finally {
          if (this.current === running) this.current = null;
        }
      });
    this.next = pass;
    return pass;
  }

  /**
   * Resolves when no pass is in flight or waiting. With `timeoutMs` it gives up after that long:
   * it logs which consumer did not settle and resolves anyway (the restore waits at most
   * `FOLLOWER_IDLE_TIMEOUT_MS`, review S2). A pass left behind is not cancelled; a `handle` that
   * never settles ends at its own `handleTimeoutMs`, and its late cursor write is dropped.
   */
  async idle(timeoutMs?: number): Promise<void> {
    const settled = (async () => {
      while (this.next || this.current) {
        await (this.next ?? this.current)?.catch(() => 0);
      }
    })();
    if (timeoutMs === undefined || !Number.isFinite(timeoutMs)) return settled;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const gaveUp = await Promise.race([
      settled.then(() => false),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(true), Math.max(0, timeoutMs));
        timer.unref?.();
      }),
    ]);
    clearTimeout(timer);
    if (gaveUp) {
      this.logFn(
        `log follower: idle gave up after ${timeoutMs} ms; ${
          this.following ? `consumer ${this.following} did not settle` : "a pass did not settle"
        }`,
      );
    }
  }

  status(name: string): FollowerStatus {
    const slot = this.slots.find((s) => s.consumer.name === name);
    if (!slot) throw new FollowerError("follower_unknown", name);
    const auth = this.authority();
    const sameEpoch = slot.epoch === auth.epoch;
    return {
      epoch: slot.epoch,
      seq: slot.seq,
      seq_high: auth.seq_high,
      lag: sameEpoch ? Math.max(0, auth.seq_high - slot.seq) : auth.seq_high,
      last_error: slot.lastError,
      last_error_at: slot.lastErrorAt,
      gap: slot.gap,
    };
  }

  // ----- cursors (116.4) -----

  private rebaseSlot(slot: Slot, auth: Authority, db: SqliteDriver): void {
    const name = slot.consumer.name;
    const epoch = auth.epoch;
    const high = auth.seq_high;
    const now = this.clock.now();
    const row = db.get<CursorRow>("SELECT * FROM log_cursor WHERE name = $name", { name });
    if (!row) {
      // A new consumer, or a snapshot from before the migration: no history to follow.
      this.writeCursor(db, name, epoch, high, now, null);
      this.adopt(slot, epoch, high, null, null, null);
      return;
    }
    const carried = gapOf(row);
    if (row.epoch === epoch) {
      if (row.seq > high) {
        const gap = this.gap("cursor_ahead", now, epoch, high + 1, epoch, row.seq);
        this.jump(slot, db, epoch, high, gap, row);
        return;
      }
      if (row.seq < auth.floor_seq) {
        const gap = this.gap("pruned", now, epoch, row.seq + 1, epoch, auth.floor_seq);
        this.jump(slot, db, epoch, auth.floor_seq, gap, row);
        return;
      }
      this.adopt(slot, epoch, row.seq, carried, row.last_error, row.last_error_at);
      return;
    }
    // Another epoch: a restore (inside `restore()` the new epoch is at 0, so what the journal
    // replay then commits is quiet) or a database this process cannot place.
    const current = auth.epochs[auth.epochs.length - 1];
    let gap: Gap;
    if (current?.restored_from_epoch === row.epoch) {
      // The snapshot's tail its reader had not reached. Written even when it was empty
      // (`from = to + 1`), so the page knows a restore happened.
      const to = current.restored_seq ?? 0;
      gap = this.gap("restore", now, row.epoch, Math.min(row.seq + 1, to + 1), row.epoch, to);
    } else {
      gap = this.gap("epoch_unknown", now, row.epoch, row.seq + 1, epoch, high);
    }
    this.jump(slot, db, epoch, high, gap, row);
  }

  private gap(
    reason: GapReason,
    at: number,
    fromEpoch: string,
    fromSeq: number,
    toEpoch: string,
    toSeq: number,
  ): Gap {
    return {
      reason,
      at,
      from_epoch: fromEpoch,
      from_seq: fromSeq,
      to_epoch: toEpoch,
      to_seq: toSeq,
    };
  }

  /** Moves the cursor forward over `gap`, remembers it as the last gap, and says so in the log. */
  private jump(
    slot: Slot,
    db: SqliteDriver,
    epoch: string,
    seq: number,
    gap: Gap,
    row: CursorRow | null,
  ): void {
    this.writeCursor(db, slot.consumer.name, epoch, seq, gap.at, gap);
    this.adopt(slot, epoch, seq, gap, null, null);
    this.logFn(
      `log follower ${slot.consumer.name}: gap ${gap.reason}, ${gap.from_epoch}#${gap.from_seq} … ${gap.to_epoch}#${gap.to_seq}` +
        (row ? ` (cursor was ${row.epoch}#${row.seq})` : ""),
    );
  }

  private adopt(
    slot: Slot,
    epoch: string,
    seq: number,
    gap: Gap | null,
    lastError: string | null,
    lastErrorAt: number | null,
  ): void {
    slot.epoch = epoch;
    slot.seq = seq;
    slot.gap = gap;
    slot.lastError = lastError;
    slot.lastErrorAt = lastErrorAt;
  }

  private writeCursor(
    db: SqliteDriver,
    name: string,
    epoch: string,
    seq: number,
    now: number,
    gap: Gap | null,
  ): void {
    if (gap) {
      db.run(
        `INSERT INTO log_cursor (name, epoch, seq, updated_at, gap_reason, gap_at, gap_from_epoch, gap_from_seq, gap_to_epoch, gap_to_seq)
         VALUES ($name, $epoch, $seq, $now, $reason, $gap_at, $from_epoch, $from_seq, $to_epoch, $to_seq)
         ON CONFLICT(name) DO UPDATE SET epoch = excluded.epoch, seq = excluded.seq,
           updated_at = excluded.updated_at, last_error = NULL, last_error_at = NULL,
           gap_reason = excluded.gap_reason, gap_at = excluded.gap_at,
           gap_from_epoch = excluded.gap_from_epoch, gap_from_seq = excluded.gap_from_seq,
           gap_to_epoch = excluded.gap_to_epoch, gap_to_seq = excluded.gap_to_seq`,
        {
          name,
          epoch,
          seq,
          now,
          reason: gap.reason,
          gap_at: gap.at,
          from_epoch: gap.from_epoch,
          from_seq: gap.from_seq,
          to_epoch: gap.to_epoch,
          to_seq: gap.to_seq,
        },
      );
      return;
    }
    db.run(
      `INSERT INTO log_cursor (name, epoch, seq, updated_at) VALUES ($name, $epoch, $seq, $now)
       ON CONFLICT(name) DO UPDATE SET epoch = excluded.epoch, seq = excluded.seq,
         updated_at = excluded.updated_at, last_error = NULL, last_error_at = NULL`,
      { name, epoch, seq, now },
    );
  }

  // ----- passes (116.5) -----

  private canRun(gen: number): boolean {
    return !this.muted && !this.stopped && !this.paused() && gen === this.gen;
  }

  /** One pass: `seq_high` read once, each consumer's batches up to it. Never throws. */
  private async pass(): Promise<number> {
    const gen = this.gen;
    if (this.slots.length === 0 || !this.canRun(gen)) return 0;
    this.passCount += 1;
    let handed = 0;
    try {
      const auth = this.authority();
      const db = this.db();
      const mark = auth.seq_high;
      for (const slot of this.slots) {
        if (!this.canRun(gen)) break;
        this.following = slot.consumer.name;
        handed += await this.follow(slot, auth, db, mark, gen);
      }
      this.pruneMarks(auth);
    } catch (err) {
      this.logFn(`log follower pass failed: ${String(err)}`);
    } finally {
      this.following = null;
    }
    return handed;
  }

  private pruneMarks(auth: Authority): void {
    if (this.marks.size === 0) return;
    let lowest = Number.POSITIVE_INFINITY;
    for (const slot of this.slots) {
      lowest = Math.min(lowest, slot.epoch === auth.epoch ? slot.seq : 0);
    }
    for (const seq of this.marks) if (seq <= lowest) this.marks.delete(seq);
  }

  private isLoud(entry: LogEntry): boolean {
    if (entry.op.result.status !== "accepted") return false;
    const seq = entry.op.server_seq;
    return seq <= this.bootSeq || this.marks.has(seq);
  }

  /** The batches of one consumer up to `mark`; returns the ops handed over. */
  private async follow(
    slot: Slot,
    auth: Authority,
    db: SqliteDriver,
    mark: number,
    gen: number,
  ): Promise<number> {
    if (this.clock.now() < slot.retryAt) return 0;
    const consumer = slot.consumer;
    let handed = 0;
    try {
      if (slot.epoch !== auth.epoch) this.rebaseSlot(slot, auth, db);
      for (;;) {
        if (!this.canRun(gen)) return handed;
        // The log is dense from `floor + 1`; retention may prune between batches, so the base is
        // read again for each one.
        const log = auth.log;
        const first = log[0];
        const base = first ? first.op.server_seq - 1 : auth.floor_seq;
        if (slot.seq < base) {
          // Retention never waits for followers (Decision 15): jump to the floor and say so.
          const now = this.clock.now();
          this.jump(
            slot,
            db,
            auth.epoch,
            base,
            this.gap("pruned", now, auth.epoch, slot.seq + 1, auth.epoch, base),
            null,
          );
        }
        if (slot.seq >= mark) return handed;
        const from = slot.seq + 1;
        const to = Math.min(slot.seq + slot.batch, mark);
        const entries = log.slice(from - base - 1, to - base);
        if (entries.length !== to - from + 1) {
          throw new FollowerError("log_not_dense", `${from}…${to} in a log from ${base + 1}`);
        }
        const ops = entries.filter((e) => this.isLoud(e)).map((e) => e.op);
        const now = this.clock.now();
        const ctx: FollowCtx = { store: auth.store, log, epoch: auth.epoch, db, now };
        if (ops.length === 0) {
          this.writeCursor(db, consumer.name, auth.epoch, to, now, null);
        } else if (isApply(consumer)) {
          db.transaction(() => {
            consumer.apply(ops, ctx);
            this.writeCursor(db, consumer.name, auth.epoch, to, now, null);
          });
        } else if (isHandle(consumer)) {
          await this.settleWithin(consumer, consumer.handle(ops, ctx), slot.handleTimeoutMs);
          // A restore swapped the file (or the authority), or the follower was stopped: the cursor
          // of this batch belongs to a world that is gone. The ops come again if they still count.
          if (gen !== this.gen || this.db() !== db || this.authority() !== auth) return handed;
          this.writeCursor(db, consumer.name, auth.epoch, to, now, null);
        }
        slot.seq = to;
        slot.lastError = null;
        slot.lastErrorAt = null;
        slot.failures = 0;
        slot.retryAt = 0;
        handed += ops.length;
        if (slot.seq >= mark) return handed;
        await macrotask();
      }
    } catch (err) {
      this.failed(slot, db, err);
      return handed;
    }
  }

  /**
   * Waits for a `handle` call at most `ms` (review S2): a call that never settles must not hold the
   * pass, the restore or the other consumers. After the timeout the call is abandoned — it may
   * still finish, its answer (or failure) is ignored — and the batch counts as failed.
   */
  private settleWithin(consumer: HandleConsumer, call: Promise<void>, ms: number): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new FollowerError("handle_timeout", `${consumer.name} did not settle in ${ms} ms`));
      }, ms);
      timer.unref?.();
      call.then(
        () => {
          clearTimeout(timer);
          resolve();
        },
        (err: unknown) => {
          clearTimeout(timer);
          reject(err);
        },
      );
    });
  }

  /** A throwing batch moved nothing: remember why, back off, let the other consumers go on (116.3). */
  private failed(slot: Slot, db: SqliteDriver, err: unknown): void {
    const now = this.clock.now();
    const text = (err instanceof Error ? err.message : String(err)).slice(0, FOLLOWER_ERROR_MAX);
    slot.failures += 1;
    slot.lastError = text;
    slot.lastErrorAt = now;
    slot.retryAt =
      now + Math.min(this.intervalMs * 2 ** Math.min(slot.failures, 20), FOLLOWER_BACKOFF_MAX_MS);
    this.logFn(`log follower ${slot.consumer.name} failed (${slot.failures} in a row): ${text}`);
    try {
      if (this.db() === db) {
        db.run(
          "UPDATE log_cursor SET last_error = $text, last_error_at = $now WHERE name = $name",
          {
            text,
            now,
            name: slot.consumer.name,
          },
        );
      }
    } catch {
      // The database that refused the batch may refuse this too; the error stays in memory.
    }
  }
}
