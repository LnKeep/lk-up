// @vitest-environment node
// How long a press of «Sync now» stays busy against a server that accepts the connection and never
// answers (contracts §60.3; track TLS4, §126.3 and its as-built note). The real loop (`SyncLoop`), the
// real transport (`HttpSyncTransport`) and the real quiet retry (`withQuietRetry`) on fake timers; the
// loop's own rounds (its 30 s timer, a hint) start at any times.
//
// Two kinds of device: one that has synced (it has an epoch: a round opens with a pull) and one whose
// first sync has not happened yet (no epoch, nothing to send — just paired, or the first sync was cut
// short). The round of the second opened with the bootstrap, whose budget is `SLOW_REQUEST_TIMEOUT_MS`
// (60 s, for the server building the snapshot): a press waited out that minute before the line. It now
// opens with an empty push (`SyncLoop.runRound`), so every round ends at `REQUEST_TIMEOUT_MS` when
// nobody answers, whichever the device.
//
// The press happens with the loop idle — the button is disabled while a round runs. Attempt 1 is then
// a round of its own: one request timeout. The quiet retry pauses `QUIET_RETRY_DELAYS_MS[0]` and tries
// again; attempt 2 queues behind at most ONE round the loop started meanwhile (a second one would be
// queued behind it, and attempt 2 joins that one) and then runs its own round, which ends after the
// 15 s window, so the retries give up:
//
//   worst case = 10 s (attempt 1) + 1 s (the pause) + 10 s (the loop's round) + 10 s (attempt 2) = 31 s
//
// Three request timeouts and the pause — more than `QUIET_RETRY_LONGEST_MS` (the window plus one
// attempt, 25 s), which does not count the loop's own round. `e2e/tests/sync-attention-cards.spec.ts`
// restates these numbers for the line on the Sync page; change them together.

import fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  QUIET_RETRY_DELAYS_MS,
  QUIET_RETRY_WINDOW_MS,
  withQuietRetry,
} from "../lib/quiet-retry.ts";
import { SyncLoop, type SyncNode } from "./loop.ts";
import { HttpSyncTransport, REQUEST_TIMEOUT_MS } from "./transport.ts";

/** Three request timeouts and the first pause: the longest the line can take after the press. */
const WORST_MS = 3 * REQUEST_TIMEOUT_MS + (QUIET_RETRY_DELAYS_MS[0] ?? 0);

/** A device that has synced, with nothing to send: every round is one pull. */
const synced: SyncNode = {
  node_id: "N",
  epoch: "E",
  confirmed_seq: 0,
  cursor: 0,
  pendingOps: () => [],
  applyPushResponse: () => ({ epochChanged: false }),
  applyPull: () => ({ epochChanged: false, applied: true }),
  applyBootstrap: () => ({ epochChanged: false }),
  detectEpochChange: () => null,
  applyRecoverReport: () => undefined,
  clearReplica: () => undefined,
};

/** A device whose first sync has not happened, with nothing to send: every round is a first sync. */
const neverSynced: SyncNode = { ...synced, epoch: null };

type FetchLike = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

/** A server that takes the connection and says nothing: the request ends at its timeout. */
const neverAnswers: FetchLike = () => new Promise<Response>(() => undefined);

/**
 * The same server as Chromium reports it (the trace of the gate run, 04.10): a TLS handshake that
 * never completes fails 30 s after the connection attempt began, and the failure goes to the OLDEST
 * request still waiting for that host — whatever request started that attempt (often a Health poll
 * the app had already given up on at 10 s). So no request ends on its own here: at each time of
 * `failAt` (ms from now) the oldest waiting request fails with `Failed to fetch`; an aborted request
 * stops waiting.
 */
function chromiumSilentServer(failAt: readonly number[]): FetchLike {
  const waiting: Array<(e: unknown) => void> = [];
  for (const t of failAt) {
    setTimeout(() => waiting.shift()?.(new TypeError("Failed to fetch")), t);
  }
  return (_input, init) =>
    new Promise<Response>((_, reject) => {
      waiting.push(reject);
      init?.signal?.addEventListener("abort", () => {
        const i = waiting.indexOf(reject);
        if (i >= 0) waiting.splice(i, 1);
        reject(new DOMException("aborted", "AbortError"));
      });
    });
}

/**
 * Presses «Sync now» on an idle loop and returns how long the retries took to give up. `kicks` are the
 * times (ms from the start) at which the loop starts a round of its own; `pressAfter` is the earliest
 * time of the press — it waits for the loop to be idle, as the disabled button does.
 */
