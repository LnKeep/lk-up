// The OPFS open is retried while the failure is the transient one a quick reload gets (contracts
// §34): the memory fallback at once meant a new node identity under the old session.

import { afterEach, describe, expect, it, vi } from "vitest";
import type { WebSqliteStart } from "./backends/web/client.ts";
import { nodeSqlite } from "./node.ts";
import { isTransientOpfsError, type OpenWaiting, openClientDb, retryTransient } from "./open.ts";

class WorkerLikeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WorkerSqliteError";
  }
}

describe("retryTransient", () => {
  it("tells the access-handle contention from other failures", () => {
    expect(
      isTransientOpfsError(
        new WorkerLikeError(
          "Access Handles cannot be created if there is another open Access Handle or Writable stream associated with the same file.",
        ),
      ),
    ).toBe(true);
    const dom = new Error("locked");
    dom.name = "NoModificationAllowedError";
    expect(isTransientOpfsError(dom)).toBe(true);
    expect(isTransientOpfsError(new WorkerLikeError("NoModificationAllowedError: busy"))).toBe(
      true,
    );
    // what the VFS answers SQLite with after logging the exception above
    expect(isTransientOpfsError(new WorkerLikeError("unable to open database file"))).toBe(true);
    // and what wa-sqlite says when the connection itself could not be opened (no database handle
    // to ask for a message: the name of the call), measured with the files held by another tab
    expect(isTransientOpfsError(new WorkerLikeError("sqlite3_open_v2"))).toBe(true);
    expect(isTransientOpfsError(new WorkerLikeError("database is locked"))).toBe(true);
    expect(
      isTransientOpfsError(new WorkerLikeError("navigator.storage.getDirectory is not available")),
    ).toBe(false);
    expect(isTransientOpfsError("no_opfs")).toBe(false);
  });

  it("retries a transient failure with a growing wait and returns the first success", async () => {
    const waits: number[] = [];
    let calls = 0;
    const value = await retryTransient(
      async () => {
        calls += 1;
        if (calls < 3) throw new WorkerLikeError("Access Handles cannot be created …");
        return "db";
      },
      5,
      100,
      async (ms) => {
        waits.push(ms);
      },
    );
    expect(value).toBe("db");
    expect(calls).toBe(3);
    expect(waits).toEqual([100, 200]);
  });

  it("gives up after the last attempt and never retries another kind of error", async () => {
    let calls = 0;
    await expect(
      retryTransient(
        async () => {
          calls += 1;
          throw new WorkerLikeError("Access Handles cannot be created …");
        },
        3,
        1,
        async () => undefined,
      ),
    ).rejects.toThrow("Access Handles");
    expect(calls).toBe(3);
    calls = 0;
    await expect(
      retryTransient(
        async () => {
          calls += 1;
          throw new WorkerLikeError("disk I/O error");
        },
        3,
        1,
        async () => undefined,
      ),
    ).rejects.toThrow("disk I/O error");
    expect(calls).toBe(1);
  });

  it("takes another rule for what to retry", async () => {
    let calls = 0;
    const value = await retryTransient(
      async () => {
        calls += 1;
        if (calls < 2) throw new WorkerLikeError("disk I/O error");
        return "db";
      },
      3,
      1,
      async () => undefined,
      (e) => !(e instanceof Error && e.message === "no_opfs"),
    );
    expect(value).toBe("db");
    expect(calls).toBe(2);
  });
});

// ----- the open itself (contracts §125.1): a limit per attempt, contention retried, no fallback -----

const BUSY =
  "Access Handles cannot be created if there is another open Access Handle or Writable stream associated with the same file.";

/** What a fake worker does at its n-th start: never answer, fail, or open a real in-memory database. */
type Outcome = "hang" | "ok" | Error;

function rig(plan: (attempt: number, atMs: number) => Outcome) {
  const t0 = Date.now();
  const starts: number[] = [];
  const terminated: number[] = [];
  const openWeb = vi.fn((_name: string): WebSqliteStart => {
    const n = starts.length + 1;
    starts.push(Date.now() - t0);
    const outcome = plan(n, Date.now() - t0);
    const sqlite = Object.assign(nodeSqlite(":memory:"), {
      terminate: () => {
        terminated.push(n);
      },
    });
    const opened =
      outcome === "hang"
        ? new Promise<void>(() => undefined)
        : outcome === "ok"
          ? Promise.resolve()
          : Promise.reject(outcome);
    return { sqlite, opened };
  });
  return { openWeb, starts, terminated };
}

