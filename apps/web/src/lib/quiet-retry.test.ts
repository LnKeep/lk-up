// Quiet retries of an asked-for sync (phone test 0.13.0, finding 7), on fake timers: network
// failures wait 1 + 2 + 4 + 8 s before the last one rejects, `online` cuts a wait short, a refusal
// by the server rejects at once, and a cancel stops the attempts.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { REQUEST_TIMEOUT_MS, RequestTimeoutError, SyncError } from "../sync/transport.ts";
import {
  isTransientSyncError,
  QUIET_RETRY_DELAYS_MS,
  QUIET_RETRY_LONGEST_MS,
  QUIET_RETRY_WINDOW_MS,
  QuietRetryAborted,
  withQuietRetry,
} from "./quiet-retry.ts";

const offline = () => new TypeError("Load failed");

/** An attempt that fails `failures` times with `error()`, then answers "ok". */
function flaky(failures: number, error: () => unknown = offline) {
  const at: number[] = [];
  const attempt = vi.fn(async () => {
    at.push(Date.now());
    if (at.length <= failures) throw error();
    return "ok";
  });
  return { attempt, at };
}

describe("withQuietRetry", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("waits out network failures with the back-off and answers when one gets through", async () => {
    const { attempt, at } = flaky(2);
    const done = withQuietRetry(attempt);
    await vi.advanceTimersByTimeAsync(3_000);
    await expect(done).resolves.toBe("ok");
    expect(attempt).toHaveBeenCalledTimes(3);
    expect(at.map((t) => t - (at[0] ?? 0))).toEqual([0, 1_000, 3_000]);
  });

  it("gives up after about 15 s with the last failure", async () => {
    expect(QUIET_RETRY_DELAYS_MS.reduce((a, b) => a + b, 0)).toBe(15_000);
    const { attempt } = flaky(99);
    const done = withQuietRetry(attempt);
    const settled = vi.fn();
    done.then(settled, settled);
    await vi.advanceTimersByTimeAsync(14_999);
    expect(settled).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await expect(done).rejects.toThrow("Load failed");
    expect(attempt).toHaveBeenCalledTimes(QUIET_RETRY_DELAYS_MS.length + 1);
  });

  it("tries again at once when the browser says the network is back", async () => {
    const { attempt, at } = flaky(1);
    const done = withQuietRetry(attempt);
    await vi.advanceTimersByTimeAsync(200);
    expect(attempt).toHaveBeenCalledTimes(1);
    globalThis.dispatchEvent(new Event("online"));
    await expect(done).resolves.toBe("ok");
    expect((at[1] ?? 0) - (at[0] ?? 0)).toBe(200);
  });

  it("a refusal by the server is final: no wait, no second attempt", async () => {
    const { attempt } = flaky(1, () => new SyncError(401, "unauthorized"));
    await expect(withQuietRetry(attempt)).rejects.toMatchObject({ code: "unauthorized" });
    expect(attempt).toHaveBeenCalledTimes(1);
  });

  it("a cancel stops the attempts", async () => {
    const { attempt } = flaky(99);
    const controller = new AbortController();
    const done = withQuietRetry(attempt, { signal: controller.signal });
    const caught = done.catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(500);
    controller.abort();
    expect(await caught).toBeInstanceOf(QuietRetryAborted);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(attempt).toHaveBeenCalledTimes(1);
  });

  it("a server that never answers: no attempt after the 15 s window, the failure at about 21 s", async () => {
    // each attempt waits out the transport's timeout (contracts §60.3)
    const at: number[] = [];
    const attempt = vi.fn(
      () =>
        new Promise<never>((_, reject) => {
          at.push(Date.now());
          setTimeout(() => reject(new RequestTimeoutError(REQUEST_TIMEOUT_MS)), REQUEST_TIMEOUT_MS);
        }),
    );
    const done = withQuietRetry(attempt);
    const settled = vi.fn();
    done.then(settled, settled);
    await vi.advanceTimersByTimeAsync(2 * REQUEST_TIMEOUT_MS + 1_000 - 1);
    expect(settled).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await expect(done).rejects.toBeInstanceOf(RequestTimeoutError);
    // 0 → times out at 10 s, waits 1 s → 11 s → times out at 21 s: past the window, it gives up
    expect(at.map((t) => t - (at[0] ?? 0))).toEqual([0, REQUEST_TIMEOUT_MS + 1_000]);
    expect(QUIET_RETRY_WINDOW_MS).toBe(15_000);
    expect(QUIET_RETRY_LONGEST_MS).toBe(25_000);
  });

  it("a wait never reaches past the window", async () => {
    // fails at once, then the fourth attempt takes 6 s: the wait before the fifth is cut to 2 s
    const at: number[] = [];
    const attempt = vi.fn(async () => {
      at.push(Date.now());
      if (at.length === 4) await new Promise((r) => setTimeout(r, 6_000));
      throw new TypeError("Load failed");
    });
    const done = withQuietRetry(attempt);
    const caught = done.catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(await caught).toBeInstanceOf(TypeError);
    expect(at.map((t) => t - (at[0] ?? 0))).toEqual([0, 1_000, 3_000, 7_000, 15_000]);
  });

  it("network failures and gateways are transient; the server's answers are not", () => {
    expect(isTransientSyncError(new TypeError("Failed to fetch"))).toBe(true);
    expect(isTransientSyncError(new RequestTimeoutError(REQUEST_TIMEOUT_MS))).toBe(true);
    for (const status of [408, 502, 503, 504]) {
      expect(isTransientSyncError(new SyncError(status, `http_${status}`))).toBe(true);
    }
    for (const [status, code] of [
      [401, "unauthorized"],
      [403, "node_forgotten"],
      [426, "client_too_old"],
      [500, "http_500"],
    ] as const) {
      expect(isTransientSyncError(new SyncError(status, code))).toBe(false);
    }
    expect(isTransientSyncError(new Error("boom"))).toBe(false);
  });
});
