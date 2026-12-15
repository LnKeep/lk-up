// The request discipline of the SQLite worker (contracts §125.2): one request at a time, and a
// batch that yields to the event loop. Run against a real SQLite connection (better-sqlite3).

import { describe, expect, it, vi } from "vitest";
import { nodeSqlite } from "../../node.ts";
import type { AsyncSqlite, SqlParams } from "../../types.ts";
import type { WorkerRequest, WorkerResponse } from "./protocol.ts";
import {
  createRequestQueue,
  createYielder,
  runBatch,
  YIELD_EVERY_MS,
  yieldToEventLoop,
} from "./serial.ts";

/** A worker's `handle`, minus wa-sqlite: `batch` runs the real `runBatch` over one connection. */
function rig(everyMs: number) {
  const sql: AsyncSqlite = nodeSqlite(":memory:");
  const trace: string[] = [];
  const handle = async (req: WorkerRequest): Promise<unknown> => {
    switch (req.kind) {
      case "exec":
        await sql.exec(req.sql);
        return undefined;
      case "all":
        return sql.all(req.sql, req.params);
      case "batch": {
        trace.push(`begin ${req.id}`);
        const tick = createYielder({ everyMs });
        await runBatch(
          {
            exec: (s) => sql.exec(s),
            run: (s, p?: SqlParams) => sql.run(s, p),
          },
          req.statements,
          tick,
        );
        trace.push(`commit ${req.id}`);
        return undefined;
      }
      default:
        throw new Error(`not handled here: ${req.kind}`);
    }
  };
  return { sql, trace, handle };
}

const insert = (n: number) => ({ sql: "INSERT INTO t (n) VALUES (?)", params: [n] as SqlParams });
const batchOf = (id: number, from: number, count: number): WorkerRequest => ({
  id,
  kind: "batch",
  statements: Array.from({ length: count }, (_, i) => insert(from + i)),
});

describe("the worker's request queue", () => {
  it("never runs a request inside another request's transaction, with the yield on", async () => {
    const { sql, trace, handle } = rig(0); // 0: yield after every statement
    await sql.exec("CREATE TABLE t (n INTEGER)");
    const answers: WorkerResponse[] = [];
    const enqueue = createRequestQueue(
      handle,
      (res) => answers.push(res),
      () => undefined,
    );
    // posted back to back, as two callers on the page would
    enqueue(batchOf(1, 0, 5));
    enqueue(batchOf(2, 100, 5));
    enqueue({ id: 3, kind: "all", sql: "SELECT COUNT(*) AS n FROM t", params: [] });
    await vi.waitFor(() => expect(answers).toHaveLength(3));
    expect(answers.map((a) => a.ok)).toEqual([true, true, true]);
    expect(trace).toEqual(["begin 1", "commit 1", "begin 2", "commit 2"]);
    expect(answers[2]).toEqual({ id: 3, ok: true, result: [{ n: 10 }] });
  });

  it("is what keeps them apart: the same two batches without it collide", async () => {
    const { sql, handle } = rig(0);
    await sql.exec("CREATE TABLE t (n INTEGER)");
    const answers: WorkerResponse[] = [];
    // the worker before §125.2: every message runs at once
    const naive = (req: WorkerRequest) => {
      handle(req).then(
        (result) => answers.push({ id: req.id, ok: true, result }),
        (error: unknown) =>
          answers.push({
            id: req.id,
            ok: false,
            error: error instanceof Error ? error.message : "",
          }),
      );
    };
    naive(batchOf(1, 0, 5));
    naive(batchOf(2, 100, 5));
    await vi.waitFor(() => expect(answers).toHaveLength(2));
    const failed = answers.find((a) => !a.ok);
    expect(failed && !failed.ok && failed.error).toMatch(/within a transaction/);
  });

  it("answers in arrival order, a failed request rolls back and does not stop the next", async () => {
    const { sql, handle } = rig(0);
    await sql.exec("CREATE TABLE t (n INTEGER PRIMARY KEY)");
    const answers: WorkerResponse[] = [];
    const enqueue = createRequestQueue(
      handle,
      (res) => answers.push(res),
      () => undefined,
    );
    enqueue({
      id: 1,
      kind: "batch",
      statements: [insert(1), insert(2), insert(2)], // the third breaks the primary key
    });
    enqueue(batchOf(2, 10, 3));
    enqueue({ id: 3, kind: "all", sql: "SELECT n FROM t ORDER BY n", params: [] });
    await vi.waitFor(() => expect(answers).toHaveLength(3));
    expect(answers.map((a) => a.id)).toEqual([1, 2, 3]);
    expect(answers[0]).toMatchObject({ id: 1, ok: false });
    expect(answers[1]).toEqual({ id: 2, ok: true, result: undefined });
    expect(answers[2]).toEqual({ id: 3, ok: true, result: [{ n: 10 }, { n: 11 }, { n: 12 }] });
  });

  it("keeps going when an answer cannot be posted", async () => {
    const answers: WorkerResponse[] = [];
    let first = true;
    const enqueue = createRequestQueue(
      async (req: { id: number }) => req.id,
      (res) => {
        if (first) {
          first = false;
          throw new Error("DataCloneError");
        }
        answers.push(res);
      },
      () => undefined,
    );
    enqueue({ id: 1 });
    enqueue({ id: 2 });
    await vi.waitFor(() => expect(answers).toHaveLength(2));
    expect(answers[0]).toMatchObject({ id: 1, ok: false });
    expect(answers[1]).toEqual({ id: 2, ok: true, result: 2 });
  });

  it("puts the error's code on the answer", async () => {
    const answers: WorkerResponse[] = [];
    const enqueue = createRequestQueue(
      async (_req: { id: number }) => {
        throw Object.assign(new Error("no way"), { code: "no_opfs" });
      },
      (res) => answers.push(res),
      (e) => (e as { code?: string }).code,
    );
    enqueue({ id: 7 });
    await vi.waitFor(() => expect(answers).toHaveLength(1));
    expect(answers[0]).toEqual({ id: 7, ok: false, error: "no way", code: "no_opfs" });
  });
});

