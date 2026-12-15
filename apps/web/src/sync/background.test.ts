// startBackgroundSync against a fake plugin (contracts §13): the event found at start, the event
// that arrives later, the budget timeout, failures, coalescing, pending reports and stop().

import type { BackgroundSyncEvent } from "@lkup/mobile";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  type BackgroundSyncPlugin,
  notifyRoundListeners,
  startBackgroundSync,
} from "./background.ts";

class FakePlugin implements BackgroundSyncPlugin {
  calls: string[] = [];
  counts: number[] = [];
  pendingEvent: BackgroundSyncEvent | null = null;
  readonly listeners = new Set<(event: BackgroundSyncEvent) => void>();

  async schedule(): Promise<void> {
    this.calls.push("schedule");
  }

  async cancel(): Promise<void> {
    this.calls.push("cancel");
  }

  async complete({ ok }: { ok: boolean }): Promise<void> {
    this.calls.push(`complete:${ok}`);
  }

  async setPending({ count }: { count: number }): Promise<void> {
    this.counts.push(count);
  }

  async getPending(): Promise<{ event: BackgroundSyncEvent | null }> {
    return { event: this.pendingEvent };
  }

  async addListener(
    _eventName: "backgroundSync",
    listener: (event: BackgroundSyncEvent) => void,
  ): Promise<{ remove(): Promise<void> }> {
    this.listeners.add(listener);
    return {
      remove: async () => {
        this.listeners.delete(listener);
      },
    };
  }

  fire(event: BackgroundSyncEvent): void {
    for (const l of this.listeners) l(event);
  }
}

/** A `syncNow` whose outcome the test decides. */
function controlledRound() {
  let resolve: () => void = () => {};
  let reject: (e: unknown) => void = () => {};
  const calls = { n: 0 };
  const syncNow = vi.fn(() => {
    calls.n += 1;
    return new Promise<void>((res, rej) => {
      resolve = res;
      reject = rej;
    });
  });
  return { syncNow, calls, finish: () => resolve(), fail: (e: unknown) => reject(e) };
}

const flush = async () => {
  for (let i = 0; i < 5; i++) await Promise.resolve();
  await vi.advanceTimersByTimeAsync(0);
};

const REFRESH: BackgroundSyncEvent = { reason: "refresh", budget_ms: 30_000 };

