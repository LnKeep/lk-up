// Meter analytics and PM by meter (contracts §54): the counter's total across resets and
// retracts, the rate over the last 30 days, the forecast, the next due value — as properties
// (fast-check) against small independent models, plus the readers of a meter schedule.

import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  counterTotal,
  counterTotals,
  isMeterSchedule,
  LK_READING_NOTE_PREFIX,
  lkReadingDevice,
  lkReadingNote,
  METER_RATE_WINDOW_DAYS,
  type MeterPoint,
  meterCrossing,
  meterDueAfter,
  meterForecast,
  meterRate,
  pmMeterDue,
  pmMeterPlanOf,
  pmMeterUpcoming,
  pmPlanOf,
  SYSTEM_ACTOR_ID,
} from "../src/index.ts";

const DAY = 86_400_000;
const T0 = Date.UTC(2026, 8, 1, 7, 0, 0);

/** Readings of one counter in time order: gains, resets, retracted copies. */
const arbSteps = fc.array(
  fc.record({
    gapMin: fc.integer({ min: 1, max: 3 * 24 * 60 }),
    gain: fc.integer({ min: 0, max: 500 }),
    reset: fc.integer({ min: 0, max: 99 }).map((n) => n < 15),
    resetValue: fc.integer({ min: 0, max: 80 }),
    retracted: fc.integer({ min: 0, max: 99 }).map((n) => n < 10),
  }),
  { minLength: 1, maxLength: 40 },
);

interface Built {
  readings: MeterPoint[];
  /** The model's total after each live reading. */
  totals: number[];
}

interface Step {
  gapMin: number;
  gain: number;
  reset: boolean;
  resetValue: number;
  retracted: boolean;
}

/** The readings of a counter that starts at `start`, and the model's running total. */
function build(start: number, steps: readonly Step[]): Built {
  const readings: MeterPoint[] = [];
  const totals: number[] = [];
  let t = T0;
  let raw = start;
  let total: number | null = null;
  for (const [i, s] of steps.entries()) {
    t += s.gapMin * 60_000;
    if (s.retracted) {
      // a reading that was retracted: any value, it counts for nothing
      readings.push({ id: `x${i}`, value: raw + 1_000_000, read_at: t, retracted: true });
      continue;
    }
    const reset = total !== null && s.reset;
    raw = reset ? s.resetValue : total === null ? raw : raw + s.gain;
    const next: number = total === null ? raw : total + (reset ? s.resetValue : s.gain);
    total = next;
    readings.push({ id: `r${String(i).padStart(3, "0")}`, value: raw, read_at: t, reset });
    totals.push(next);
  }
  return { readings, totals };
}

function shuffled<T>(items: readonly T[], seed: number): T[] {
  const out = [...items];
  let s = seed;
  for (let i = out.length - 1; i > 0; i -= 1) {
    s = (s * 1103515245 + 12345) % 2 ** 31;
    const j = s % (i + 1);
    [out[i], out[j]] = [out[j] as T, out[i] as T];
  }
  return out;
}

describe("the counter's total (contracts §54)", () => {
  it("property: the total follows the model across resets, ignores retracted readings and the order of arrival, and never goes down", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: -50, max: 100_000 }),
        arbSteps,
        fc.integer({ min: 1, max: 1_000_000 }),
        (start, steps, seed) => {
          const { readings, totals } = build(start, steps);
          const got = counterTotals(readings);
          expect(got.map((r) => r.total)).toEqual(totals);
          expect(counterTotal(readings)).toBe(totals.at(-1) ?? null);
          // the order of arrival does not matter
          expect(counterTotals(shuffled(readings, seed)).map((r) => r.total)).toEqual(totals);
          expect(meterRate(shuffled(readings, seed))).toBe(meterRate(readings));
          // retracted readings count for nothing
          const live = readings.filter((r) => !r.retracted);
          expect(counterTotal(live)).toBe(counterTotal(readings));
          // monotone along the readings
          for (let i = 1; i < got.length; i += 1) {
            expect(got[i]?.total).toBeGreaterThanOrEqual(got[i - 1]?.total ?? 0);
          }
        },
      ),
      { numRuns: 200 },
    );
  });

  it("a reset adds to the total reached at the reset; a counter that went down without one is read as a reset; decimals do not drift", () => {
    const r = (id: string, value: number, day: number, reset = false): MeterPoint => ({
      id,
      value,
      read_at: T0 + day * DAY,
      reset,
    });
    expect(counterTotal([])).toBeNull();
    expect(
      counterTotal([r("a", 1000, 0), r("b", 1100, 1), r("c", 5, 2, true), r("d", 30, 3)]),
    ).toBe(1130);
    // a reset whose reading is below zero gains nothing at the reset itself
    expect(counterTotal([r("a", 100, 0), r("b", -5, 1, true), r("c", 10, 2)])).toBe(115);
    // 100 → 40 without a reset (the reset between was retracted): 40 is gained from zero
    expect(counterTotal([r("a", 100, 0), r("b", 40, 1), r("c", 60, 2)])).toBe(160);
    const tenths = Array.from({ length: 50 }, (_, i) => r(`t${i}`, 18_420 + i * 16.7, i));
    expect(counterTotal(tenths)).toBe(19_238.3);
    // the same moment: the id decides, whatever the order of arrival
    const same = [r("b", 20, 0), r("a", 10, 0)];
    expect(counterTotals(same).map((x) => x.id)).toEqual(["a", "b"]);
  });
});

