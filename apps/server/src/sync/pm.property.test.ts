// Property tests of the PM generator (contracts §24; CLAUDE.md: the sync engine has property
// tests) over an in-memory authority on the real matrix: fixed and floating sequences over years
// in several timezones, month ends, the catch-up after a stop, and idempotency across two runners
// and restarts; meter schedules (contracts §54) over random readings with resets; and nested PM
// (contracts §98): every occurrence alone or inside exactly one absorber's work order. Time is a
// manual clock; "ticks" are runs at random moments.

import {
  absorbedOf,
  floatingNext,
  instantOf,
  leadStart,
  occurrenceAt,
  type PmIntervalUnit,
  type PmMode,
  pmIntervalMs,
  wallOf,
} from "@lkup/schema";
import { Authority, mulberry32, type Op, type PushResult, signOp, testkit } from "@lkup/sync";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { PmGenerator, type PmWrite } from "./pm.ts";

const DAY = 86_400_000;
/** Each property commits hundreds of signed ops; generous on a loaded machine. */
const PROPERTY_TIMEOUT_MS = 60_000;
const { SITE_1, T0 } = testkit;
const ZONES = [
  "UTC",
  "America/Los_Angeles",
  "America/Santiago",
  "Europe/Berlin",
  "Asia/Kolkata",
  "Australia/Lord_Howe",
] as const;
const CHECKLIST = {
  version: 3,
  items: [
    { id: "a", label: "Belt tension", kind: "pass_fail" },
    { id: "b", label: "Notes", kind: "text" },
  ],
};

/** The shortest a calendar step can be, per unit (February for months). */
const MIN_STEP_DAYS: Record<PmIntervalUnit, number> = { day: 1, week: 7, month: 28, year: 365 };

interface World {
  clock: testkit.ManualClock;
  authority: Authority;
  system: testkit.TestNode;
  /** Commits generator writes as the stand's first admin, with the generator's op ids. */
  push(writes: readonly PmWrite[]): Promise<PushResult>;
  /** Signed ops of the stand's first admin (schedules, completions). */
  commit(ops: Op[]): Promise<void>;
  runner(): PmGenerator;
  /** A new authority rebuilt from the log, as a server restart does. */
  restart(): Promise<void>;
}

async function world(seed: number, zone: string): Promise<World> {
  const clock = new testkit.ManualClock(T0);
  const stand = await testkit.createStand({ seed, clock });
  const { system } = stand;
  const w: World = {
    clock,
    authority: stand.authority,
    system,
    async push(writes) {
      const ops: Op[] = [];
      for (const x of writes) {
        ops.push(
          await signOp(
            {
              op_id: x.op_id,
              hlc: system.hlc.send(),
              node_id: system.node_id,
              actor_id: system.actor.actor_id,
              entity: x.entity,
              entity_id: x.entity_id,
              kind: x.kind,
              payload: x.payload,
              schema_v: 1,
            },
            system.keys.privateKey,
          ),
        );
      }
      return w.authority.push(ops, { node_id: system.node_id });
    },
    async commit(ops) {
      await testkit.pushAccepted(w.authority, system, ops);
    },
    runner() {
      return new PmGenerator({
        state: () => w.authority.store,
        push: (x) => w.push(x),
        clock,
        intervalMs: 0,
      });
    },
    async restart() {
      const old = w.authority;
      const fresh = new Authority(
        testkit.authorityOptions({
          instanceKey: old.instanceKey,
          clock,
          random: mulberry32(seed + 7).next,
          epochs: [{ id: old.epoch, restored_from_epoch: null, restored_seq: null }],
        }),
      );
      await fresh.loadLog(old.log.map((e) => e.op));
      fresh.setActor(system.actor);
      await fresh.registerNode({
        node_id: system.node_id,
        actor_id: system.actor.actor_id,
        public_key: system.keys.publicKeyB64,
        revoked: false,
      });
      w.authority = fresh;
    },
  };
  await w.commit([await system.op("site", SITE_1, "update", { timezone: zone })]);
  return w;
}

