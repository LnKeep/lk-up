// Helpers for the log follower's tests (contracts §116): an authority over the real matrix wired to
// a `LogFollowers` exactly as the runtime wires it (`onAccepted` last, `rebase()` after the
// authority is built), a migrated SQLite database for the cursors, a driver that can refuse cursor
// writes (a crash between a consumer's effect and its cursor), consumers that record what they
// are handed, and the operations a restart, a snapshot and a restore of an older snapshot are.

import { migrate, type SqliteDriver, type SqlParams, type SqlValue, ulid } from "@lkup/schema";
import {
  type AcceptedOp,
  Authority,
  type Epoch,
  generateKeyPair,
  type KeyPair,
  type LogFloor,
  mulberry32,
  type Op,
  testkit,
} from "@lkup/sync";
import { openDatabase } from "../db/open.ts";
import {
  type ApplyConsumer,
  type FollowCtx,
  type FollowerConsumer,
  type HandleConsumer,
  LogFollowers,
} from "./log-follower.ts";

const { SITE_1, T0 } = testkit;

/** The table an apply consumer of the tests writes into (`n` shows a double delivery). */
const SEEN_DDL =
  "CREATE TABLE seen (n INTEGER PRIMARY KEY AUTOINCREMENT, op_id TEXT NOT NULL, seq INTEGER NOT NULL, epoch TEXT NOT NULL)";

/** Cursor writes refused by every `FaultyDb` of this process (a test reads the difference). */
export const faultStats = { refused: 0 };

/** A driver that delegates to the real one and refuses writes to `log_cursor` while `failCursor > 0`. */
export class FaultyDb implements SqliteDriver {
  /** Refuse the next n INSERT / UPDATE statements on `log_cursor`. */
  failCursor = 0;
  /** Cursor writes refused so far. */
  refused = 0;
  constructor(readonly inner: SqliteDriver) {}
  exec(sql: string): void {
    this.inner.exec(sql);
  }
  run(sql: string, params?: SqlParams): { changes: number; lastInsertRowid: number | bigint } {
    if (this.failCursor > 0 && /^\s*(INSERT|UPDATE)[\s\S]*log_cursor/i.test(sql)) {
      this.failCursor -= 1;
      this.refused += 1;
      faultStats.refused += 1;
      throw new Error("disk I/O error (injected)");
    }
    return this.inner.run(sql, params);
  }
  all<T = Record<string, unknown>>(sql: string, params?: SqlParams): T[] {
    return this.inner.all<T>(sql, params);
  }
  get<T = Record<string, unknown>>(sql: string, params?: SqlParams): T | undefined {
    return this.inner.get<T>(sql, params);
  }
  transaction<T>(fn: () => T): T {
    return this.inner.transaction(fn);
  }
  close(): void {
    this.inner.close();
  }
}

export interface CursorRow {
  name: string;
  epoch: string;
  seq: number;
  updated_at: number;
  last_error: string | null;
  last_error_at: number | null;
  gap_reason: string | null;
  gap_at: number | null;
  gap_from_epoch: string | null;
  gap_from_seq: number | null;
  gap_to_epoch: string | null;
  gap_to_seq: number | null;
}

type Row = Record<string, SqlValue>;

/** A migrated in-memory database with the `seen` table; `rows` are inserted as they are. */
export async function newDb(
  rows: { log_cursor: Row[]; seen: Row[] } | null = null,
): Promise<FaultyDb> {
  const inner = await openDatabase(":memory:");
  migrate(inner);
  inner.exec(SEEN_DDL);
  const db = new FaultyDb(inner);
  for (const table of ["log_cursor", "seen"] as const) {
    for (const row of rows?.[table] ?? []) {
      const keys = Object.keys(row);
      inner.run(
        `INSERT INTO ${table} (${keys.join(", ")}) VALUES (${keys.map((k) => `$${k}`).join(", ")})`,
        row,
      );
    }
  }
  return db;
}

export const cursorRows = (db: SqliteDriver): CursorRow[] =>
  db.all<CursorRow>("SELECT * FROM log_cursor ORDER BY name");

