// The PM generator on the server runtime (contracts §24): the tick commits instance-signed ops
// (a preventive work order with the checklist, the schedule's bookkeeping), a schedule edit
// re-plans at once, a long stop yields one overdue work order, a floating schedule moves when its
// work order is done, a restart or a second runner generates nothing twice; and PM by meter
// (contracts §54): due at the threshold, the lead, a jump over several intervals makes one work
// order, an open one blocks, the first due value, restart and two runners.

import { floatingNext, leadStart, occurrenceAfter, occurrenceAt } from "@lkup/schema";
import { derivedUlid, ulid } from "@lkup/sync";
import { afterEach, describe, expect, it } from "vitest";
import { type PmGeneratedEvent, PmGenerator, pmChecklistOf, pmWorkOrderId } from "./pm.ts";
import { pmMeterWorkOrderId } from "./pm-meter.ts";
import { SYSTEM_ACTOR_ID } from "./policies.ts";
import {
  createTestServer,
  FIRST_INVITE,
  inviteFor,
  mainSiteId,
  pairClient,
  type TestClient,
  type TestServer,
} from "./testkit.ts";

const DAY = 86_400_000;
const ZONE = "America/Los_Angeles";
const CHECKLIST = {
  version: 1,
  items: [
    { id: "i1", label: "Grease the bearings", kind: "pass_fail" },
    { id: "i2", label: "Oil level", kind: "text" },
  ],
};

const servers: TestServer[] = [];
async function server(): Promise<TestServer> {
  const s = await createTestServer();
  servers.push(s);
  return s;
}
afterEach(async () => {
  for (const s of servers.splice(0)) {
    await s.runtime.pm.settled();
    s.destroy();
  }
});

async function createSchedule(
  s: TestServer,
  admin: TestClient,
  extra: Record<string, unknown> = {},
): Promise<string> {
  const op = await admin.node.localWrite({
    entity: "pm_schedule",
    kind: "create",
    payload: {
      site_id: mainSiteId(s),
      title: "Weekly lubrication",
      description: "Grease points on the filler.",
      interval_count: 1,
      interval_unit: "week",
      start_at: s.clock.now() + 2 * DAY,
      lead_days: 3,
      checklist: CHECKLIST,
      ...extra,
    },
  });
  const out = await admin.sync();
  expect(out.push?.rejected).toEqual([]);
  await s.runtime.pm.settled();
  return op.entity_id;
}

async function updateSchedule(
  s: TestServer,
  admin: TestClient,
  id: string,
  payload: Record<string, unknown>,
): Promise<void> {
  await admin.node.localWrite({ entity: "pm_schedule", entity_id: id, kind: "update", payload });
  const out = await admin.sync();
  expect(out.push?.rejected).toEqual([]);
  await s.runtime.pm.settled();
}

function fieldsOf(s: TestServer, entity: string, id: string): Record<string, unknown> {
  const state = s.runtime.authority.store.get(entity, id);
  if (!state) throw new Error(`${entity} ${id} not in state`);
  return state.fields;
}

/** The work orders a schedule generated, oldest due date first. */
function generated(
  s: TestServer,
  scheduleId: string,
): Array<Record<string, unknown> & { id: string }> {
  return [...s.runtime.authority.store.scan("work_order")]
    .filter((w) => w.fields.source_pm_id === scheduleId)
    .map((w): Record<string, unknown> & { id: string } => ({ ...w.fields, id: w.entity_id }))
    .sort((a, b) => Number(a.due_at) - Number(b.due_at));
}

function rejectedOps(s: TestServer): number {
  return (
    s.runtime.db.get<{ n: number }>(
      "SELECT count(*) AS n FROM ops WHERE json_extract(result, '$.status') = 'rejected'",
    )?.n ?? -1
  );
}

describe("an order made ahead of the lead time (contracts §163)", () => {
  it("the web's Do it now hashes the generator's key: the very id pmWorkOrderId gives", async () => {
    const schedule = ulid(Date.UTC(2026, 9, 1));
    const due = Date.UTC(2026, 9, 26, 23, 59, 59, 999);
    expect(await derivedUlid(due, `pm|${schedule}|${due}|work_order`)).toBe(
      pmWorkOrderId(schedule, due),
    );
  });

  it("an order a technician made early under that id is the one the generator finds: no second order, the schedule moves on at the lead time", async () => {
    const s = await server();
    const admin = await pairClient(s, FIRST_INVITE);
    const start = s.clock.now() + 10 * DAY;
    const id = await createSchedule(s, admin, { start_at: start, interval_unit: "month" });
    expect(generated(s, id)).toEqual([]);

    // «Do it now» five days before the lead time: dated today, the planned date in the id
    const early = pmWorkOrderId(id, start);
    await admin.node.localWrite({
      entity: "work_order",
      entity_id: early,
      kind: "create",
      payload: {
        type: "preventive",
        status: "open",
        site_id: mainSiteId(s),
        title: "Weekly lubrication",
        priority: "medium",
        due_at: s.clock.now() + DAY,
        source_pm_id: id,
        checklist_snapshot: CHECKLIST,
      },
    });
    expect((await admin.sync()).push?.rejected).toEqual([]);
    await s.runtime.pm.settled();
    await s.runtime.pm.runNow();
    // nothing moved yet: the lead time of that date has not begun (the existing rule)
    expect(generated(s, id).map((w) => w.id)).toEqual([early]);
    expect(fieldsOf(s, "pm_schedule", id).last_work_order_id ?? null).toBeNull();

    // the lead time begins: the generator finds the order and only writes the bookkeeping
    s.clock.set(start - 2 * DAY);
    const report = await s.runtime.pm.runNow();
    expect(report.generated).toBe(0);
    expect(generated(s, id).map((w) => w.id)).toEqual([early]);
    const schedule = fieldsOf(s, "pm_schedule", id);
    expect(schedule.last_work_order_id).toBe(early);
    expect(schedule.next_due_at).toBe(occurrenceAt(start, 1, 1, "month", ZONE));
    expect(rejectedOps(s)).toBe(0);

    // and a second, late press of the same id is refused by the authority, not doubled
    await admin.node.localWrite({
      entity: "work_order",
      entity_id: early,
      kind: "create",
      payload: {
        type: "preventive",
        status: "open",
        site_id: mainSiteId(s),
        title: "Weekly lubrication",
        due_at: s.clock.now(),
        source_pm_id: id,
      },
    });
    const out = await admin.sync();
    expect(out.push?.rejected.map((r) => r.reason)).toEqual(["already_exists"]);
    expect(generated(s, id)).toHaveLength(1);
  });
});

