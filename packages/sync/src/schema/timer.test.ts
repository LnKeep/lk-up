// The work order timer (contracts §64): the writers (`timerStartWrites`, `timerStopWrites`), the
// authority's rules (`timer_running`, `timer_duplicate`, `timer_in_future`, `timer_not_running`),
// the matrix through the authority (one's own timer; a manager stops anyone's), the client's quiet
// drop of a stop that lost, and a property over random starts, stops and syncs on two offline
// devices of one person plus a manager: never two running timers of a person in the authority's
// state, every run's time logged once, by one stop, summing to its minutes rounded up, and nothing
// in Needs attention but a start refused because another timer of the person ran.

import { runMinutes, TIMER_FUTURE_MAX_MS } from "@lkup/schema";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { ClientNode, LocalWrite } from "../client.ts";
import type { Op } from "../op.ts";
import type { ActorCtx } from "../policy.ts";
import {
  actor,
  createClient,
  createStand,
  createWo,
  SITE_1,
  type Stand,
  syncOnce,
} from "../testkit.ts";
import {
  quietTimerRefusal,
  TIMER_DUPLICATE,
  TIMER_IN_FUTURE,
  TIMER_NOT_RUNNING,
  TIMER_RUN_KEY,
  TIMER_RUNNING,
  type TimerRow,
  timerId,
  timerOf,
  timerStartWrites,
  timerStopWrites,
  timersIn,
} from "./timer.ts";

const ZONE = "America/Los_Angeles";

interface Device {
  client: ClientNode;
  ctx: ActorCtx;
}

interface Plant {
  stand: Stand;
  /** Two devices of one technician, the assignee of both work orders. */
  phone: Device;
  desktop: Device;
  manager: Device;
  wos: [string, string];
}

async function plant(seed: number): Promise<Plant> {
  const stand = await createStand({ seed });
  const tech = actor(`tm${seed}`, "technician", [SITE_1]);
  const boss = actor(`tmb${seed}`, "manager", [SITE_1]);
  // Client seeds far from the stand's own (`seed + 1000` is the system node's).
  const node = (i: number) => 500_000 + seed * 7 + i;
  const phone = { client: await createClient(stand, { seed: node(1), actor: tech }), ctx: tech };
  const desktop = { client: await createClient(stand, { seed: node(2), actor: tech }), ctx: tech };
  const manager = { client: await createClient(stand, { seed: node(3), actor: boss }), ctx: boss };
  const a = await createWo(stand, stand.system, { assignee_id: tech.actor_id });
  const b = await createWo(stand, stand.system, { assignee_id: tech.actor_id });
  const w = { stand, phone, desktop, manager, wos: [a.id, b.id] as [string, string] };
  for (const d of devices(w)) await syncOnce(d.client, stand.authority);
  return w;
}

function devices(w: Plant): Device[] {
  return [w.phone, w.desktop, w.manager];
}

async function writeAll(d: Device, writes: readonly LocalWrite[]): Promise<Op[]> {
  const ops: Op[] = [];
  for (const write of writes) ops.push(await d.client.localWrite(write));
  return ops;
}

/** The person's timer on a work order as the device sees it. */
async function viewOf(d: Device, woId: string, personId: string): Promise<TimerRow | null> {
  return timerOf(d.client.get("work_timer", await timerId(woId, personId)));
}

/** What the web's Stop does on this device. */
async function stop(w: Plant, d: Device, woId: string, personId: string): Promise<boolean> {
  const timer = await viewOf(d, woId, personId);
  if (!timer || timer.started_at === null) return false;
  const writes = timerStopWrites({
    timer,
    stoppedAt: w.stand.clock.now(),
    timeZone: ZONE,
    rateAt: 30,
  });
  await writeAll(d, writes);
  return true;
}

/**
 * What the web's Start timer does: a timer of the person running elsewhere (as the device sees it)
 * is stopped first — the person said yes to "Stop it?" — then this one starts; one batch.
 */
