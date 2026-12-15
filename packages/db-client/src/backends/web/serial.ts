// The request discipline of the SQLite worker (contracts §125.2), kept apart from wa-sqlite so a
// unit test can run it on a plain SQLite connection.
//
// One request at a time: while the VFS waits for the database's Web Lock the next message must not
// run in the middle of another request's transaction. And a long request yields to the event loop
// now and then: a `BroadcastChannel` message asking this worker to let go of the lock, or the
// page's `terminate()`, is served within about `YIELD_EVERY_MS` instead of after the whole batch
// (a worker busy in one chain of awaits kept the lock for 2 s after `terminate()` in Chromium).

import type { SqlParams } from "../../types.ts";
import type { WorkerResponse } from "./protocol.ts";

/** How long a request may run before it gives the event loop a turn. */
export const YIELD_EVERY_MS = 20;

/**
 * Lets the event loop run. A `MessageChannel` message, not a timer: timers are clamped to 1–4 ms
 * and throttled, a message is delivered at the next turn. Both ports are closed so nothing stays
 * open.
 */
export function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => {
    const { port1, port2 } = new MessageChannel();
    port1.onmessage = () => {
      port1.close();
      port2.close();
      resolve();
    };
    port2.postMessage(0);
  });
}

export interface YielderOptions {
  everyMs?: number;
  now?: () => number;
  yieldFn?: () => Promise<void>;
}

/** The function to await between steps of a long request: it yields once `everyMs` have passed since the last yield. */
export function createYielder(opts: YielderOptions = {}): () => Promise<void> {
  const everyMs = opts.everyMs ?? YIELD_EVERY_MS;
  const now = opts.now ?? (() => performance.now());
  const yieldFn = opts.yieldFn ?? yieldToEventLoop;
  let last = now();
  return async () => {
    if (now() - last < everyMs) return;
    await yieldFn();
    last = now();
  };
}

/** What a batch needs of the database: statements, one transaction. */
export interface BatchIo {
  exec(sql: string): Promise<unknown>;
  run(sql: string, params: SqlParams | undefined): Promise<unknown>;
}

/**
 * Several statements in one transaction (`BEGIN IMMEDIATE … COMMIT`, `ROLLBACK` when one fails),
 * awaiting `tick` after each. Only safe behind `createRequestQueue`: while it yields, no other
 * request may start.
 */
export async function runBatch(
  io: BatchIo,
  statements: ReadonlyArray<{ sql: string; params?: SqlParams }>,
  tick: () => Promise<void>,
): Promise<void> {
  await io.exec("BEGIN IMMEDIATE");
  try {
    for (const s of statements) {
      await io.run(s.sql, s.params);
      await tick();
    }
    await io.exec("COMMIT");
  } catch (e) {
    await io.exec("ROLLBACK").catch(() => undefined);
    throw e;
  }
}

/**
 * Runs the requests strictly one at a time, in arrival order: each is chained behind the previous
 * one's answer. The returned function takes a request and returns at once. The chain never
 * breaks: a request that fails answers with its error, an answer that cannot be posted (not
 * cloneable) is replaced by an error answer, and the next request still runs.
 */
export function createRequestQueue<Req extends { id: number }>(
  handle: (req: Req) => Promise<unknown>,
  post: (res: WorkerResponse) => void,
  codeOf: (error: unknown) => string | undefined,
): (req: Req) => void {
  let tail: Promise<void> = Promise.resolve();
  return (req) => {
    tail = tail.then(async () => {
      let res: WorkerResponse;
      try {
        res = { id: req.id, ok: true, result: await handle(req) };
      } catch (error) {
        res = {
          id: req.id,
          ok: false,
          error: error instanceof Error ? error.message : String(error),
          code: codeOf(error),
        };
      }
      try {
        post(res);
      } catch (error) {
        try {
          post({
            id: req.id,
            ok: false,
            error: `the answer could not be sent: ${error instanceof Error ? error.message : String(error)}`,
          });
        } catch {
          // the page is gone; nobody is waiting
        }
      }
    });
  };
}