describe("PM generator (contracts §24)", () => {
  it("a weekly schedule with three days of lead: the work order appears with the checklist, as instance-signed ops", async () => {
    const s = await server();
    const admin = await pairClient(s, FIRST_INVITE);
    const events: PmGeneratedEvent[] = [];
    s.runtime.pm.onGenerated((e) => events.push(e));
    const start = s.clock.now() + 2 * DAY;
    const id = await createSchedule(s, admin, { start_at: start, assignee_id: admin.person_id });

    const woId = pmWorkOrderId(id, start);
    expect(generated(s, id).map((w) => w.id)).toEqual([woId]);
    expect(fieldsOf(s, "work_order", woId)).toMatchObject({
      type: "preventive",
      status: "open",
      number: "WO-1",
      title: "Weekly lubrication",
      description: "Grease points on the filler.",
      priority: "medium",
      site_id: mainSiteId(s),
      assignee_id: admin.person_id,
      due_at: start,
      source_pm_id: id,
      checklist_snapshot: CHECKLIST,
    });
    const schedule = fieldsOf(s, "pm_schedule", id);
    expect(schedule.last_work_order_id).toBe(woId);
    expect(schedule.next_due_at).toBe(occurrenceAt(start, 1, 1, "week", ZONE));
    // both ops are the server's own, signed with the instance key as the system actor
    const log = s.runtime.authority.log.filter(
      (e) => e.op.entity_id === woId || (e.op.entity_id === id && e.op.kind === "update"),
    );
    expect(log.map((e) => [e.op.entity, e.op.kind, e.op.actor_id, e.op.node_id])).toEqual([
      ["work_order", "create", SYSTEM_ACTOR_ID, s.instanceId],
      ["pm_schedule", "update", SYSTEM_ACTOR_ID, s.instanceId],
    ]);
    // the projection holds them, and the admin's device receives the work order
    const row = s.runtime.db.get<{ type: string; source_pm_id: string; due_at: number }>(
      "SELECT type, source_pm_id, due_at FROM work_order WHERE id = $id",
      { id: woId },
    );
    expect(row).toEqual({ type: "preventive", source_pm_id: id, due_at: start });
    await admin.sync();
    expect(admin.node.replica.get("work_order", woId)?.fields.checklist_snapshot).toEqual(
      CHECKLIST,
    );
    expect(events).toEqual([
      {
        schedule_id: id,
        work_order_id: woId,
        site_id: mainSiteId(s),
        asset_id: null,
        assignee_id: admin.person_id,
        title: "Weekly lubrication",
        due_at: start,
        overdue: false,
      },
    ]);

    // six days on, the next one's window is open: a fixed week after the first
    s.clock.advance(6 * DAY);
    expect((await s.runtime.pm.runNow()).generated).toBe(1);
    expect(generated(s, id).map((w) => w.due_at)).toEqual([
      start,
      occurrenceAt(start, 1, 1, "week", ZONE),
    ]);
    expect(rejectedOps(s)).toBe(0);
  });

  it("waits outside the lead window; an edit that brings the date in re-plans at once", async () => {
    const s = await server();
    const admin = await pairClient(s, FIRST_INVITE);
    const start = s.clock.now() + 10 * DAY;
    const id = await createSchedule(s, admin, { start_at: start, interval_unit: "month" });
    expect(generated(s, id)).toEqual([]);
    expect(await s.runtime.pm.runNow()).toEqual({ generated: 0, steps: 0, refused: [] });

    // pulled forward: the manager moves the next due date to tomorrow
    const soon = s.clock.now() + DAY;
    await updateSchedule(s, admin, id, { next_due_at: soon });
    expect(generated(s, id).map((w) => w.due_at)).toEqual([soon]);
    // a fixed schedule keeps its calendar: the next date is still the start
    expect(fieldsOf(s, "pm_schedule", id).next_due_at).toBe(start);

    // postponed: the manager moves it three weeks on; nothing new before its window
    const later = start + 21 * DAY;
    await updateSchedule(s, admin, id, { next_due_at: later });
    s.clock.advance(12 * DAY);
    await s.runtime.pm.runNow();
    expect(generated(s, id)).toHaveLength(1);
    s.clock.set(later - 2 * DAY);
    await s.runtime.pm.runNow();
    expect(generated(s, id).map((w) => w.due_at)).toEqual([soon, later]);
    expect(fieldsOf(s, "pm_schedule", id).next_due_at).toBe(
      occurrenceAfter(start, later, 1, "month", ZONE),
    );
  });

  it("paused schedules generate nothing; Resume catches up with one work order", async () => {
    const s = await server();
    const admin = await pairClient(s, FIRST_INVITE);
    const start = s.clock.now() + 20 * DAY;
    const id = await createSchedule(s, admin, { start_at: start });
    await updateSchedule(s, admin, id, { active: false });
    expect(s.runtime.db.get("SELECT active FROM pm_schedule WHERE id = $id", { id })).toEqual({
      active: 0,
    });
    s.clock.advance(19 * DAY);
    await s.runtime.pm.runNow();
    expect(generated(s, id)).toEqual([]);
    await updateSchedule(s, admin, id, { active: true });
    expect(generated(s, id).map((w) => w.due_at)).toEqual([start]);
  });

  it("after a long stop: one overdue work order, and the next date is the first in the future", async () => {
    const s = await server();
    const admin = await pairClient(s, FIRST_INVITE);
    const events: PmGeneratedEvent[] = [];
    s.runtime.pm.onGenerated((e) => events.push(e));
    const start = s.clock.now() + 2 * DAY;
    const id = await createSchedule(s, admin, { start_at: start });
    expect(generated(s, id)).toHaveLength(1);

    // the server was off for nearly ten weeks (the next date's window is not open yet)
    s.clock.advance(68 * DAY);
    const now = s.clock.now();
    const report = await s.runtime.pm.runNow();
    const due = generated(s, id).map((w) => Number(w.due_at));
    // the second work order is the week after the first, overdue; the rest were skipped
    expect(due).toEqual([start, occurrenceAt(start, 1, 1, "week", ZONE)]);
    expect(report.generated).toBe(1);
    expect(events.at(-1)?.overdue).toBe(true);
    const next = Number(fieldsOf(s, "pm_schedule", id).next_due_at);
    expect(next).toBe(occurrenceAfter(start, now, 1, "week", ZONE));
    expect(next).toBeGreaterThan(now);
    expect(next - now).toBeLessThanOrEqual(7 * DAY + 3_600_000);
    expect(leadStart(next, 3, ZONE)).toBeGreaterThan(now);
    // and running again changes nothing until that date's window opens
    expect((await s.runtime.pm.runNow()).steps).toBe(0);
    s.clock.set(leadStart(next, 3, ZONE));
    expect((await s.runtime.pm.runNow()).generated).toBe(1);
    expect(events.map((e) => e.overdue)).toEqual([false, true, false]);
  });

  it("floating: nothing new while the work order is open; Done moves the date to that day + the interval", async () => {
    const s = await server();
    const admin = await pairClient(s, FIRST_INVITE);
    const tech = await pairClient(s, (await inviteFor(admin, "Tom", "technician")).code);
    const start = s.clock.now() + DAY;
    const id = await createSchedule(s, admin, {
      start_at: start,
      mode: "floating",
      assignee_id: tech.person_id,
    });
    const [wo] = generated(s, id);
    expect(wo?.due_at).toBe(start);
    // a floating schedule leaves next_due_at alone at generation
    expect(fieldsOf(s, "pm_schedule", id).next_due_at).toBeUndefined();

    // three weeks late and still open: no second work order
    s.clock.advance(21 * DAY);
    await s.runtime.pm.runNow();
    expect(generated(s, id)).toHaveLength(1);

    await tech.sync();
    const woId = String(wo?.id);
    await tech.node.localWrite({
      entity: "work_order",
      entity_id: woId,
      kind: "update",
      payload: { status: "in_progress" },
    });
    const doneAt = s.clock.now();
    await tech.node.localWrite({
      entity: "work_order",
      entity_id: woId,
      kind: "update",
      payload: { status: "done", closed_at: doneAt, closed_by: tech.person_id },
    });
    expect((await tech.sync()).push?.rejected).toEqual([]);
    await s.runtime.pm.settled();
    const next = floatingNext(doneAt, start, start, 1, "week", ZONE);
    expect(fieldsOf(s, "pm_schedule", id).next_due_at).toBe(next);
    expect(next).toBeGreaterThan(doneAt + 6 * DAY);
    expect(generated(s, id)).toHaveLength(1);
    // its window opens three days before
    s.clock.set(leadStart(next, 3, ZONE) - 1);
    await s.runtime.pm.runNow();
    expect(generated(s, id)).toHaveLength(1);
    s.clock.set(leadStart(next, 3, ZONE));
    await s.runtime.pm.runNow();
    expect(generated(s, id).map((w) => w.due_at)).toEqual([start, next]);
    expect(rejectedOps(s)).toBe(0);
  });

  it("floating: Done moves the schedule even when the work order's due date was moved (contracts §63)", async () => {
    const s = await server();
    const admin = await pairClient(s, FIRST_INVITE);
    const start = s.clock.now() + DAY;
    const id = await createSchedule(s, admin, { start_at: start, mode: "floating" });
    const [wo] = generated(s, id);
    const woId = String(wo?.id);
    expect(wo?.due_at).toBe(start);
    // a drop on the calendar: the work order is now due two days later
    const moved = start + 2 * DAY;
    await admin.node.localWrite({
      entity: "work_order",
      entity_id: woId,
      kind: "update",
      payload: { due_at: moved },
    });
    expect((await admin.sync()).push?.rejected).toEqual([]);
    await s.runtime.pm.settled();
    expect(generated(s, id)).toHaveLength(1);

    s.clock.advance(3 * DAY);
    await admin.node.localWrite({
      entity: "work_order",
      entity_id: woId,
      kind: "update",
      payload: { status: "in_progress" },
    });
    const doneAt = s.clock.now();
    await admin.node.localWrite({
      entity: "work_order",
      entity_id: woId,
      kind: "update",
      payload: { status: "done", closed_at: doneAt, closed_by: admin.person_id },
    });
    expect((await admin.sync()).push?.rejected).toEqual([]);
    await s.runtime.pm.settled();
    // before the fix the schedule stood still for ever: its date had no work order of its own
    const next = floatingNext(doneAt, start, start, 1, "week", ZONE);
    expect(fieldsOf(s, "pm_schedule", id).next_due_at).toBe(next);
    s.clock.set(leadStart(next, 3, ZONE));
    await s.runtime.pm.runNow();
    expect(generated(s, id).map((w) => w.due_at)).toEqual([moved, next]);
    expect(rejectedOps(s)).toBe(0);
  });

  it("a restart and a second runner generate nothing twice and log no refusals", async () => {
    let s = await server();
    const admin = await pairClient(s, FIRST_INVITE);
    // daily with a week of lead: several work orders per run
    const start = s.clock.now() + DAY;
    const id = await createSchedule(s, admin, {
      start_at: start,
      interval_unit: "day",
      lead_days: 7,
    });
    const first = generated(s, id).map((w) => w.due_at);
    expect(first).toHaveLength(7);
    const opsBefore = s.runtime.authority.seq_high;

    // restart: the run at start finds nothing to do
    s = await s.reopen();
    servers.push(s);
    await s.runtime.pm.settled();
    expect(s.runtime.authority.seq_high).toBe(opsBefore);

    // two days later, two runners at once over the same runtime
    s.clock.advance(2 * DAY);
    const other = new PmGenerator({
      state: () => s.runtime.authority.store,
      push: (writes) => s.runtime.instanceOps(writes),
      clock: s.clock,
      intervalMs: 0,
    });
    const [a, b] = await Promise.all([s.runtime.pm.runNow(), other.runNow()]);
    expect(a.generated + b.generated).toBe(2);
    expect([...a.refused, ...b.refused]).toEqual([]);
    const due = generated(s, id).map((w) => w.due_at);
    expect(due).toHaveLength(9);
    expect(new Set(due).size).toBe(9);
    expect(rejectedOps(s)).toBe(0);

    // and a restart after that, with the clock moved on: exactly the new ones
    s.clock.advance(DAY);
    s = await s.reopen();
    servers.push(s);
    await s.runtime.pm.settled();
    expect(generated(s, id)).toHaveLength(10);
    expect(rejectedOps(s)).toBe(0);
  });

  it("a restore pauses the generator and it runs again on the restored state", async () => {
    const s = await server();
    const admin = await pairClient(s, FIRST_INVITE);
    const snapshot = s.runtime.snapshot();
    const start = s.clock.now() + DAY;
    const id = await createSchedule(s, admin, { start_at: start });
    expect(generated(s, id)).toHaveLength(1);
    s.runtime.journal.exportNow();
    const restored = await s.runtime.restore({ file: snapshot.file, journal: true });
    expect("epoch" in restored).toBe(true);
    await s.runtime.pm.settled();
    // the journal brought back the schedule and its work order; nothing was generated twice
    expect(generated(s, id).map((w) => w.due_at)).toEqual([start]);
  });
});