describe("the rate and the forecast (contracts §54)", () => {
  it("property: a counter gaining a steady amount per day has that rate; the forecast lands on the day the model reaches the value", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 400 }),
        fc.integer({ min: 2, max: 60 }),
        fc.integer({ min: 0, max: 50_000 }),
        fc.integer({ min: 1, max: 2_000 }),
        (perDay, days, start, ahead) => {
          const readings = Array.from({ length: days }, (_, i) => ({
            id: `r${String(i).padStart(3, "0")}`,
            value: start + perDay * i,
            read_at: T0 + i * DAY,
          }));
          expect(meterRate(readings)).toBeCloseTo(perDay, 9);
          const last = readings.at(-1) as MeterPoint;
          const target = last.value + ahead;
          const forecast = meterForecast(readings, target);
          expect(forecast).not.toBeNull();
          expect(Math.abs((forecast ?? 0) - (last.read_at + (ahead / perDay) * DAY))).toBeLessThan(
            2,
          );
          // a value already reached is forecast at or before the latest reading
          expect(meterForecast(readings, last.value)).toBe(last.read_at);
          expect(meterForecast(readings, start) ?? 0).toBeLessThanOrEqual(last.read_at);
        },
      ),
      { numRuns: 150 },
    );
  });

  it("property: only the last 30 days count; readings older than that change nothing", () => {
    fc.assert(
      fc.property(
        fc.array(fc.integer({ min: 0, max: 1000 }), { minLength: 1, maxLength: 20 }),
        fc.array(fc.integer({ min: 0, max: 200 }), { minLength: 2, maxLength: 20 }),
        (oldGains, recentGains) => {
          const old: MeterPoint[] = [];
          let v = 0;
          oldGains.forEach((g, i) => {
            v += g;
            old.push({ id: `o${i}`, value: v, read_at: T0 + i * 3_600_000 });
          });
          const from = T0 + 100 * DAY;
          const recent: MeterPoint[] = [];
          recentGains.forEach((g, i) => {
            v += g;
            recent.push({ id: `n${i}`, value: v, read_at: from + i * DAY });
          });
          expect(meterRate([...old, ...recent])).toBe(meterRate(recent));
        },
      ),
    );
    expect(METER_RATE_WINDOW_DAYS).toBe(30);
  });

  it("not enough readings: one reading, or readings less than a day apart; a counter that stands still has no forecast", () => {
    const one = [{ id: "a", value: 10, read_at: T0 }];
    expect(meterRate(one)).toBeNull();
    expect(meterForecast(one, 20)).toBeNull();
    const close = [
      { id: "a", value: 10, read_at: T0 },
      { id: "b", value: 30, read_at: T0 + DAY - 1 },
    ];
    expect(meterRate(close)).toBeNull();
    const still = [
      { id: "a", value: 10, read_at: T0 },
      { id: "b", value: 10, read_at: T0 + 2 * DAY },
    ];
    expect(meterRate(still)).toBe(0);
    expect(meterForecast(still, 20)).toBeNull();
  });
});