export const cursorOf = (db: SqliteDriver, name: string): CursorRow | undefined =>
  db.get<CursorRow>("SELECT * FROM log_cursor WHERE name = $name", { name });

export const seenRows = (
  db: SqliteDriver,
): Array<{ n: number; op_id: string; seq: number; epoch: string }> =>
  db.all("SELECT n, op_id, seq, epoch FROM seen ORDER BY n");

/** An `apply` consumer writing one `seen` row per op, in the cursor's transaction. */
export class SeenApply implements ApplyConsumer {
  /** Op ids per call, in the order of the calls. */
  calls: string[][] = [];
  /** `[epoch, seq]` of the ops per call. */
  seqs: Array<Array<[string, number]>> = [];
  /** Throw from the next call(s) after writing (the cursor and the rows must roll back). */
  failNext = 0;
  constructor(
    readonly name = "seen",
    readonly batchSize?: number,
  ) {}
  apply(ops: readonly AcceptedOp[], ctx: FollowCtx): void {
    this.calls.push(ops.map((o) => o.op_id));
    this.seqs.push(ops.map((o) => [o.epoch_id, o.server_seq]));
    for (const op of ops) {
      ctx.db.run("INSERT INTO seen (op_id, seq, epoch) VALUES ($op_id, $seq, $epoch)", {
        op_id: op.op_id,
        seq: op.server_seq,
        epoch: op.epoch_id,
      });
    }
    if (this.failNext > 0) {
      this.failNext -= 1;
      throw new Error("consumer failed (injected)");
    }
  }
}

/** A `handle` consumer whose effect is idempotent by op id (a set), counting every hand-over. */
export class DerivedHandle implements HandleConsumer {
  calls: string[][] = [];
  /** `[epoch, seq]` of the ops per call. */
  seqs: Array<Array<[string, number]>> = [];
  /** The effect: op ids it was ever handed (what a derived-id write would be). */
  effects = new Set<string>();
  /** How many times each op id was handed. */
  times = new Map<string, number>();
  failNext = 0;
  /** Resolves late: the batch is "in flight" while the test does something else. */
  gate: Promise<void> | null = null;
  constructor(
    readonly name = "handled",
    readonly batchSize?: number,
    readonly handleTimeoutMs?: number,
  ) {}
  async handle(ops: readonly AcceptedOp[]): Promise<void> {
    this.calls.push(ops.map((o) => o.op_id));
    this.seqs.push(ops.map((o) => [o.epoch_id, o.server_seq]));
    if (this.gate) await this.gate;
    for (const op of ops) {
      this.effects.add(op.op_id);
      this.times.set(op.op_id, (this.times.get(op.op_id) ?? 0) + 1);
    }
    if (this.failNext > 0) {
      this.failNext -= 1;
      throw new Error("consumer failed (injected)");
    }
  }
}

/** What a snapshot of the world keeps: the database's rows and the log the file would hold. */
export interface Snapshot {
  epoch: string;
  seq: number;
  chain: Epoch[];
  /** The `ops` table: earlier epochs' ops and the current epoch's. */
  ops: AcceptedOp[];
  rows: { log_cursor: Row[]; seen: Row[] };
}

export interface FollowWorldOptions {
  seed: number;
  /** The followers' timer period; 0 (default) = hand-driven. */
  intervalMs?: number;
  consumers: () => FollowerConsumer[];
  logs?: string[];
}