async function start(w: Plant, d: Device, woId: string): Promise<boolean> {
  const personId = d.ctx.actor_id;
  const id = await timerId(woId, personId);
  const existing = timerOf(d.client.get("work_timer", id));
  if (existing?.started_at != null) return false;
  const writes: LocalWrite[] = [];
  for (const t of timersIn(d.client.view().scan("work_timer"))) {
    if (t.person_id === personId && t.started_at !== null && t.id !== id)
      writes.push(
        ...timerStopWrites({
          timer: t,
          stoppedAt: w.stand.clock.now(),
          timeZone: ZONE,
          rateAt: 30,
        }),
      );
  }
  writes.push(
    ...timerStartWrites({
      id,
      existing,
      siteId: SITE_1,
      workOrderId: woId,
      personId,
      now: w.stand.clock.now(),
    }),
  );
  await writeAll(d, writes);
  return true;
}

async function push(w: Plant, d: Device) {
  return syncOnce(d.client, w.stand.authority);
}

function running(w: Plant): TimerRow[] {
  return timersIn(w.stand.authority.store.scan("work_timer")).filter((t) => t.started_at !== null);
}

function accepted(w: Plant): Op[] {
  return w.stand.authority.log
    .filter((e) => e.receipt.result.status === "accepted")
    .map((e) => e.op);
}

describe("the writers", () => {
  const START = Date.UTC(2026, 8, 30, 6, 50); // 23:50 in Los Angeles
  const timer: TimerRow = {
    id: "T",
    site_id: SITE_1,
    work_order_id: "W",
    person_id: "P",
    started_at: START,
  };

  it("a start creates the pair's row the first time and updates it after", () => {
    const args = { id: "T", siteId: SITE_1, workOrderId: "W", personId: "P", now: 5 };
    expect(timerStartWrites({ ...args, existing: null })).toEqual([
      {
        entity: "work_timer",
        entity_id: "T",
        kind: "create",
        payload: { site_id: SITE_1, work_order_id: "W", person_id: "P", started_at: 5 },
      },
    ]);
    expect(timerStartWrites({ ...args, existing: { ...timer, started_at: null } })).toEqual([
      { entity: "work_timer", entity_id: "T", kind: "update", payload: { started_at: 5 } },
    ]);
  });

  it("a stop over midnight writes one entry per site day, then clears the start; all marked with the run", () => {
    const stoppedAt = START + 25 * 60_000 + 1; // 00:15:00.001
    const writes = timerStopWrites({ timer, stoppedAt, timeZone: ZONE, rateAt: 30, note: "x" });
    expect(writes.map((x) => [x.entity, x.kind, x.payload.minutes ?? null])).toEqual([
      ["labor_entry", "append", 10],
      ["labor_entry", "append", 16],
      ["work_timer", "update", null],
    ]);
    for (const x of writes) expect(x.payload[TIMER_RUN_KEY]).toBe(timer.started_at);
    expect(writes[0]?.payload).toMatchObject({ person_id: "P", rate_at: 30, note: "x" });
    expect(writes[2]?.payload.started_at).toBeNull();
    // a stopped timer writes nothing; given days are written as given, a 0 skipped
    expect(
      timerStopWrites({
        timer: { ...timer, started_at: null },
        stoppedAt,
        timeZone: ZONE,
        rateAt: null,
      }),
    ).toEqual([]);
    const given = timerStopWrites({
      timer,
      stoppedAt,
      timeZone: ZONE,
      rateAt: null,
      days: [
        { worked_on: 1, minutes: 0 },
        { worked_on: 2, minutes: 45 },
      ],
    });
    expect(given.map((x) => x.payload.minutes ?? null)).toEqual([45, null]);
  });

  it("drops exactly a stop's refusal for a run gone, and a create a twin device made first", () => {
    const op = (entity: string, kind: Op["kind"], payload: Record<string, unknown>) =>
      ({ entity, kind, payload }) as unknown as Op;
    const marked = { [TIMER_RUN_KEY]: 5 };
    expect(quietTimerRefusal(op("labor_entry", "append", marked), TIMER_NOT_RUNNING)).toBe(true);
    expect(quietTimerRefusal(op("work_timer", "update", marked), "not_found")).toBe(true);
    expect(quietTimerRefusal(op("labor_entry", "append", {}), TIMER_NOT_RUNNING)).toBe(false);
    expect(quietTimerRefusal(op("work_timer", "update", marked), "stale_write: x")).toBe(false);
    expect(quietTimerRefusal(op("work_timer", "create", {}), "already_exists")).toBe(true);
    expect(quietTimerRefusal(op("work_timer", "create", {}), TIMER_RUNNING)).toBe(false);
  });
});