describe("PM generator with a procedure (contracts §53)", () => {
  const PROCEDURE = {
    version: 1,
    items: [
      { id: "s", label: "Before you start", kind: "section" },
      { id: "g", label: "Guard intact?", kind: "pass_fail" },
      {
        id: "p",
        label: "Photo of the damage",
        kind: "photo",
        required: true,
        show_if: { item: "g", answer: "fail" },
      },
      { id: "sig", label: "Technician", kind: "signature", required: true },
    ],
  };

  async function write(
    s: TestServer,
    admin: TestClient,
    entity: string,
    kind: "create" | "update" | "delete",
    payload: Record<string, unknown>,
    entity_id?: string,
  ): Promise<string> {
    const op = await admin.node.localWrite({
      entity,
      kind,
      payload,
      ...(entity_id ? { entity_id } : {}),
    });
    const out = await admin.sync();
    expect(out.push?.rejected).toEqual([]);
    await s.runtime.pm.settled();
    return op.entity_id;
  }

  it("each generation copies the procedure's current checklist with its id and title; an edit reaches the next one, never the open work order", async () => {
    const s = await server();
    const admin = await pairClient(s, FIRST_INVITE);
    const procedure = await write(s, admin, "procedure", "create", {
      site_id: null,
      title: "Guard check",
      checklist: PROCEDURE,
    });
    const start = s.clock.now() + 2 * DAY;
    const id = await createSchedule(s, admin, { start_at: start, procedure_id: procedure });
    const first = pmWorkOrderId(id, start);
    expect(fieldsOf(s, "work_order", first)).toMatchObject({
      procedure_id: procedure,
      checklist_snapshot: { ...PROCEDURE, procedure_id: procedure, procedure_title: "Guard check" },
    });
    // the projection keeps the column
    expect(
      s.runtime.db.get<{ procedure_id: string }>(
        "SELECT procedure_id FROM work_order WHERE id = $id",
        { id: first },
      ),
    ).toEqual({ procedure_id: procedure });

    // the manager edits the procedure: the open work order keeps its copy
    const edited = { version: 2, items: [...PROCEDURE.items.slice(1)] };
    await write(
      s,
      admin,
      "procedure",
      "update",
      { title: "Guard check (2026)", checklist: edited },
      procedure,
    );
    expect(fieldsOf(s, "work_order", first).checklist_snapshot).toMatchObject({ version: 1 });
    s.clock.advance(6 * DAY);
    expect((await s.runtime.pm.runNow()).generated).toBe(1);
    const second = generated(s, id)[1];
    expect(second).toMatchObject({
      procedure_id: procedure,
      checklist_snapshot: {
        ...edited,
        procedure_id: procedure,
        procedure_title: "Guard check (2026)",
      },
    });
    expect(rejectedOps(s)).toBe(0);
  });

  it("a deleted or inactive procedure falls back to the schedule's own checklist, else none, with a log line", async () => {
    const s = await server();
    const admin = await pairClient(s, FIRST_INVITE);
    const procedure = await write(s, admin, "procedure", "create", {
      title: "Guard check",
      checklist: PROCEDURE,
    });
    await write(s, admin, "procedure", "update", { active: false }, procedure);
    const start = s.clock.now() + 2 * DAY;
    const id = await createSchedule(s, admin, { start_at: start, procedure_id: procedure });
    const wo = fieldsOf(s, "work_order", pmWorkOrderId(id, start));
    expect(wo.checklist_snapshot).toEqual(CHECKLIST);
    expect(wo.procedure_id ?? null).toBeNull();
    expect(s.logs).toContain(
      `PM schedule ${id}: procedure ${procedure} is inactive; the work order gets its own checklist`,
    );

    // the pure rule behind it: deleted, inactive, empty, unknown; with and without an own list
    const state = s.runtime.authority.store;
    const schedule = fieldsOf(s, "pm_schedule", id);
    expect(pmChecklistOf(state, id, { ...schedule, procedure_id: null })).toEqual({
      snapshot: CHECKLIST,
      procedure_id: null,
    });
    const ghost = "01J0000000000000000000GHST";
    expect(pmChecklistOf(state, id, { ...schedule, procedure_id: ghost, checklist: null })).toEqual(
      {
        snapshot: null,
        procedure_id: null,
        note: `PM schedule ${id}: procedure ${ghost} is not on this server; the work order gets no checklist`,
      },
    );
    await write(s, admin, "procedure", "update", { active: true }, procedure);
    expect(pmChecklistOf(state, id, schedule).procedure_id).toBe(procedure);
    // contracts §58.2: a procedure of another site (a schedule written before the rule) is
    // never copied
    const moved = {
      get: (entity: string, entityId: string) => {
        const found = state.get(entity, entityId);
        return entity === "procedure" && entityId === procedure && found?.cls === "editable"
          ? { ...found, fields: { ...found.fields, site_id: "01J000000000000000000OTHER" } }
          : found;
      },
      scan: (entity: string) => state.scan(entity),
    };
    expect(pmChecklistOf(moved, id, schedule)).toEqual({
      snapshot: CHECKLIST,
      procedure_id: null,
      note: `PM schedule ${id}: procedure ${procedure} is of another site; the work order gets its own checklist`,
    });
    await write(s, admin, "pm_schedule", "update", { active: false }, id);
    await write(s, admin, "procedure", "delete", {}, procedure);
    expect(pmChecklistOf(state, id, fieldsOf(s, "pm_schedule", id)).note).toBe(
      `PM schedule ${id}: procedure ${procedure} was deleted; the work order gets its own checklist`,
    );
  });
});