describe("startBackgroundSync", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("schedules at start and reports the initial pending count", async () => {
    const plugin = new FakePlugin();
    const stop = startBackgroundSync({
      syncNow: async () => undefined,
      pendingCount: () => 2,
      plugin,
    });
    await flush();
    expect(plugin.calls).toEqual(["schedule"]);
    expect(plugin.counts).toEqual([2]);
    expect(plugin.listeners.size).toBe(1);
    stop();
  });

  it("runs the event found pending at start and completes with ok", async () => {
    const plugin = new FakePlugin();
    plugin.pendingEvent = REFRESH;
    const round = controlledRound();
    const stop = startBackgroundSync({ syncNow: round.syncNow, pendingCount: () => 0, plugin });
    await flush();
    expect(round.calls.n).toBe(1);
    expect(plugin.calls).toEqual(["schedule"]);
    round.finish();
    await flush();
    expect(plugin.calls).toEqual(["schedule", "complete:true", "schedule"]);
    stop();
  });

  it("runs a round for an event that arrives later", async () => {
    const plugin = new FakePlugin();
    const round = controlledRound();
    const stop = startBackgroundSync({ syncNow: round.syncNow, pendingCount: () => 0, plugin });
    await flush();
    expect(round.calls.n).toBe(0);
    plugin.fire({ reason: "processing", budget_ms: 540_000 });
    await flush();
    expect(round.calls.n).toBe(1);
    round.finish();
    await flush();
    expect(plugin.calls).toEqual(["schedule", "complete:true", "schedule"]);
    stop();
  });

  it("gives up at budget_ms - 3000 and completes with ok=false", async () => {
    const plugin = new FakePlugin();
    const round = controlledRound();
    const stop = startBackgroundSync({ syncNow: round.syncNow, pendingCount: () => 1, plugin });
    await flush();
    plugin.fire({ reason: "refresh", budget_ms: 10_000 });
    await flush();
    await vi.advanceTimersByTimeAsync(6_999);
    expect(plugin.calls).toEqual(["schedule"]);
    await vi.advanceTimersByTimeAsync(1);
    await flush();
    expect(plugin.calls).toEqual(["schedule", "complete:false", "schedule"]);
    // The late result of the abandoned round changes nothing.
    round.finish();
    await flush();
    expect(plugin.calls).toEqual(["schedule", "complete:false", "schedule"]);
    stop();
  });

  it("falls back to budgetMs when the event carries no usable budget", async () => {
    const plugin = new FakePlugin();
    const round = controlledRound();
    const stop = startBackgroundSync({
      syncNow: round.syncNow,
      pendingCount: () => 0,
      budgetMs: 8_000,
      plugin,
    });
    await flush();
    plugin.fire({ reason: "refresh", budget_ms: 0 });
    await flush();
    await vi.advanceTimersByTimeAsync(4_999);
    expect(plugin.calls).toEqual(["schedule"]);
    await vi.advanceTimersByTimeAsync(1);
    await flush();
    expect(plugin.calls).toEqual(["schedule", "complete:false", "schedule"]);
    stop();
  });

  it("completes with ok=false when the round rejects or syncNow throws", async () => {
    const plugin = new FakePlugin();
    const round = controlledRound();
    const stop = startBackgroundSync({ syncNow: round.syncNow, pendingCount: () => 0, plugin });
    await flush();
    plugin.fire(REFRESH);
    await flush();
    round.fail(new Error("offline"));
    await flush();
    expect(plugin.calls).toEqual(["schedule", "complete:false", "schedule"]);
    stop();

    const throwing = new FakePlugin();
    const stopThrowing = startBackgroundSync({
      syncNow: () => {
        throw new Error("not ready");
      },
      pendingCount: () => 0,
      plugin: throwing,
    });
    await flush();
    throwing.fire(REFRESH);
    await flush();
    expect(throwing.calls).toEqual(["schedule", "complete:false", "schedule"]);
    stopThrowing();
  });

  it("ignores an event that arrives while a round is running", async () => {
    const plugin = new FakePlugin();
    const round = controlledRound();
    const stop = startBackgroundSync({ syncNow: round.syncNow, pendingCount: () => 0, plugin });
    await flush();
    plugin.fire(REFRESH);
    await flush();
    plugin.fire(REFRESH);
    await flush();
    expect(round.calls.n).toBe(1);
    round.finish();
    await flush();
    expect(plugin.calls).toEqual(["schedule", "complete:true", "schedule"]);
    // After the round the next event runs again.
    plugin.fire(REFRESH);
    await flush();
    expect(round.calls.n).toBe(2);
    round.finish();
    await flush();
    expect(plugin.calls).toEqual([
      "schedule",
      "complete:true",
      "schedule",
      "complete:true",
      "schedule",
    ]);
    stop();
  });

  it("reports pending count changes through subscribe, without repeats", async () => {
    const plugin = new FakePlugin();
    let pending = 2;
    const subscribers = new Set<() => void>();
    const stop = startBackgroundSync({
      syncNow: async () => undefined,
      pendingCount: () => pending,
      subscribe: (l) => {
        subscribers.add(l);
        return () => subscribers.delete(l);
      },
      plugin,
    });
    await flush();
    expect(plugin.counts).toEqual([2]);
    for (const l of subscribers) l(); // same count: nothing new
    pending = 3;
    for (const l of subscribers) l();
    pending = 0;
    for (const l of subscribers) l();
    await flush();
    expect(plugin.counts).toEqual([2, 3, 0]);
    stop();
    expect(subscribers.size).toBe(0);
    pending = 5;
    await flush();
    expect(plugin.counts).toEqual([2, 3, 0]);
  });

  it("stop removes the listener, cancels, and lets a round in flight complete without re-scheduling", async () => {
    const plugin = new FakePlugin();
    const round = controlledRound();
    const stop = startBackgroundSync({ syncNow: round.syncNow, pendingCount: () => 1, plugin });
    await flush();
    plugin.fire(REFRESH);
    await flush();
    stop();
    await flush();
    expect(plugin.listeners.size).toBe(0);
    expect(plugin.calls).toEqual(["schedule", "cancel"]);
    round.finish();
    await flush();
    expect(plugin.calls).toEqual(["schedule", "cancel", "complete:true"]);
    // Idempotent, and nothing runs after stop.
    stop();
    plugin.fire(REFRESH);
    await flush();
    expect(round.calls.n).toBe(1);
    expect(plugin.calls).toEqual(["schedule", "cancel", "complete:true"]);
  });

  it("removes a listener that resolves after stop", async () => {
    const plugin = new FakePlugin();
    const stop = startBackgroundSync({
      syncNow: async () => undefined,
      pendingCount: () => 0,
      plugin,
    });
    stop(); // before addListener resolved
    await flush();
    expect(plugin.listeners.size).toBe(0);
    expect(plugin.calls).toEqual(["schedule", "cancel"]);
  });

  it("afterRound hears the outcome before complete, and its failure never holds the task (contracts §139.5)", async () => {
    const plugin = new FakePlugin();
    const round = controlledRound();
    const heard: Array<[string, boolean]> = [];
    const stop = startBackgroundSync({
      syncNow: round.syncNow,
      pendingCount: () => 0,
      plugin,
      afterRound: async (ok) => {
        heard.push(["after", ok]);
        throw new Error("the listener broke");
      },
    });
    await flush();
    plugin.fire(REFRESH);
    await flush();
    round.finish();
    await flush();
    expect(heard).toEqual([["after", true]]);
    expect(plugin.calls.filter((c) => c.startsWith("complete"))).toEqual(["complete:true"]);
    stop();
  });
});

describe("notifyRoundListeners (contracts §176)", () => {
  it("resolves only when every listener has settled, and a failure holds up none", async () => {
    const heard: string[] = [];
    let finish: () => void = () => undefined;
    const slow = (ok: boolean) =>
      new Promise<void>((resolve) => {
        finish = () => {
          heard.push(`slow:${ok}`);
          resolve();
        };
      });
    const broken = async () => {
      throw new Error("rejects");
    };
    const thrown = () => {
      throw new Error("throws");
    };
    const quick = (ok: boolean) => {
      heard.push(`quick:${ok}`);
    };
    let settled = false;
    const done = notifyRoundListeners(new Set([slow, broken, thrown, quick]), true).then(() => {
      settled = true;
    });
    for (let i = 0; i < 5; i++) await Promise.resolve();
    expect(heard).toEqual(["quick:true"]);
    expect(settled).toBe(false);
    finish();
    await done;
    expect(heard).toEqual(["quick:true", "slow:true"]);
    expect(settled).toBe(true);
  });

  it("no listeners: nothing to wait for", async () => {
    await expect(notifyRoundListeners(new Set(), false)).resolves.toBeUndefined();
  });
});