export interface FollowWorld {
  clock: testkit.ManualClock;
  system: testkit.TestNode;
  tech: testkit.TestNode;
  instanceKey: KeyPair;
  authority: Authority;
  db: FaultyDb;
  followers: LogFollowers;
  logs: string[];
  /** True while a restore is in progress (`paused()` of the followers). */
  paused: boolean;
  /** The epoch chain this authority was built with. */
  chain: Epoch[];
  /** Ops of earlier epochs the database holds (empty before a restore, and after a prune). */
  base: AcceptedOp[];
  /** The floor of the current epoch (after a prune) as the database would hold it. */
  floor: LogFloor | null;
  /** `n` work-order creates by the admin in one push; returns their op ids (all accepted). */
  pushWo(n?: number): Promise<string[]>;
  /** An update of an existing work order by the admin (accepted). */
  pushUpdate(workOrderId: string): Promise<string>;
  /** One work order create the engine refuses (a rejected entry in the log). */
  pushRejected(): Promise<string>;
  /** The id of a work order created by `pushWo` (the last one). */
  lastWo: string | null;
  /** Runs `fn` as `holdSideEffects` does: the followers muted, then unmuted and nudged. */
  hold<T>(fn: () => Promise<T>): Promise<T>;
  /** Re-commits ops through `/sync/recover` (quiet): the outbox of a phone. */
  recoverOutbox(ops: readonly Op[]): Promise<void>;
  /** A work-order create signed but not pushed (a phone's outbox entry). */
  signWo(): Promise<Op>;
  /** A new process on the same database: authority rebuilt from the log, new followers, `rebase()`. */
  restart(): Promise<void>;
  /** Retention: drops the log up to `floorSeq` and keeps the states a restart would load. */
  prune(floorSeq: number): Promise<void>;
  snapshot(): Snapshot;
  /** `restore()` of the runtime: a new epoch from `snap`, with the journal replayed (quiet) or not. */
  restore(snap: Snapshot, journal: boolean): Promise<string>;
  close(): void;
}