interface ScheduleSpec {
  mode: PmMode;
  unit: PmIntervalUnit;
  count: number;
  lead: number;
  start: number;
}

async function addSchedule(w: World, spec: ScheduleSpec): Promise<string> {
  const id = w.system.newId();
  await w.commit([
    await w.system.op("pm_schedule", id, "create", {
      site_id: SITE_1,
      title: "Lubrication",
      interval_count: spec.count,
      interval_unit: spec.unit,
      mode: spec.mode,
      start_at: spec.start,
      lead_days: spec.lead,
      checklist: CHECKLIST,
    }),
  ]);
  return id;
}

interface Generated {
  id: string;
  due: number;
  created: number;
  status: string;
  closed_at: number | null;
}

function generatedOf(w: World, scheduleId: string): Generated[] {
  const out: Generated[] = [];
  for (const s of w.authority.store.scan("work_order")) {
    if (s.fields.source_pm_id !== scheduleId) continue;
    out.push({
      id: s.entity_id,
      due: Number(s.fields.due_at),
      created: Number(s.fields.created_at),
      status: String(s.fields.status),
      closed_at: typeof s.fields.closed_at === "number" ? s.fields.closed_at : null,
    });
  }
  return out.sort((a, b) => a.due - b.due);
}

function refusals(w: World): string[] {
  return w.authority.log
    .filter((e) => e.receipt.result.status === "rejected")
    .map((e) => `${e.op.entity} ${e.op.kind}: ${e.receipt.result.reason}`);
}

async function complete(w: World, id: string, at: number): Promise<void> {
  const { system } = w;
  await w.commit([
    await system.op("work_order", id, "update", { status: "in_progress" }),
    await system.op("work_order", id, "update", {
      status: "done",
      closed_at: at,
      closed_by: system.actor.actor_id,
    }),
  ]);
}

const arbFixed = fc
  .record({
    zone: fc.constantFrom(...ZONES),
    unit: fc.constantFrom<PmIntervalUnit>("day", "week", "month", "year"),
    count: fc.integer({ min: 1, max: 3 }),
    lead: fc.integer({ min: 0, max: 10 }),
    startDay: fc.integer({ min: 0, max: 400 }),
    hour: fc.integer({ min: 6, max: 23 }),
  })
  .map((r) => ({ ...r, count: r.unit === "year" ? 1 : r.count }));

/** A start at `hour:00` site time, `day` days after T0's local date. */
function startOf(zone: string, day: number, hour: number): number {
  return instantOf({ ...wallOf(T0 + day * DAY, zone), h: hour, mi: 0, s: 0, ms: 0 }, zone);
}