describe("the yield inside a batch", () => {
  it("yields once about every 20 ms of running, not after every statement", async () => {
    let clock = 0;
    const yielded: number[] = [];
    const tick = createYielder({
      now: () => clock,
      yieldFn: async () => {
        yielded.push(clock);
      },
    });
    expect(YIELD_EVERY_MS).toBe(20);
    for (let i = 0; i < 20; i++) {
      clock += 7; // a statement takes 7 ms
      await tick();
    }
    // 7·3 = 21 ms ≥ 20 at the 3rd statement, then again from there
    expect(yielded).toEqual([21, 42, 63, 84, 105, 126]);
  });

  it("does not yield in a short batch", async () => {
    const yielded: number[] = [];
    const tick = createYielder({
      now: () => 0,
      yieldFn: async () => {
        yielded.push(0);
      },
    });
    for (let i = 0; i < 100; i++) await tick();
    expect(yielded).toEqual([]);
  });

  it("rolls the transaction back when a statement fails, then the next batch can begin", async () => {
    const sql = nodeSqlite(":memory:");
    await sql.exec("CREATE TABLE t (n INTEGER PRIMARY KEY)");
    const io = {
      exec: (s: string) => sql.exec(s),
      run: (s: string, p?: SqlParams) => sql.run(s, p),
    };
    const tick = createYielder({ everyMs: 0 });
    await expect(runBatch(io, [insert(1), insert(1)], tick)).rejects.toThrow(/UNIQUE/);
    expect(await sql.all("SELECT n FROM t")).toEqual([]);
    await runBatch(io, [insert(1), insert(2)], tick);
    expect(await sql.all("SELECT n FROM t ORDER BY n")).toEqual([{ n: 1 }, { n: 2 }]);
  });

  it("hands the thread back through a MessageChannel, after the microtasks", async () => {
    const order: string[] = [];
    const yielded = yieldToEventLoop().then(() => order.push("yield"));
    queueMicrotask(() => order.push("microtask"));
    await yielded;
    expect(order).toEqual(["microtask", "yield"]);
  });
});
