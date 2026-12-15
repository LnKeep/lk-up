// Main-thread side of the web backend: an `AsyncSqlite` that forwards every call to the worker.

import type { AsyncSqlite, SqlParams } from "../../types.ts";
import type { WorkerCall, WorkerResponse } from "./protocol.ts";

export class WorkerSqliteError extends Error {
  readonly code: string | undefined;
  constructor(message: string, code?: string) {
    super(message);
    this.name = "WorkerSqliteError";
    this.code = code;
  }
}

interface Pending {
  resolve: (value: unknown) => void;
  reject: (reason: unknown) => void;
}

class WorkerSqlite implements AsyncSqlite {
  private readonly worker: Worker;
  private readonly pending = new Map<number, Pending>();
  private nextId = 1;

  constructor(worker: Worker) {
    this.worker = worker;
    worker.addEventListener("message", (event: MessageEvent<WorkerResponse>) => {
      const res = event.data;
      const p = this.pending.get(res.id);
      if (!p) return;
      this.pending.delete(res.id);
      if (res.ok) p.resolve(res.result);
      else p.reject(new WorkerSqliteError(res.error, res.code));
    });
    worker.addEventListener("error", (event: ErrorEvent) => {
      const error = new WorkerSqliteError(event.message || "SQLite worker failed", "worker_error");
      for (const p of this.pending.values()) p.reject(error);
      this.pending.clear();
    });
  }

  request(req: WorkerCall): Promise<unknown> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.worker.postMessage({ ...req, id });
    });
  }

  async exec(sql: string): Promise<void> {
    await this.request({ kind: "exec", sql });
  }

  async run(sql: string, params: SqlParams = []): Promise<void> {
    await this.request({ kind: "run", sql, params });
  }

  async all<T = Record<string, unknown>>(sql: string, params: SqlParams = []): Promise<T[]> {
    return (await this.request({ kind: "all", sql, params })) as T[];
  }

  async batch(statements: ReadonlyArray<{ sql: string; params?: SqlParams }>): Promise<void> {
    await this.request({ kind: "batch", statements });
  }

  async close(): Promise<void> {
    await this.request({ kind: "close" });
    this.worker.terminate();
  }

  /**
   * Kills the worker without a `close` round trip: for an open that failed half way (the worker
   * may hold access handles it will never release by itself), before another attempt.
   */
  terminate(): void {
    const error = new WorkerSqliteError("SQLite worker terminated", "worker_terminated");
    for (const p of this.pending.values()) p.reject(error);
    this.pending.clear();
    this.worker.terminate();
  }
}

/** An `AsyncSqlite` on a worker, which `terminate()` can kill outright. */
export type WorkerAsyncSqlite = AsyncSqlite & { terminate(): void };

/** What `startWorkerSqlite` hands out before the database is open (contracts §125.1). */
export interface WebSqliteStart {
  /** The client; its `terminate()` kills the worker at any moment, also while `opened` is pending. */
  sqlite: WorkerAsyncSqlite;
  /**
   * Settles when the worker answered the `open` request; rejects with `no_opfs` (code) when the
   * origin private file system is not usable. It may never settle: the VFS waits for a Web Lock
   * without a limit, so the caller bounds it and kills the worker (`sqlite.terminate()`), also
   * after a rejection.
   */
  opened: Promise<void>;
}

/** Starts the SQLite worker and asks it to open the database `name` on OPFS. */
export function startWorkerSqlite(name: string): WebSqliteStart {
  const worker = new Worker(new URL("./worker.ts", import.meta.url), { type: "module" });
  const sqlite = new WorkerSqlite(worker);
  return { sqlite, opened: sqlite.request({ kind: "open", name }).then(() => undefined) };
}
