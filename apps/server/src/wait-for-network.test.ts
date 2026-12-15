import { describe, expect, it } from "vitest";
import { waitForLanAddress } from "./wait-for-network.ts";

/** A fake clock: `sleep` only moves `now`, nothing waits for real. */
function fakeClock(): {
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  sleeps: number[];
} {
  let t = 1_000_000;
  const sleeps: number[] = [];
  return {
    now: () => t,
    sleep: async (ms) => {
      sleeps.push(ms);
      t += ms;
    },
    sleeps,
  };
}

/** A reader that answers from `script` call by call and repeats the last answer. */
function scripted(script: string[][]): { read: () => string[]; calls: () => number } {
  let calls = 0;
  return {
    read: () => {
      const answer = script[Math.min(calls, script.length - 1)] ?? [];
      calls += 1;
      return answer;
    },
    calls: () => calls,
  };
}

describe("waitForLanAddress (contracts §133)", () => {
  it("returns at once, silently, when an address is already there", async () => {
    const clock = fakeClock();
    const reader = scripted([["192.168.1.20"]]);
    const logs: string[] = [];
    const out = await waitForLanAddress({
      seconds: 60,
      read: reader.read,
      sleep: clock.sleep,
      now: clock.now,
      log: (m) => logs.push(m),
    });
    expect(out).toEqual(["192.168.1.20"]);
    expect(reader.calls()).toBe(1);
    expect(clock.sleeps).toEqual([]);
    expect(logs).toEqual([]);
  });

  it("finds an address on the third poll and says so", async () => {
    const clock = fakeClock();
    const reader = scripted([[], [], [], ["10.0.0.7", "192.168.1.20"]]);
    const logs: string[] = [];
    const out = await waitForLanAddress({
      seconds: 60,
      read: reader.read,
      sleep: clock.sleep,
      now: clock.now,
      log: (m) => logs.push(m),
    });
    expect(out).toEqual(["10.0.0.7", "192.168.1.20"]);
    // The first read plus three polls, 500 ms apart.
    expect(reader.calls()).toBe(4);
    expect(clock.sleeps).toEqual([500, 500, 500]);
    expect(logs).toEqual([
      "waiting up to 60 s for a network address…",
      "network address found after 1.5 s",
    ]);
  });

  it("times out, returns the empty list and logs it", async () => {
    const clock = fakeClock();
    const reader = scripted([[]]);
    const logs: string[] = [];
    const out = await waitForLanAddress({
      seconds: 2,
      read: reader.read,
      sleep: clock.sleep,
      now: clock.now,
      log: (m) => logs.push(m),
    });
    expect(out).toEqual([]);
    // 2 s in 500 ms steps = four sleeps, so the first read plus four polls.
    expect(clock.sleeps).toEqual([500, 500, 500, 500]);
    expect(reader.calls()).toBe(5);
    expect(logs).toEqual([
      "waiting up to 2 s for a network address…",
      "no network address after 2 s, starting with what exists",
    ]);
  });

  it("does not sleep past the limit when it is not a multiple of 500 ms", async () => {
    const clock = fakeClock();
    const out = await waitForLanAddress({
      seconds: 0.75,
      read: () => [],
      sleep: clock.sleep,
      now: clock.now,
      log: () => {},
    });
    expect(out).toEqual([]);
    expect(clock.sleeps).toEqual([500, 250]);
  });

  it("ignores link-local addresses (an adapter that has no DHCP answer yet)", async () => {
    const clock = fakeClock();
    const reader = scripted([["169.254.31.7"], ["169.254.31.7"], ["169.254.31.7", "192.168.1.20"]]);
    const logs: string[] = [];
    const out = await waitForLanAddress({
      seconds: 60,
      read: reader.read,
      sleep: clock.sleep,
      now: clock.now,
      log: (m) => logs.push(m),
    });
    expect(out).toEqual(["169.254.31.7", "192.168.1.20"]);
    expect(reader.calls()).toBe(3);
    expect(logs).toEqual([
      "waiting up to 60 s for a network address…",
      "network address found after 1.0 s",
    ]);
  });

  it("times out when only a link-local address ever shows up", async () => {
    const clock = fakeClock();
    const logs: string[] = [];
    const out = await waitForLanAddress({
      seconds: 1,
      read: () => ["169.254.31.7"],
      sleep: clock.sleep,
      now: clock.now,
      log: (m) => logs.push(m),
    });
    expect(out).toEqual(["169.254.31.7"]);
    expect(logs.at(-1)).toBe("no network address after 1 s, starting with what exists");
  });

  it("with seconds = 0 reads once and never polls or logs", async () => {
    const clock = fakeClock();
    const reader = scripted([[]]);
    const logs: string[] = [];
    const out = await waitForLanAddress({
      seconds: 0,
      read: reader.read,
      sleep: clock.sleep,
      now: clock.now,
      log: (m) => logs.push(m),
    });
    expect(out).toEqual([]);
    expect(reader.calls()).toBe(1);
    expect(clock.sleeps).toEqual([]);
    expect(logs).toEqual([]);
  });
});
