import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  type ClockSource,
  compareHlc,
  encodeHlc,
  HLC_LENGTH,
  HLC_MAX_DRIFT_MS,
  HlcDriftError,
  HlcParseError,
  HybridClock,
  parseHlc,
} from "./hlc.ts";
import { mulberry32 } from "./prng.ts";
import { ulid } from "./ulid.ts";

const NODE_A = ulid(1, mulberry32(1).next);
const NODE_B = ulid(2, mulberry32(2).next);

/** A test clock that advances only when told to (and may go backwards). */
function manualClock(start = 1_700_000_000_000): ClockSource & { set(ms: number): void } {
  let now = start;
  return {
    now: () => now,
    set(ms) {
      now = ms;
    },
  };
}

const arbParts = fc.record({
  physical: fc.integer({ min: 0, max: 10 ** 13 - 1 }),
  counter: fc.integer({ min: 0, max: 0xffff }),
  node_id: fc.constantFrom(NODE_A, NODE_B),
});

describe("HLC encoding", () => {
  it("is fixed width and round-trips", () => {
    fc.assert(
      fc.property(arbParts, (parts) => {
        const s = encodeHlc(parts);
        expect(s).toHaveLength(HLC_LENGTH);
        expect(parseHlc(s)).toEqual(parts);
      }),
      { numRuns: 300 },
    );
  });

  it("string order equals component order", () => {
    fc.assert(
      fc.property(arbParts, arbParts, (a, b) => {
        const sa = encodeHlc(a);
        const sb = encodeHlc(b);
        const byString = sa < sb ? -1 : sa > sb ? 1 : 0;
        expect(compareHlc(sa, sb)).toBe(byString);
      }),
      { numRuns: 500 },
    );
  });

  it("rejects malformed strings", () => {
    expect(() => parseHlc("not-an-hlc")).toThrow(HlcParseError);
    expect(() => parseHlc(`${"1".repeat(13)}-zzzz-${NODE_A}`)).toThrow(HlcParseError);
  });
});

describe("HybridClock", () => {
  it("send() is strictly increasing even when the wall clock stalls or goes backwards", () => {
    fc.assert(
      fc.property(fc.array(fc.integer({ min: -5000, max: 5000 }), { maxLength: 200 }), (deltas) => {
        const clock = manualClock();
        const hlc = new HybridClock(NODE_A, clock);
        let prev = hlc.send();
        for (const d of deltas) {
          clock.set(Math.max(0, clock.now() + d));
          const next = hlc.send();
          expect(compareHlc(next, prev)).toBe(1);
          expect(next > prev).toBe(true);
          prev = next;
        }
      }),
      { numRuns: 200 },
    );
  });

  it("receive() respects causality: result is above both the remote and the last local value", () => {
    fc.assert(
      fc.property(
        fc.array(fc.tuple(fc.integer({ min: -2000, max: 2000 }), fc.boolean()), { maxLength: 100 }),
        (steps) => {
          const clockA = manualClock();
          const clockB = manualClock();
          const a = new HybridClock(NODE_A, clockA);
          const b = new HybridClock(NODE_B, clockB);
          let lastA = a.send();
          let lastB = b.send();
          for (const [delta, aSendsToB] of steps) {
            clockA.set(Math.max(0, clockA.now() + delta));
            clockB.set(Math.max(0, clockB.now() - delta));
            if (aSendsToB) {
              const msg = a.send();
              expect(compareHlc(msg, lastA)).toBe(1);
              lastA = msg;
              const got = b.receive(msg);
              expect(compareHlc(got, msg)).toBe(1);
              expect(compareHlc(got, lastB)).toBe(1);
              lastB = got;
            } else {
              const msg = b.send();
              expect(compareHlc(msg, lastB)).toBe(1);
              lastB = msg;
              const got = a.receive(msg);
              expect(compareHlc(got, msg)).toBe(1);
              expect(compareHlc(got, lastA)).toBe(1);
              lastA = got;
            }
          }
        },
      ),
      { numRuns: 200 },
    );
  });

  it("rejects a remote HLC more than one hour ahead", () => {
    const clock = manualClock();
    const local = new HybridClock(NODE_A, clock);
    const farAhead = encodeHlc({
      physical: clock.now() + HLC_MAX_DRIFT_MS + 1,
      counter: 0,
      node_id: NODE_B,
    });
    expect(() => local.receive(farAhead)).toThrow(HlcDriftError);
    const justInside = encodeHlc({
      physical: clock.now() + HLC_MAX_DRIFT_MS,
      counter: 0,
      node_id: NODE_B,
    });
    expect(() => local.receive(justInside)).not.toThrow();
  });

  it("borrows a millisecond when the counter overflows", () => {
    const clock = manualClock(1000);
    const hlc = new HybridClock(NODE_A, clock);
    for (let i = 0; i <= 0xffff; i++) hlc.send();
    const parts = parseHlc(hlc.send());
    expect(parts.physical).toBe(1001);
    expect(parts.counter).toBe(0);
  });
});