// ----- PM by meter (contracts §54) -----

interface MeterWorld {
  s: TestServer;
  admin: TestClient;
  assetId: string;
  meterId: string;
}

async function writeOk(
  s: TestServer,
  client: TestClient,
  input: Parameters<TestClient["node"]["localWrite"]>[0],
): Promise<string> {
  const op = await client.node.localWrite(input);
  const out = await client.sync();
  expect(out.push?.rejected).toEqual([]);
  await s.runtime.pm.settled();
  return op.entity_id;
}

async function meterWorld(s: TestServer): Promise<MeterWorld> {
  const admin = await pairClient(s, FIRST_INVITE);
  const siteId = mainSiteId(s);
  const assetId = await writeOk(s, admin, {
    entity: "asset",
    kind: "create",
    payload: { site_id: siteId, name: "Filler" },
  });
  const meterId = await writeOk(s, admin, {
    entity: "meter",
    kind: "create",
    payload: { site_id: siteId, asset_id: assetId, name: "Run hours", unit: "h", kind: "counter" },
  });
  return { s, admin, assetId, meterId };
}

async function meterSchedule(w: MeterWorld, extra: Record<string, unknown> = {}): Promise<string> {
  return writeOk(w.s, w.admin, {
    entity: "pm_schedule",
    kind: "create",
    payload: {
      site_id: mainSiteId(w.s),
      asset_id: w.assetId,
      title: "Gearbox oil",
      description: "Drain and refill the gearbox.",
      interval_count: 1,
      interval_unit: "year",
      start_at: w.s.clock.now(),
      mode: "meter",
      meter_id: w.meterId,
      meter_interval: 100,
      meter_due: 100,
      checklist: CHECKLIST,
      ...extra,
    },
  });
}