describe("the next due value (contracts §54, decision 5 of Part X)", () => {
  it("property: whole intervals after the due value, the first above the total — one step however far the total jumped", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: -1000, max: 100_000 }),
        fc.integer({ min: 1, max: 5_000 }),
        fc.integer({ min: 0, max: 200_000 }),
        (due, interval, total) => {
          const next = meterDueAfter(due, interval, total);
          const k = (next - due) / interval;
          expect(Number.isInteger(k)).toBe(true);
          expect(k).toBeGreaterThanOrEqual(1);
          expect(next).toBeGreaterThan(total);
          if (k > 1) expect(next - interval).toBeLessThanOrEqual(total);
        },
      ),
      { numRuns: 300 },
    );
    expect(meterDueAfter(100, 100, 120)).toBe(200);
    expect(meterDueAfter(100, 100, 355)).toBe(400);
    expect(meterDueAfter(100, 100, 400)).toBe(500);
    expect(meterDueAfter(100, 100, 50)).toBe(200);
    expect(meterDueAfter(0.1, 0.1, 0.25)).toBe(0.3);
  });

  it("the crossing is the first reading at which the total reaches the threshold", () => {
    const totals = counterTotals([
      { id: "a", value: 60, read_at: T0 },
      { id: "b", value: 120, read_at: T0 + DAY },
      { id: "c", value: 130, read_at: T0 + 2 * DAY },
    ]);
    expect(meterCrossing(totals, 100)?.id).toBe("b");
    expect(meterCrossing(totals, 60)?.id).toBe("a");
    expect(meterCrossing(totals, 131)).toBeUndefined();
  });
});

describe("a meter schedule's fields (contracts §54)", () => {
  const fields = {
    mode: "meter",
    meter_id: "01JMETER000000000000000000",
    meter_interval: 250,
    meter_due: 12_500,
    meter_lead: 25,
    interval_count: 1,
    interval_unit: "year",
    start_at: T0,
    last_work_order_id: "01JWO00000000000000000000A",
  };

  it("reads the trigger; the calendar ignores a meter schedule", () => {
    expect(isMeterSchedule(fields)).toBe(true);
    expect(pmMeterPlanOf(fields)).toEqual({
      meter_id: fields.meter_id,
      interval: 250,
      due: 12_500,
      lead: 25,
      active: true,
      last_work_order_id: fields.last_work_order_id,
    });
    expect(pmPlanOf(fields)).toBeNull();
    expect(pmMeterPlanOf({ ...fields, mode: "fixed" })).toBeNull();
    expect(pmMeterPlanOf({ ...fields, meter_interval: 0 })).toBeNull();
    expect(pmMeterPlanOf({ ...fields, meter_id: null })).toBeNull();
    expect(pmMeterPlanOf({ ...fields, meter_lead: undefined })?.lead).toBe(0);
    expect(pmMeterPlanOf({ ...fields, active: false })?.active).toBe(false);
  });

  it("the due value: meter_due, else the total + the interval; the preview steps by the interval", () => {
    const plan = pmMeterPlanOf(fields);
    if (!plan) throw new Error("no plan");
    expect(pmMeterDue(plan, 9_000)).toBe(12_500);
    const open = { ...plan, due: null };
    expect(pmMeterDue(open, 12_400)).toBe(12_650);
    expect(pmMeterDue(open, null)).toBeNull();
    expect(pmMeterUpcoming(12_500, 250, 3)).toEqual([12_500, 12_750, 13_000]);
  });
});

describe("a reading from a LineKeeper On device (contracts §195)", () => {
  it("the note names the device; a person's reading is no device's, whatever its note", () => {
    expect(lkReadingNote("Hall Pi")).toBe("From LineKeeper device Hall Pi");
    expect(LK_READING_NOTE_PREFIX).toBe("From LineKeeper device ");
    expect(lkReadingDevice(SYSTEM_ACTOR_ID, "From LineKeeper device Hall Pi")).toEqual({
      name: "Hall Pi",
    });
    // no device's note (written before the note named it, or a note of nothing): no device
    expect(lkReadingDevice(SYSTEM_ACTOR_ID, null)).toBeNull();
    expect(lkReadingDevice(SYSTEM_ACTOR_ID, "From LineKeeper device   ")).toBeNull();
    expect(lkReadingDevice(SYSTEM_ACTOR_ID, "typed by hand")).toBeNull();
    expect(
      lkReadingDevice("01JZZZZZZZZZZZZZZZZZZZZZZZ", "From LineKeeper device Hall Pi"),
    ).toBeNull();
    expect(lkReadingDevice(null, null)).toBeNull();
  });

  it("any one-line name comes back as written", () => {
    fc.assert(
      fc.property(
        fc
          .string({ minLength: 1, maxLength: 80 })
          .map((x) => x.replace(/\s+/g, " ").trim())
          .filter((x) => x !== ""),
        (name) => {
          expect(lkReadingDevice(SYSTEM_ACTOR_ID, lkReadingNote(name))).toEqual({ name });
        },
      ),
    );
  });
});