export async function createFollowWorld(opts: FollowWorldOptions): Promise<FollowWorld> {
  const clock = new testkit.ManualClock(T0);
  const logs = opts.logs ?? [];
  const instanceKey = await generateKeyPair();
  const w = {} as FollowWorld;
  w.clock = clock;
  w.logs = logs;
  w.instanceKey = instanceKey;
  w.paused = false;
  w.base = [];
  w.floor = null;
  w.lastWo = null;
  let generation = 0;

  const hooks = { onAccepted: (op: AcceptedOp) => w.followers?.onAccepted(op) };
  const newAuthority = (chain: Epoch[]): Authority => {
    generation += 1;
    return new Authority(
      testkit.authorityOptions({
        instanceKey,
        clock,
        random: mulberry32(opts.seed + 500 + generation).next,
        epochs: chain,
        writeCheck: testkit.systemWriteCheck,
        hooks,
      }),
    );
  };
  const enrolNodes = async (a: Authority): Promise<void> => {
    for (const node of [w.system, w.tech]) {
      a.setActor(node.actor);
      await a.registerNode({
        node_id: node.node_id,
        actor_id: node.actor.actor_id,
        public_key: node.keys.publicKeyB64,
        revoked: false,
      });
    }
  };
  const newFollowers = (): LogFollowers => {
    const f = new LogFollowers({
      authority: () => w.authority,
      db: () => w.db,
      clock,
      intervalMs: opts.intervalMs ?? 0,
      paused: () => w.paused,
      log: (m) => logs.push(m),
    });
    for (const c of opts.consumers()) f.register(c);
    return f;
  };

  // The stand writes its own setup (org, sites, the admin) with no followers yet, like a server's
  // first start: those ops are history for a consumer that starts afterwards.
  const stand = await testkit.createStand({ seed: opts.seed, clock, systemWrites: true, hooks });
  w.system = stand.system;
  w.tech = await testkit.createTestNode({
    seed: opts.seed + 77,
    actor: testkit.actor(`tech${opts.seed}`, "technician", [SITE_1]),
    clock,
  });
  await testkit.enrol(stand, w.tech);
  w.authority = stand.authority;
  w.chain = [...stand.authority.epochs];
  w.db = await newDb();
  w.followers = newFollowers();
  w.followers.rebase();

  const push = async (node: testkit.TestNode, ops: Op[]): Promise<void> => {
    await w.authority.push(ops, { node_id: node.node_id });
  };
  const woCreate = (node: testkit.TestNode, id: string, n: number): Promise<Op> =>
    node.op("work_order", id, "create", { title: `wo ${n}`, status: "open", site_id: SITE_1 });

  let woCount = 0;
  w.pushWo = async (n = 1) => {
    const ops: Op[] = [];
    for (let i = 0; i < n; i++) {
      woCount += 1;
      const id = w.system.newId();
      w.lastWo = id;
      ops.push(await woCreate(w.system, id, woCount));
    }
    clock.advance(1000);
    await push(w.system, ops);
    return ops.map((o) => o.op_id);
  };
  w.pushUpdate = async (id) => {
    const op = await w.system.op("work_order", id, "update", { title: `edited ${++woCount}` });
    clock.advance(1000);
    await push(w.system, [op]);
    return op.op_id;
  };
  w.pushRejected = async () => {
    // A technician may not change the organization.
    const op = await w.tech.op("org", testkit.ORG_ID, "update", { name: "mine now" });
    clock.advance(1000);
    await push(w.tech, [op]);
    return op.op_id;
  };
  w.signWo = async () => woCreate(w.system, w.system.newId(), ++woCount);
  w.hold = async (fn) => {
    w.followers.mute(true);
    try {
      return await fn();
    } finally {
      w.followers.mute(false);
      w.followers.nudge();
    }
  };
  w.recoverOutbox = async (ops) => {
    await w.authority.recover({ node_id: w.system.node_id, held: [], outbox: [...ops] });
  };

  /** A scratch authority holding the states and counters at `floorSeq`, for a floor row. */
  const floorAt = async (floorSeq: number): Promise<LogFloor> => {
    const scratch = newAuthority(w.chain);
    if (w.floor) scratch.loadFloor(w.floor);
    const tail = w.authority.log.map((e) => e.op).filter((o) => o.server_seq <= floorSeq);
    await scratch.loadLog(w.floor ? tail : [...w.base, ...tail]);
    return {
      seq: floorSeq,
      states: scratch.store.snapshot(),
      counters: Object.fromEntries(scratch.counters),
    };
  };
  w.prune = async (floorSeq) => {
    const next = await floorAt(floorSeq);
    w.authority.pruneLog(floorSeq);
    w.floor = next;
    w.base = [];
  };

  w.restart = async () => {
    const old = w.authority;
    w.followers.stop();
    const fresh = newAuthority(w.chain);
    if (w.floor) fresh.loadFloor(w.floor);
    await fresh.loadLog([...w.base, ...old.log.map((e) => e.op)]);
    await enrolNodes(fresh);
    w.authority = fresh;
    w.followers = newFollowers();
    w.followers.rebase();
  };

  w.snapshot = () => {
    if (w.floor) throw new Error("the harness snapshots a log that was never pruned");
    return {
      epoch: w.authority.epoch,
      seq: w.authority.seq_high,
      chain: w.chain.map((e) => ({ ...e })),
      ops: [...w.base, ...w.authority.log.map((e) => e.op)],
      rows: {
        log_cursor: w.db.all("SELECT * FROM log_cursor") as Row[],
        seen: w.db.all("SELECT * FROM seen") as Row[],
      },
    };
  };

  w.restore = async (snap, journal) => {
    const old = w.authority;
    // `restore()` of the runtime: restoring = true, a follower pass in flight ends, the file swaps.
    w.paused = true;
    await w.followers.idle();
    const held = journal
      ? old.log.filter((e) => e.op.server_seq > snap.seq && e.op.epoch_id === snap.epoch)
      : [];
    w.db.close();
    w.db = await newDb(snap.rows);
    const epoch: Epoch = {
      id: ulid(clock.now()),
      restored_from_epoch: snap.epoch,
      restored_seq: snap.seq,
    };
    w.chain = [...snap.chain, epoch];
    w.base = snap.ops;
    w.floor = null;
    const fresh = newAuthority(w.chain);
    await fresh.loadLog(snap.ops);
    await enrolNodes(fresh);
    w.authority = fresh;
    // The same followers: `build()` ends with `rebase()`; the replay below is quiet.
    w.followers.rebase();
    if (held.length > 0) {
      await fresh.recover({
        node_id: w.system.node_id,
        held: held.map((e) => ({ op: e.op, receipt: e.receipt })),
        outbox: [],
      });
    }
    w.paused = false;
    return epoch.id;
  };

  w.close = () => {
    w.followers.stop();
    w.db.close();
  };
  return w;
}