async function addReading(
  w: MeterWorld,
  value: number,
  extra: Record<string, unknown> = {},
): Promise<string> {
  w.s.clock.advance(60_000);
  return writeOk(w.s, w.admin, {
    entity: "meter_reading",
    kind: "append",
    payload: {
      site_id: mainSiteId(w.s),
      meter_id: w.meterId,
      value,
      read_at: w.s.clock.now(),
      ...extra,
    },
  });
}

async function finish(w: MeterWorld, woId: string): Promise<void> {
  await w.admin.sync(); // the device receives the generated work order first
  await writeOk(w.s, w.admin, {
    entity: "work_order",
    entity_id: woId,
    kind: "update",
    payload: { status: "in_progress" },
  });
  await writeOk(w.s, w.admin, {
    entity: "work_order",
    entity_id: woId,
    kind: "update",
    payload: { status: "done", closed_at: w.s.clock.now(), closed_by: w.admin.person_id },
  });
}

function dueAtOf(description: unknown): string | null {
  return /^Due at (\S+)/.exec(String(description))?.[1] ?? null;
}

describe("PM by meter (contracts §54)", () => {
  it("every 100 h first due at 100: 60 → nothing; 120 → one work order due at 100 as instance-signed ops; meter_due 200", async () => {
    const w = await meterWorld(await server());
    const { s } = w;
    const events: PmGeneratedEvent[] = [];
    s.runtime.pm.onGenerated((e) => events.push(e));
    const id = await meterSchedule(w);
    await addReading(w, 60);
    expect(generated(s, id)).toEqual([]);
    expect(fieldsOf(s, "pm_schedule", id).meter_due).toBe(100);

    // the reading that crosses 100 wakes the generator by itself (no tick)
    const crossing = await addReading(w, 120);
    const crossedAt = s.clock.now();
    const woId = pmMeterWorkOrderId(id, 100, crossedAt);
    expect(generated(s, id).map((g) => g.id)).toEqual([woId]);
    const wo = fieldsOf(s, "work_order", woId);
    expect(wo).toMatchObject({
      type: "preventive",
      status: "open",
      title: "Gearbox oil",
      asset_id: w.assetId,
      source_pm_id: id,
      checklist_snapshot: CHECKLIST,
    });
    expect(String(wo.description)).toMatch(
      /^Due at 100 h \(reading 120 on \d{4}-\d{2}-\d{2}\)\.\n\nDrain and refill the gearbox\.$/,
    );
    // due by the end of the site day the meter passed 100
    expect(typeof wo.due_at).toBe("number");
    expect(Number(wo.due_at)).toBeGreaterThanOrEqual(crossedAt);
    expect(Number(wo.due_at) - crossedAt).toBeLessThan(DAY);
    const schedule = fieldsOf(s, "pm_schedule", id);
    expect(schedule.meter_due).toBe(200);
    expect(schedule.last_work_order_id).toBe(woId);
    const log = s.runtime.authority.log.filter(
      (e) => e.op.entity_id === woId || (e.op.entity_id === id && e.op.kind === "update"),
    );
    expect(log.map((e) => [e.op.entity, e.op.kind, e.op.actor_id])).toEqual([
      ["work_order", "create", SYSTEM_ACTOR_ID],
      ["pm_schedule", "update", SYSTEM_ACTOR_ID],
    ]);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ schedule_id: id, work_order_id: woId, overdue: false });
    // the crossing reading is an ordinary reading; the work order does not point at it
    expect(fieldsOf(s, "work_order", woId).source_request_id).toBeUndefined();
    expect(crossing).toBeTruthy();
    expect(rejectedOps(s)).toBe(0);
  });

  it("a meter schedule with a procedure copies the procedure's current checklist, like a calendar one (contracts §53, §58)", async () => {
    const w = await meterWorld(await server());
    const { s } = w;
    const checklist = {
      version: 1,
      items: [{ id: "g", label: "Guard intact?", kind: "pass_fail" }],
    };
    const procedure = await writeOk(s, w.admin, {
      entity: "procedure",
      kind: "create",
      payload: { site_id: null, title: "Guard check", checklist },
    });
    const id = await meterSchedule(w, { procedure_id: procedure });
    await addReading(w, 120);
    const [wo] = generated(s, id);
    expect(wo).toMatchObject({
      procedure_id: procedure,
      checklist_snapshot: { ...checklist, procedure_id: procedure, procedure_title: "Guard check" },
    });
    expect(rejectedOps(s)).toBe(0);
  });

  it("the lead opens the work order early; a jump over three intervals makes one work order", async () => {
    const w = await meterWorld(await server());
    const { s } = w;
    const id = await meterSchedule(w, { meter_lead: 10 });
    await addReading(w, 89);
    expect(generated(s, id)).toEqual([]);
    await addReading(w, 90);
    const [first] = generated(s, id);
    expect(dueAtOf(first?.description)).toBe("100");
    // still in the lead, no rate yet (readings minutes apart): no due day
    expect(first?.due_at).toBeUndefined();
    expect(fieldsOf(s, "pm_schedule", id).meter_due).toBe(200);
    await finish(w, first?.id ?? "");

    // 90 → 455: past 200, 300 and 400 — one work order for 200, the next due is 500
    await addReading(w, 455);
    const all = generated(s, id);
    expect(all.map((g) => dueAtOf(g.description))).toEqual(["100", "200"]);
    expect(fieldsOf(s, "pm_schedule", id).meter_due).toBe(500);
    expect(rejectedOps(s)).toBe(0);
  });

  it("an open work order blocks the next one; Done lets it through; a reset keeps the total", async () => {
    const w = await meterWorld(await server());
    const { s } = w;
    const id = await meterSchedule(w);
    await addReading(w, 120);
    await addReading(w, 230);
    const [one] = generated(s, id);
    expect(generated(s, id)).toHaveLength(1);
    expect(fieldsOf(s, "pm_schedule", id).meter_due).toBe(200);
    // the counter is zeroed and runs 15 h: the total is 245, still one open work order
    await addReading(w, 15, { reset: true });
    expect(generated(s, id)).toHaveLength(1);
    await finish(w, one?.id ?? "");
    const after = generated(s, id);
    expect(after.map((g) => dueAtOf(g.description))).toEqual(["100", "200"]);
    expect(String(after[1]?.description)).toContain("(reading 245 on");
    expect(fieldsOf(s, "pm_schedule", id).meter_due).toBe(300);
    expect(rejectedOps(s)).toBe(0);
  });

  it("no First due at: the generator writes the total + the interval once the meter reads", async () => {
    const w = await meterWorld(await server());
    const { s } = w;
    const id = await meterSchedule(w, { meter_due: null, meter_interval: 250 });
    expect(fieldsOf(s, "pm_schedule", id).meter_due ?? null).toBeNull();
    await addReading(w, 1_000);
    expect(fieldsOf(s, "pm_schedule", id).meter_due).toBe(1_250);
    await addReading(w, 1_200);
    expect(generated(s, id)).toEqual([]);
    await addReading(w, 1_260);
    expect(generated(s, id).map((g) => dueAtOf(g.description))).toEqual(["1250"]);
    expect(fieldsOf(s, "pm_schedule", id).meter_due).toBe(1_500);
    expect(rejectedOps(s)).toBe(0);
  });

  it("a paused schedule and the ignored calendar fields do nothing; Resume generates the overdue one", async () => {
    const w = await meterWorld(await server());
    const { s } = w;
    const id = await meterSchedule(w, { active: false });
    await addReading(w, 150);
    expect(generated(s, id)).toEqual([]);
    // the calendar fields (every year from today, three days of lead: a calendar schedule would
    // have its work order now) are ignored: days on, still nothing
    s.clock.advance(3 * DAY);
    await s.runtime.pm.runNow();
    expect(generated(s, id)).toEqual([]);
    await writeOk(s, w.admin, {
      entity: "pm_schedule",
      entity_id: id,
      kind: "update",
      payload: { active: true },
    });
    expect(generated(s, id).map((g) => dueAtOf(g.description))).toEqual(["100"]);
    // due by the end of the crossing day, three days ago: overdue
    expect(Number(generated(s, id)[0]?.due_at)).toBeLessThan(s.clock.now());
  });

  it("a restart and a second runner generate nothing twice and log no refusals", async () => {
    let s = await server();
    const w = await meterWorld(s);
    const id = await meterSchedule(w);
    await addReading(w, 130);
    const [wo] = generated(s, id);
    expect(generated(s, id)).toHaveLength(1);
    const opsBefore = s.runtime.authority.seq_high;

    // restart: the run at start finds nothing to do
    s = await s.reopen();
    servers.push(s);
    w.s = s;
    w.admin.server = s;
    await s.runtime.pm.settled();
    expect(s.runtime.authority.seq_high).toBe(opsBefore);
    await finish(w, wo?.id ?? "");
    expect(generated(s, id)).toHaveLength(1);

    // the meter passes 200 (the instance's own op, so nothing waits in between), and two runners
    // plan the same step at once
    const other = new PmGenerator({
      state: () => s.runtime.authority.store,
      push: (writes) => s.runtime.instanceOps(writes),
      clock: s.clock,
      intervalMs: 0,
    });
    s.clock.advance(60_000);
    const at = s.clock.now();
    await s.runtime.instanceOps([
      {
        op_id: ulid(at),
        entity: "meter_reading",
        entity_id: ulid(at),
        kind: "append",
        payload: {
          site_id: mainSiteId(s),
          meter_id: w.meterId,
          value: 240,
          read_at: at,
          by: w.admin.person_id,
          at,
        },
      },
    ]);
    const [a, b] = await Promise.all([s.runtime.pm.runNow(), other.runNow()]);
    await s.runtime.pm.settled();
    expect(a.generated + b.generated).toBe(1);
    expect([...a.refused, ...b.refused]).toEqual([]);
    expect(generated(s, id).map((g) => dueAtOf(g.description))).toEqual(["100", "200"]);
    expect(fieldsOf(s, "pm_schedule", id).meter_due).toBe(300);
    expect(rejectedOps(s)).toBe(0);

    // and a restart after that: nothing new
    const seq = s.runtime.authority.seq_high;
    s = await s.reopen();
    servers.push(s);
    await s.runtime.pm.settled();
    expect(s.runtime.authority.seq_high).toBe(seq);
    expect(generated(s, id)).toHaveLength(2);
    expect(rejectedOps(s)).toBe(0);
  });
});