describe("PM generator properties (contracts §24)", () => {
  it(
    "fixed: a start after the ticks begin and ticks closer than one step — every calendar date gets one work order, on the first tick of its window",
    async () => {
      await fc.assert(
        fc.asyncProperty(
          arbFixed,
          fc.array(fc.double({ min: 0.001, max: 0.999, noNaN: true }), {
            minLength: 15,
            maxLength: 45,
          }),
          fc.integer({ min: 1, max: 1_000_000 }),
          async (r, gaps, seed) => {
            const w = await world(seed, r.zone);
            // The premise: no date is ever missed — the schedule starts after the ticks begin (a
            // start before the first tick is §24's catch-up, the next test and the property after
            // it) and no two ticks are a step apart.
            const start = startOf(r.zone, Math.max(1, r.startDay), r.hour);
            const spec: ScheduleSpec = { mode: "fixed", ...r, start };
            const id = await addSchedule(w, spec);
            const gen = w.runner();
            const step = MIN_STEP_DAYS[r.unit] * r.count * DAY;
            const ticks: number[] = [];
            let t = T0 + 60_000;
            for (const g of gaps) {
              t += Math.max(60_000, Math.floor(g * step));
              ticks.push(t);
              w.clock.set(t);
              await gen.runNow();
            }
            const last = ticks.at(-1) ?? T0;
            const expected: number[] = [];
            for (let n = 0; ; n += 1) {
              const due = occurrenceAt(start, n, r.count, r.unit, r.zone);
              if (leadStart(due, r.lead, r.zone) > last) break;
              expected.push(due);
            }
            const got = generatedOf(w, id);
            expect(got.map((g) => g.due)).toEqual(expected);
            for (const g of got) {
              const opens = leadStart(g.due, r.lead, r.zone);
              expect(g.created).toBe(ticks.find((x) => x >= opens));
            }
            expect(refusals(w)).toEqual([]);
          },
        ),
        { numRuns: 25 },
      );
    },
    PROPERTY_TIMEOUT_MS,
  );

  it(
    "fixed: a start before the first tick — one overdue work order, the dates missed in between skipped, and a date due at this very instant is today's work",
    async () => {
      // The RP gate's counterexample (fast-check seed -145719506, 2026-09-27): a daily schedule in
      // UTC, lead 0, due 06:00, created after its start; the first tick fell exactly on the second
      // date's due instant and that date got no work order — `pmFixedNext` took the first date
      // strictly after `now`. A date is missed only once its due instant has passed.
      const zone = "UTC";
      const first = startOf(zone, 0, 6); // 06:00 on T0's date, nine hours before T0
      expect(first).toBeLessThan(T0);
      const second = occurrenceAt(first, 1, 1, "day", zone);
      const third = occurrenceAt(first, 2, 1, "day", zone);
      const cases: Array<[offset: number, dues: number[]]> = [
        [-1, [first, second]], // the second date is due in a millisecond: its window is open
        [0, [first, second]], // due right now: today's work
        [1, [first]], // a millisecond past due: missed during the stop, skipped
      ];
      for (const [offset, dues] of cases) {
        const w = await world(1, zone);
        const id = await addSchedule(w, {
          mode: "fixed",
          unit: "day",
          count: 1,
          lead: 0,
          start: first,
        });
        const gen = w.runner();
        const tick = second + offset;
        w.clock.set(tick);
        await gen.runNow();
        const got = generatedOf(w, id);
        expect(
          got.map((g) => g.due),
          `first tick ${offset} ms from the second date`,
        ).toEqual(dues);
        expect(got.map((g) => g.created)).toEqual(dues.map(() => tick));
        expect(w.authority.store.get("pm_schedule", id)?.fields.next_due_at).toBe(third);
        // ticks every 0.001 day, as the counterexample went on: nothing more until the third date
        let t = tick;
        for (let i = 0; i < 15; i += 1) {
          t += Math.floor(0.001 * DAY);
          w.clock.set(t);
          await gen.runNow();
        }
        expect(generatedOf(w, id).map((g) => g.due)).toEqual(dues);
        expect(refusals(w)).toEqual([]);
      }
    },
    PROPERTY_TIMEOUT_MS,
  );

  it(
    "fixed: after a stop, one overdue work order, then the calendar resumes at the first future date",
    async () => {
      await fc.assert(
        fc.asyncProperty(
          arbFixed,
          fc.integer({ min: 2, max: 30 }),
          fc.integer({ min: 3, max: 12 }),
          fc.integer({ min: 1, max: 1_000_000 }),
          async (r, stopSteps, ticksAround, seed) => {
            const w = await world(seed, r.zone);
            const start = startOf(r.zone, r.startDay % 60, r.hour);
            const id = await addSchedule(w, { mode: "fixed", ...r, start });
            const gen = w.runner();
            const step = MIN_STEP_DAYS[r.unit] * r.count * DAY;
            const tick = async (at: number) => {
              w.clock.set(at);
              await gen.runNow();
            };
            let t = Math.max(T0, start - r.lead * DAY) + 60_000;
            for (let i = 0; i < ticksAround; i += 1) {
              await tick(t);
              t += Math.floor(step / 2);
            }
            const before = generatedOf(w, id).map((g) => g.due);
            const lastBefore = t - Math.floor(step / 2);
            // the pending date: the first calendar date without a work order
            let n = before.length;
            const pending = occurrenceAt(start, n, r.count, r.unit, r.zone);
            // a stop longer than the lead and at least two steps
            const stopAt = lastBefore + (r.lead + 2) * DAY + stopSteps * step + 3_600_000;
            await tick(stopAt);
            const atStop = generatedOf(w, id).filter((g) => g.created === stopAt);
            const overdue = atStop.filter((g) => g.due < stopAt);
            expect(overdue.map((g) => g.due)).toEqual([pending]);
            // nothing between the pending date and the stop; the rest are due at the stop or later
            for (const g of atStop) {
              if (g.due !== pending) expect(g.due).toBeGreaterThanOrEqual(stopAt);
            }
            // then ticks resume: every future date gets its work order
            t = stopAt;
            for (let i = 0; i < ticksAround; i += 1) {
              t += Math.floor(step / 2);
              await tick(t);
            }
            const expected = [...before, pending];
            for (n = 0; ; n += 1) {
              const due = occurrenceAt(start, n, r.count, r.unit, r.zone);
              if (due < stopAt) continue;
              if (leadStart(due, r.lead, r.zone) > t) break;
              expected.push(due);
            }
            expect(generatedOf(w, id).map((g) => g.due)).toEqual(expected);
            expect(refusals(w)).toEqual([]);
          },
        ),
        { numRuns: 25 },
      );
    },
    PROPERTY_TIMEOUT_MS,
  );

  it(
    "floating: never two open at once; each next date is the day of completion plus the interval",
    async () => {
      await fc.assert(
        fc.asyncProperty(
          arbFixed,
          fc.array(
            fc.record({
              gap: fc.integer({ min: 60_000, max: 2 * DAY }),
              doneAfter: fc.integer({ min: 0, max: 40 * DAY }),
            }),
            { minLength: 20, maxLength: 60 },
          ),
          fc.integer({ min: 1, max: 1_000_000 }),
          async (r, script, seed) => {
            const w = await world(seed, r.zone);
            const start = startOf(r.zone, r.startDay % 30, r.hour);
            const id = await addSchedule(w, { mode: "floating", ...r, start });
            const gen = w.runner();
            /** When each generated work order gets done (its creation + a scripted delay). */
            const doneAt = new Map<string, number>();
            let t = T0;
            let i = 0;
            for (const s of script) {
              t += s.gap;
              w.clock.set(t);
              for (const g of generatedOf(w, id)) {
                const at = doneAt.get(g.id);
                if (g.status === "open" && at !== undefined && at <= t) await complete(w, g.id, at);
              }
              await gen.runNow();
              const now = generatedOf(w, id);
              expect(now.filter((g) => g.status !== "done").length).toBeLessThanOrEqual(1);
              for (const g of now) {
                if (!doneAt.has(g.id)) {
                  doneAt.set(g.id, g.created + (script[i % script.length]?.doneAfter ?? 0));
                  i += 1;
                }
              }
            }
            const got = generatedOf(w, id);
            expect(got[0]?.due ?? start).toBe(start);
            for (let k = 1; k < got.length; k += 1) {
              const prev = got[k - 1];
              const cur = got[k];
              if (!prev || !cur || prev.closed_at === null) throw new Error("gap in the sequence");
              expect(cur.due).toBe(
                floatingNext(prev.closed_at, start, prev.due, r.count, r.unit, r.zone),
              );
              expect(cur.created).toBeGreaterThanOrEqual(prev.closed_at);
              expect(cur.created).toBeGreaterThanOrEqual(leadStart(cur.due, r.lead, r.zone));
            }
            expect(refusals(w)).toEqual([]);
          },
        ),
        { numRuns: 20 },
      );
    },
    PROPERTY_TIMEOUT_MS,
  );

  it(
    "two runners and restarts commit exactly what one runner does, and nothing is refused",
    async () => {
      await fc.assert(
        fc.asyncProperty(
          arbFixed,
          fc.constantFrom<PmMode>("fixed", "floating"),
          fc.array(
            fc.record({
              gap: fc.integer({ min: 60_000, max: 3 * DAY }),
              restart: fc.boolean(),
              doneAfter: fc.integer({ min: 0, max: 10 * DAY }),
            }),
            { minLength: 10, maxLength: 30 },
          ),
          fc.integer({ min: 1, max: 1_000_000 }),
          async (r, mode, script, seed) => {
            const single = await world(seed, r.zone);
            const double = await world(seed, r.zone);
            const start = startOf(r.zone, r.startDay % 20, r.hour);
            const spec: ScheduleSpec = { ...r, mode, start };
            const id = await addSchedule(single, spec);
            expect(await addSchedule(double, spec)).toBe(id);
            const one = single.runner();
            let pair = [double.runner(), double.runner()];
            let t = T0;
            for (const s of script) {
              t += s.gap;
              for (const w of [single, double]) {
                w.clock.set(t);
                for (const g of generatedOf(w, id)) {
                  if (g.status === "open" && g.created + s.doneAfter <= t) {
                    await complete(w, g.id, g.created + s.doneAfter);
                  }
                }
              }
              await one.runNow();
              if (s.restart) {
                await double.restart();
                pair = [double.runner(), double.runner()];
              }
              await Promise.all(pair.map((g) => g.runNow()));
            }
            const a = generatedOf(single, id);
            const b = generatedOf(double, id);
            expect(b.map((g) => [g.id, g.due])).toEqual(a.map((g) => [g.id, g.due]));
            expect(double.authority.store.get("pm_schedule", id)?.fields.next_due_at).toEqual(
              single.authority.store.get("pm_schedule", id)?.fields.next_due_at,
            );
            const creates = double.authority.log.filter(
              (e) => e.op.entity === "work_order" && e.op.kind === "create",
            );
            expect(creates).toHaveLength(b.length);
            // not a single extra op: every write of the second runner was the first one's, answered
            // as a repeated op id without entering the log
            const accepted = (w: World) =>
              w.authority.log.filter((e) => e.receipt.result.status === "accepted").length;
            expect(accepted(double)).toBe(accepted(single));
            expect(refusals(double)).toEqual([]);
          },
        ),
        { numRuns: 15 },
      );
    },
    PROPERTY_TIMEOUT_MS,
  );
  it(
    "meter: random readings with resets — one work order per threshold the model crosses, never two open at once, under two runners and restarts",
    async () => {
      // Contracts §54, decision 5 of Part X: due when the counter's total reaches
      // `meter_due − meter_lead`; one open work order per schedule; the next due counts from the
      // previous due value (whole intervals until above the total), a jump makes one work order.
      await fc.assert(
        fc.asyncProperty(
          fc.record({
            zone: fc.constantFrom(...ZONES),
            interval: fc.integer({ min: 5, max: 200 }),
            lead: fc.integer({ min: 0, max: 40 }),
            first: fc.integer({ min: 1, max: 400 }),
            start: fc.integer({ min: 0, max: 5_000 }),
          }),
          fc.array(
            fc.record({
              gapMin: fc.integer({ min: 1, max: 3 * 24 * 60 }),
              gain: fc.integer({ min: 0, max: 260 }),
              reset: fc.integer({ min: 0, max: 99 }).map((n) => n < 12),
              resetValue: fc.integer({ min: 0, max: 60 }),
              done: fc.boolean(),
              restart: fc.integer({ min: 0, max: 99 }).map((n) => n < 10),
            }),
            { minLength: 8, maxLength: 35 },
          ),
          fc.integer({ min: 1, max: 1_000_000 }),
          async (r, steps, seed) => {
            const w = await world(seed, r.zone);
            const { system } = w;
            const assetId = system.newId();
            const meterId = system.newId();
            const scheduleId = system.newId();
            await w.commit([
              await system.op("asset", assetId, "create", { site_id: SITE_1, name: "Filler" }),
              await system.op("meter", meterId, "create", {
                site_id: SITE_1,
                asset_id: assetId,
                name: "Run hours",
                unit: "h",
                kind: "counter",
              }),
              await system.op("pm_schedule", scheduleId, "create", {
                site_id: SITE_1,
                asset_id: assetId,
                title: "Gearbox oil",
                interval_count: 1,
                interval_unit: "year",
                start_at: T0,
                mode: "meter",
                meter_id: meterId,
                meter_interval: r.interval,
                meter_due: r.first,
                meter_lead: r.lead,
              }),
            ]);
            let pair = [w.runner(), w.runner()];
            // the model: the counter's raw value, its total, the due value, one open at a time
            let raw = r.start;
            let total: number | null = null;
            let due = r.first;
            let open = false;
            const expected: number[] = [];
            let t = T0;
            for (const step of steps) {
              t += step.gapMin * 60_000;
              w.clock.set(t);
              const current = generatedOf(w, scheduleId).filter((g) => g.status !== "done");
              if (step.done && current[0]) {
                await complete(w, current[0].id, t);
                open = false;
              }
              const reset: boolean = total !== null && step.reset;
              raw = reset ? step.resetValue : total === null ? raw : raw + step.gain;
              total = total === null ? raw : total + (reset ? step.resetValue : step.gain);
              await w.commit([
                await system.op("meter_reading", system.newId(), "append", {
                  site_id: SITE_1,
                  meter_id: meterId,
                  value: raw,
                  read_at: t,
                  reset,
                }),
              ]);
              if (step.restart) {
                await w.restart();
                pair = [w.runner(), w.runner()];
              }
              await Promise.all(pair.map((g) => g.runNow()));
              if (!open && total >= due - r.lead) {
                expected.push(due);
                open = true;
                let next = due + r.interval;
                while (next <= total) next += r.interval;
                due = next;
              }
              const got = generatedOf(w, scheduleId);
              expect(got.filter((g) => g.status !== "done").length).toBeLessThanOrEqual(1);
            }
            const dues = [...w.authority.store.scan("work_order")]
              .filter((s) => s.fields.source_pm_id === scheduleId)
              .sort((a, b) => Number(a.fields.created_at) - Number(b.fields.created_at))
              .map((s) => Number(/^Due at (\S+)/.exec(String(s.fields.description))?.[1]));
            expect(dues).toEqual(expected);
            expect(w.authority.store.get("pm_schedule", scheduleId)?.fields.meter_due).toBe(due);
            expect(refusals(w)).toEqual([]);
          },
        ),
        { numRuns: 20 },
      );
    },
    PROPERTY_TIMEOUT_MS,
  );
});