describe("through the authority", () => {
  it("start, stop, one running per person, one row per pair, no start in the future, the stop of a gone run", async () => {
    const w = await plant(11);
    const person = w.phone.ctx.actor_id;
    const [a, b] = w.wos;
    expect(await start(w, w.phone, a)).toBe(true);
    await push(w, w.phone);
    expect(running(w).map((t) => t.work_order_id)).toEqual([a]);
    // the desktop, offline from before, starts the other work order: refused timer_running
    w.stand.clock.advance(60_000);
    expect(await start(w, w.desktop, b)).toBe(true);
    await push(w, w.desktop);
    expect(w.desktop.client.attention().map((i) => i.reason)).toEqual([TIMER_RUNNING]);
    expect(running(w).map((t) => t.work_order_id)).toEqual([a]);
    // a second row for the same pair under another id: timer_duplicate
    const twin = await w.phone.client.localWrite({
      entity: "work_timer",
      kind: "create",
      payload: { site_id: SITE_1, work_order_id: a, person_id: person, started_at: null },
    });
    await push(w, w.phone);
    expect(w.phone.client.attention().map((i) => [i.op.op_id, i.reason])).toEqual([
      [twin.op_id, TIMER_DUPLICATE],
    ]);
    await w.phone.client.discard(twin.op_id);
    // a start far ahead of the op's own clock: timer_in_future
    await push(w, w.manager);
    const id = await timerId(a, person);
    const ahead = await w.phone.client.localWrite({
      entity: "work_timer",
      entity_id: id,
      kind: "update",
      payload: { started_at: w.stand.clock.now() + TIMER_FUTURE_MAX_MS + 1 },
    });
    await push(w, w.phone);
    expect(w.phone.client.attention().find((i) => i.op.op_id === ahead.op_id)?.reason).toBe(
      TIMER_IN_FUTURE,
    );
    await w.phone.client.discard(ahead.op_id);
    // the phone (offline) and the manager both stop the run: one stop counts, the other is dropped
    w.stand.clock.advance(30 * 60_000);
    expect(await stop(w, w.phone, a, person)).toBe(true);
    expect(await stop(w, w.manager, a, person)).toBe(true);
    await push(w, w.manager);
    await push(w, w.phone);
    expect(running(w)).toEqual([]);
    expect(w.phone.client.attention()).toEqual([]);
    expect(w.manager.client.attention()).toEqual([]);
    const entries = [...w.stand.authority.store.scan("labor_entry")];
    expect(entries.map((e) => [e.fields.person_id, e.fields.minutes, e.fields.by])).toEqual([
      [person, 31, w.manager.ctx.actor_id],
    ]);
  });

  it("the matrix: an operator not on the work order may not run a timer; a technician may not stop another's", async () => {
    const w = await plant(12);
    const [a] = w.wos;
    const stand = w.stand;
    const op = actor("tmop12", "operator", [SITE_1]);
    const operator = { client: await createClient(stand, { seed: 900_003, actor: op }), ctx: op };
    await syncOnce(operator.client, stand.authority);
    await writeAll(
      operator,
      timerStartWrites({
        id: await timerId(a, op.actor_id),
        existing: null,
        siteId: SITE_1,
        workOrderId: a,
        personId: op.actor_id,
        now: stand.clock.now(),
      }),
    );
    await push(w, operator);
    expect(operator.client.attention()[0]?.reason).toMatch(
      /^operator may not run a timer on this work order/,
    );
    // the manager's own timer; the technician tries to stop it
    const boss = w.manager.ctx.actor_id;
    expect(await start(w, w.manager, a)).toBe(true);
    await push(w, w.manager);
    await push(w, w.phone);
    expect(await stop(w, w.phone, a, boss)).toBe(true);
    await push(w, w.phone);
    expect(w.phone.client.attention().map((i) => i.reason)).toEqual(
      expect.arrayContaining(["technician may only start or stop their own timer"]),
    );
    expect(running(w).map((t) => t.person_id)).toEqual([boss]);
  });

  it("property: random starts, stops and syncs on two devices and a manager — one running timer per person, each run logged once by one stop with its minutes rounded up, Needs attention only for a refused start", async () => {
    type Step =
      | { k: "start"; who: number; wo: number }
      | { k: "stop"; who: number; wo: number }
      | { k: "sync"; who: number }
      | { k: "wait"; ms: number };
    const stepArb: fc.Arbitrary<Step> = fc.oneof(
      fc.record({ k: fc.constant("start" as const), who: fc.nat(1), wo: fc.nat(1) }),
      fc.record({ k: fc.constant("stop" as const), who: fc.nat(2), wo: fc.nat(1) }),
      fc.record({ k: fc.constant("sync" as const), who: fc.nat(2) }),
      fc.record({
        k: fc.constant("wait" as const),
        ms: fc.integer({ min: 1, max: 20 * 60 * 60_000 }),
      }),
    );
    let stopsSeen = 0;
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 1, max: 10_000 }),
        fc.array(stepArb, { minLength: 1, maxLength: 16 }),
        async (seed, steps) => {
          const w = await plant(100 + seed);
          const person = w.phone.ctx.actor_id;
          const all = devices(w);
          const atMostOne = () => {
            const mine = running(w).filter((t) => t.person_id === person);
            expect(mine.length).toBeLessThanOrEqual(1);
          };
          for (const s of steps) {
            if (s.k === "wait") w.stand.clock.advance(s.ms);
            else if (s.k === "sync") {
              await push(w, all[s.who] as Device);
              atMostOne();
            } else if (s.k === "start") await start(w, all[s.who] as Device, w.wos[s.wo] as string);
            else await stop(w, all[s.who] as Device, w.wos[s.wo] as string, person);
            w.stand.clock.advance(1_000);
          }
          for (let round = 0; round < 2; round++)
            for (const d of all) {
              await push(w, d);
              atMostOne();
            }
          // every run's time was logged once: by one node, summing to the run rounded up
          const ops = accepted(w);
          const byRun = new Map<number, Op[]>();
          for (const o of ops) {
            const run = o.payload[TIMER_RUN_KEY];
            if (typeof run !== "number") continue;
            byRun.set(run, [...(byRun.get(run) ?? []), o]);
          }
          stopsSeen += byRun.size;
          for (const [run, group] of byRun) {
            expect(new Set(group.map((o) => o.node_id)).size).toBe(1);
            const clear = group.find((o) => o.entity === "work_timer");
            expect(clear).toBeDefined();
            const minutes = group
              .filter((o) => o.entity === "labor_entry")
              .reduce((n, o) => n + Number(o.payload.minutes), 0);
            expect(minutes).toBe(runMinutes(run, Number(clear?.payload.updated_at)));
          }
          // a stop's ops never wait in Needs attention; only a start refused for another run does
          for (const d of all) {
            expect(d.client.pendingOps()).toEqual([]);
            for (const item of d.client.attention()) {
              expect(item.op.payload[TIMER_RUN_KEY]).toBeUndefined();
              expect(item.reason).toBe(TIMER_RUNNING);
            }
          }
        },
      ),
      {
        numRuns: 30,
        // found 01.10: one person's two devices start timers on the same work orders offline
        examples: [
          [
            1,
            [
              { k: "start", who: 1, wo: 1 },
              { k: "start", who: 0, wo: 0 },
              { k: "start", who: 1, wo: 0 },
              { k: "start", who: 1, wo: 1 },
            ],
          ],
        ],
      },
    );
    // the runs did stop now and then (the property is not vacuous)
    expect(stopsSeen).toBeGreaterThan(0);
  });
});