async function pressSyncNow(
  kicks: readonly number[],
  pressAfter: number,
  node: SyncNode = synced,
  fetch: FetchLike = neverAnswers,
): Promise<number> {
  const loop = new SyncLoop({ node, transport: new HttpSyncTransport({ fetch }), timerMs: 0 });
  const start = Date.now();
  const at = () => Date.now() - start;
  const pending = [...kicks].sort((a, b) => a - b);
  const advanceTo = async (target: number): Promise<void> => {
    while (pending.length > 0 && (pending[0] ?? Infinity) <= target) {
      const kick = pending.shift() ?? 0;
      await vi.advanceTimersByTimeAsync(Math.max(0, kick - at()));
      loop.syncNow().catch(() => undefined);
    }
    await vi.advanceTimersByTimeAsync(Math.max(0, target - at()));
  };
  await advanceTo(pressAfter);
  while (loop.state.syncing) await advanceTo(at() + 50);
  const pressed = at();
  let gaveUp = -1;
  withQuietRetry(() => loop.syncNow()).then(
    () => {
      gaveUp = -2;
    },
    () => {
      gaveUp = at();
    },
  );
  await advanceTo(pressed + 10 * REQUEST_TIMEOUT_MS);
  vi.clearAllTimers();
  return gaveUp - pressed;
}

describe("a press of Sync now against a server that never answers", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("restates the constants the e2e spec derives its bound from", () => {
    expect(REQUEST_TIMEOUT_MS).toBe(10_000);
    expect(QUIET_RETRY_DELAYS_MS[0]).toBe(1_000);
    expect(QUIET_RETRY_WINDOW_MS).toBe(15_000);
    expect(WORST_MS).toBe(31_000);
  });

  describe.each([
    ["a device that has synced", synced],
    ["a device whose first sync has not happened", neverSynced],
  ])("%s", (_name, node) => {
    it("alone: two attempts, 10 + 1 + 10 = 21 s", async () => {
      expect(await pressSyncNow([], 0, node)).toBe(21_000);
    });

    it("with a round of the loop's own started during attempt 1: three timeouts, 30 s", async () => {
      expect(await pressSyncNow([5_000], 0, node)).toBe(30_000);
    });

    it("with a round started just before attempt 2: the worst case, 31 s less a millisecond", async () => {
      // attempt 1 ends at 10 s, the pause ends at 11 s; the loop's round starts at 10.999 s
      expect(await pressSyncNow([10_999], 0, node)).toBe(WORST_MS - 1);
    });

    it("a round started after attempt 2 began waits behind it and costs nothing", async () => {
      expect(await pressSyncNow([11_000, 16_000], 0, node)).toBe(21_000);
    });

    it("property: whenever the loop starts its own rounds, the line comes within three timeouts and the first pause", async () => {
      await fc.assert(
        fc.asyncProperty(
          fc.array(fc.integer({ min: 0, max: 90_000 }), { maxLength: 6 }),
          fc.integer({ min: 0, max: 40_000 }),
          async (kicks, pressAfter) => {
            const took = await pressSyncNow(kicks, pressAfter, node);
            expect(took).toBeGreaterThanOrEqual(
              2 * REQUEST_TIMEOUT_MS + (QUIET_RETRY_DELAYS_MS[0] ?? 0),
            );
            expect(took).toBeLessThanOrEqual(WORST_MS);
          },
        ),
        { numRuns: 150 },
      );
    });
  });

  it("the gate run of 04.10 replayed: a device before its first sync, Chromium's failures, the loop's timer — 21.8 s, not 41.8 s", async () => {
    // From the trace (ms after attempt 1's request began): the loop's 30 s timer ticks at +20 (a round
    // queued behind attempt 1); Chromium failed the oldest waiting request at +11 834, +29 822 and
    // +41 840 (connection attempts of Health polls at 154.6 s and 172.6 s and of the loop's own round).
    // Each round was a bootstrap with its 60 s budget, so only those failures ended them: attempt 1
    // (11.8 s), the timer's round (18.0 s) and attempt 2 queued behind it (12.0 s) — the line at 41.8 s.
    // With the empty push first, our 10 s ends attempt 1 and attempt 2.
    const network = chromiumSilentServer([11_834, 29_822, 41_840]);
    expect(await pressSyncNow([20], 0, neverSynced, network)).toBe(21_834);
  });
});