describe("the estimate (contracts §64)", () => {
  it("a calendar or a meter schedule copies its estimate to each work order it makes; none without", async () => {
    const w = await meterWorld(await server());
    const { s, admin } = w;
    const start = s.clock.now() + 2 * DAY;
    const withEstimate = await createSchedule(s, admin, { start_at: start, estimate_min: 90 });
    const without = await createSchedule(s, admin, { start_at: start, title: "No estimate" });
    expect(generated(s, withEstimate).map((g) => g.estimate_min)).toEqual([90]);
    expect(generated(s, without).map((g) => g.estimate_min ?? null)).toEqual([null]);

    const id = await meterSchedule(w, { estimate_min: 45 });
    await addReading(w, 120);
    expect(generated(s, id).map((g) => g.estimate_min)).toEqual([45]);
  });
});

describe("the team (contracts §69.2)", () => {
  it("a calendar or a meter schedule gives each work order its team; a deleted team is left out, nothing refused", async () => {
    const w = await meterWorld(await server());
    const { s, admin } = w;
    const team = await writeOk(s, admin, {
      entity: "team",
      kind: "create",
      payload: { site_id: mainSiteId(s), name: "Mechanics", member_ids: [admin.person_id] },
    });
    const start = s.clock.now() + 2 * DAY;
    const withTeam = await createSchedule(s, admin, { start_at: start, team_id: team });
    const without = await createSchedule(s, admin, { start_at: start, title: "No team" });
    expect(generated(s, withTeam).map((g) => g.team_id)).toEqual([team]);
    expect(generated(s, without).map((g) => g.team_id ?? null)).toEqual([null]);
    const id = await meterSchedule(w, { team_id: team });
    await addReading(w, 120);
    expect(generated(s, id).map((g) => g.team_id)).toEqual([team]);

    // the team is deleted: the next work order has none, and the generator is not refused
    await writeOk(s, admin, { entity: "team", entity_id: team, kind: "delete", payload: {} });
    s.clock.advance(7 * DAY);
    await s.runtime.pm.runNow();
    await s.runtime.pm.settled();
    expect(generated(s, withTeam).map((g) => g.team_id ?? null)).toEqual([team, null]);
    expect(rejectedOps(s)).toBe(0);
  });
});