describe("openClientDb on the web backend", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("gives an attempt that never settles a limit, says so, kills its worker and tries again", async () => {
    vi.useFakeTimers();
    const { openWeb, starts, terminated } = rig((n) => (n < 3 ? "hang" : "ok"));
    const waiting: OpenWaiting[] = [];
    const onFallback = vi.fn();
    const done = openClientDb({
      platform: "web",
      openWeb,
      onWaiting: (w) => waiting.push(w),
      onFallback,
    });
    let state: "pending" | "done" = "pending";
    void done.then(() => {
      state = "done";
    });

    await vi.advanceTimersByTimeAsync(3999);
    expect(waiting).toEqual([]);
    await vi.advanceTimersByTimeAsync(1); // 4 s: still opening
    expect(waiting).toEqual([{ attempts: 0, sinceMs: 4000, reason: "slow" }]);
    expect(terminated).toEqual([]);

    await vi.advanceTimersByTimeAsync(1000); // 5 s: the first attempt hit its limit
    expect(terminated).toEqual([1]);
    expect(waiting.at(-1)).toEqual({ attempts: 1, sinceMs: 5000, reason: "open_timeout" });

    await vi.advanceTimersByTimeAsync(250); // the pause, then the second attempt
    expect(starts).toEqual([0, 5250]);
    await vi.advanceTimersByTimeAsync(5000); // 10.25 s: the second one hit its limit too
    expect(terminated).toEqual([1, 2]);
    expect(waiting.at(-1)).toEqual({ attempts: 2, sinceMs: 10250, reason: "open_timeout" });
    expect(state).toBe("pending");

    await vi.advanceTimersByTimeAsync(500); // a pause of 500 ms, the third attempt opens
    const db = await done;
    expect(db.backend).toBe("opfs");
    expect(starts).toEqual([0, 5250, 10750]);
    expect(onFallback).not.toHaveBeenCalled();
  });

  it("retries contention for as long as it lasts and never falls back to memory", async () => {
    vi.useFakeTimers();
    const busy = new WorkerLikeError(BUSY);
    const { openWeb, starts, terminated } = rig((_n, atMs) => (atMs < 6000 ? busy : "ok"));
    const waiting: OpenWaiting[] = [];
    const onFallback = vi.fn();
    const done = openClientDb({
      platform: "web",
      openWeb,
      onWaiting: (w) => waiting.push(w),
      onFallback,
    });
    let state: "pending" | "done" = "pending";
    void done.then(() => {
      state = "done";
    });

    await vi.advanceTimersByTimeAsync(6000);
    expect(state).toBe("pending");
    expect(onFallback).not.toHaveBeenCalled();
    // pauses min(250·k, 1000) ms: 250, 500, 750, 1000, 1000, …
    expect(starts).toEqual([0, 250, 750, 1500, 2500, 3500, 4500, 5500]);
    // quiet for the first 4 s, then once at 4 s and once after each failed attempt
    expect(waiting).toEqual([
      { attempts: 6, sinceMs: 4000, reason: "slow" },
      { attempts: 7, sinceMs: 4500, reason: "busy" },
      { attempts: 8, sinceMs: 5500, reason: "busy" },
    ]);

    await vi.advanceTimersByTimeAsync(1000); // 6.5 s: the files are free
    const db = await done;
    expect(db.backend).toBe("opfs");
    expect(starts.at(-1)).toBe(6500);
    expect(terminated).toEqual([1, 2, 3, 4, 5, 6, 7, 8]); // every failed attempt kills its worker
    expect(onFallback).not.toHaveBeenCalled();
    expect(waiting).toHaveLength(3); // nothing is told once the database is open
  });

  it("keeps waiting on contention far beyond the old five attempts", async () => {
    vi.useFakeTimers();
    // the files held by another tab: the VFS logs the DOMException, SQLite says only this
    const { openWeb, starts } = rig(() => new WorkerLikeError("sqlite3_open_v2"));
    const onFallback = vi.fn();
    const done = openClientDb({ platform: "web", openWeb, onFallback });
    done.catch(() => undefined);
    await vi.advanceTimersByTimeAsync(10 * 60 * 1000);
    expect(starts.length).toBeGreaterThan(500);
    expect(onFallback).not.toHaveBeenCalled();
  });

  it("falls back to memory at once when the browser has no OPFS", async () => {
    vi.useFakeTimers();
    const gone = Object.assign(new Error("navigator.storage.getDirectory is not available"), {
      code: "no_opfs",
    });
    const { openWeb, starts } = rig(() => gone);
    const onFallback = vi.fn();
    const db = await openClientDb({ platform: "web", openWeb, onFallback });
    expect(db.backend).toBe("memory");
    expect(starts).toEqual([0]);
    expect(onFallback).toHaveBeenCalledWith("no_opfs");
  });

  it("gives a failure that is not contention the old patience, then falls back", async () => {
    vi.useFakeTimers();
    const newer = "client database schema 9 is newer than this app supports (2)";
    const { openWeb, starts } = rig(() => new WorkerLikeError(newer));
    const onFallback = vi.fn();
    const done = openClientDb({ platform: "web", openWeb, onFallback });
    await vi.advanceTimersByTimeAsync(10_000);
    const db = await done;
    expect(db.backend).toBe("memory");
    expect(starts).toEqual([0, 250, 750, 1500, 2500]); // five attempts, then memory
    expect(onFallback).toHaveBeenCalledWith(newer);
  });
});