// ----- nested PM (contracts §98) -----

interface NestedSpec {
  unit: PmIntervalUnit;
  count: number;
  lead: number;
  startDay: number;
  hour: number;
  mode: PmMode;
}

const arbNested: fc.Arbitrary<NestedSpec> = fc.record({
  unit: fc.constantFrom<PmIntervalUnit>("day", "week", "month"),
  count: fc.integer({ min: 1, max: 3 }),
  lead: fc.integer({ min: 0, max: 6 }),
  startDay: fc.integer({ min: 1, max: 20 }),
  hour: fc.integer({ min: 6, max: 23 }),
  mode: fc.constantFrom<PmMode>("fixed", "fixed", "floating"),
});

/** Every `(schedule, due)` the work orders' checklist copies list as absorbed, with the lister. */
function listings(w: World): Array<{ pm_id: string; due: number; by: string }> {
  const out: Array<{ pm_id: string; due: number; by: string }> = [];
  for (const s of w.authority.store.scan("work_order")) {
    for (const r of absorbedOf(s.fields.checklist_snapshot)) {
      for (const due of r.dues)
        out.push({ pm_id: r.pm_id, due, by: String(s.fields.source_pm_id) });
    }
  }
  return out;
}

describe("nested PM properties (contracts §98)", () => {
  it(
    "over random intervals, leads and nesting: every occurrence of a fixed schedule is generated alone or inside exactly one absorber's work order — never both, never lost",
    async () => {
      await fc.assert(
        fc.asyncProperty(
          fc.constantFrom(...ZONES),
          fc.array(arbNested, { minLength: 2, maxLength: 4 }),
          fc.array(fc.boolean(), { minLength: 6, maxLength: 6 }),
          fc.array(fc.double({ min: 0.05, max: 0.9, noNaN: true }), {
            minLength: 60,
            maxLength: 110,
          }),
          fc.integer({ min: 1, max: 1_000_000 }),
          async (zone, specs, edges, gaps, seed) => {
            const w = await world(seed, zone);
            const { system } = w;
            const asset = system.newId();
            await w.commit([
              await system.op("asset", asset, "create", { site_id: SITE_1, name: "Line 1" }),
            ]);
            // the longest first, so each one may absorb those after it that are strictly shorter
            const sorted = [...specs].sort(
              (a, b) => pmIntervalMs(b.count, b.unit) - pmIntervalMs(a.count, a.unit),
            );
            const ids: string[] = [];
            for (const [k, s] of sorted.entries()) {
              const id = system.newId();
              ids.push(id);
              await w.commit([
                await system.op("pm_schedule", id, "create", {
                  site_id: SITE_1,
                  asset_id: asset,
                  title: `PM ${k}`,
                  interval_count: s.count,
                  interval_unit: s.unit,
                  mode: s.mode,
                  start_at: startOf(zone, s.startDay, s.hour),
                  lead_days: s.lead,
                  checklist: CHECKLIST,
                }),
              ]);
            }
            let e = 0;
            for (const [i, a] of sorted.entries()) {
              const absorbs: string[] = [];
              for (const [j, b] of sorted.entries()) {
                if (j <= i) continue;
                const take = edges[e++ % edges.length];
                if (take && pmIntervalMs(b.count, b.unit) < pmIntervalMs(a.count, a.unit)) {
                  absorbs.push(ids[j] as string);
                }
              }
              if (absorbs.length === 0) continue;
              await w.commit([
                await system.op("pm_schedule", ids[i] as string, "update", {
                  absorbs_ids: absorbs,
                }),
              ]);
            }
            const gen = w.runner();
            // ticks well under a day apart (no date is missed, §24's catch-up never starts);
            // every open work order is done as soon as it is due (floating schedules move on)
            let t = T0 + 60_000;
            for (const g of gaps) {
              t += Math.floor(g * DAY);
              w.clock.set(t);
              for (const id of ids) {
                for (const wo of generatedOf(w, id)) {
                  if (wo.status === "open" && wo.due <= t) await complete(w, wo.id, t);
                }
              }
              await gen.runNow();
            }
            expect(refusals(w)).toEqual([]);
            const listed = listings(w);
            for (const [k, s] of sorted.entries()) {
              const id = ids[k] as string;
              const own = generatedOf(w, id).map((g) => g.due);
              const mine = listed.filter((l) => l.pm_id === id);
              // never both, never twice
              expect(new Set(own).size, "own dates once").toBe(own.length);
              for (const l of mine) {
                expect(own, "a listed date has no own work order").not.toContain(l.due);
                expect(
                  mine.filter((m) => m.due === l.due),
                  "listed by one absorber",
                ).toHaveLength(1);
                expect(ids, "listed by a schedule of the plant").toContain(l.by);
                expect(l.by).not.toBe(id);
              }
              if (s.mode !== "fixed") continue;
              // never lost: every calendar date before the one it waits for is accounted for
              const f = w.authority.store.get("pm_schedule", id)?.fields ?? {};
              const waits = typeof f.next_due_at === "number" ? f.next_due_at : Number(f.start_at);
              const start = Number(f.start_at);
              for (let n = 0; ; n += 1) {
                const due = occurrenceAt(start, n, s.count, s.unit, zone);
                if (due >= waits) break;
                const count =
                  own.filter((d) => d === due).length + mine.filter((m) => m.due === due).length;
                expect(count, `PM ${k} date ${new Date(due).toISOString()}`).toBe(1);
              }
            }
          },
        ),
        { numRuns: 15 },
      );
    },
    4 * PROPERTY_TIMEOUT_MS,
  );
});