describe("the required skills (contracts §87.1)", () => {
  it("a calendar or a meter schedule gives each work order its required skills; a deleted skill stays named", async () => {
    const w = await meterWorld(await server());
    const { s, admin } = w;
    const skill = await writeOk(s, admin, {
      entity: "skill",
      kind: "create",
      payload: { site_id: null, name: "Forklift" },
    });
    const start = s.clock.now() + 2 * DAY;
    const withSkills = await createSchedule(s, admin, {
      start_at: start,
      required_skill_ids: [skill],
    });
    const without = await createSchedule(s, admin, { start_at: start, title: "No skills" });
    expect(generated(s, withSkills).map((g) => g.required_skill_ids)).toEqual([[skill]]);
    expect(generated(s, without).map((g) => g.required_skill_ids ?? null)).toEqual([null]);
    const id = await meterSchedule(w, { required_skill_ids: [skill] });
    await addReading(w, 120);
    expect(generated(s, id).map((g) => g.required_skill_ids)).toEqual([[skill]]);

    await writeOk(s, admin, { entity: "skill", entity_id: skill, kind: "delete", payload: {} });
    s.clock.advance(7 * DAY);
    await s.runtime.pm.runNow();
    await s.runtime.pm.settled();
    expect(generated(s, withSkills).map((g) => g.required_skill_ids)).toEqual([[skill], [skill]]);
    expect(rejectedOps(s)).toBe(0);
  });
});

describe("the label scan (contracts §89.2)", () => {
  it("a calendar or a meter schedule asks each work order it makes for its scan; none without", async () => {
    const w = await meterWorld(await server());
    const { s, admin } = w;
    const start = s.clock.now() + 2 * DAY;
    const both = await createSchedule(s, admin, { start_at: start, require_scan: "both" });
    const none = await createSchedule(s, admin, { start_at: start, title: "No scan" });
    expect(generated(s, both).map((g) => g.require_scan)).toEqual(["both"]);
    expect(generated(s, none).map((g) => g.require_scan ?? "none")).toEqual(["none"]);

    const id = await meterSchedule(w, { require_scan: "close" });
    await addReading(w, 120);
    expect(generated(s, id).map((g) => g.require_scan)).toEqual(["close"]);
    expect(rejectedOps(s)).toBe(0);
  });
});
