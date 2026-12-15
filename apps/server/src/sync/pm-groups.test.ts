// Nested PM on the server runtime (contracts §98): a monthly schedule absorbs the weekly one of
// the same asset — the week they coincide makes one work order (the monthly, the weekly checklist
// appended as a section, the dates recorded), the weekly's occurrence is skipped as if done and
// its other weeks are generated alone; a weekly date whose window opens before the monthly's waits
// for it; a restart and a second runner add nothing; the skip notifies no one.

import { absorbedOf, occurrenceAt } from "@lkup/schema";
import { afterEach, describe, expect, it } from "vitest";
import { type PmGeneratedEvent, PmGenerator, pmWorkOrderId } from "./pm.ts";
import {
  createTestServer,
  FIRST_INVITE,
  mainSiteId,
  pairClient,
  type TestClient,
  type TestServer,
} from "./testkit.ts";

const DAY = 86_400_000;
const ZONE = "America/Los_Angeles";
const MONTHLY_LIST = {
  version: 2,
  items: [{ id: "m1", label: "Check the gearbox", kind: "pass_fail" }],
};
const WEEKLY_LIST = {
  version: 1,
  items: [
    { id: "w1", label: "Grease the chain", kind: "pass_fail" },
    { id: "w2", label: "Leak found where?", kind: "text", show_if: { item: "w1", answer: "fail" } },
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

async function write(
  s: TestServer,
  admin: TestClient,
  entity: string,
  kind: "create" | "update",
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

function fieldsOf(s: TestServer, entity: string, id: string): Record<string, unknown> {
  const state = s.runtime.authority.store.get(entity, id);
  if (!state) throw new Error(`${entity} ${id} not in state`);
  return state.fields;
}

function dues(s: TestServer, scheduleId: string): number[] {
  return [...s.runtime.authority.store.scan("work_order")]
    .filter((w) => w.fields.source_pm_id === scheduleId)
    .map((w) => Number(w.fields.due_at))
    .sort((a, b) => a - b);
}

function rejectedOps(s: TestServer): number {
  return (
    s.runtime.db.get<{ n: number }>(
      "SELECT count(*) AS n FROM ops WHERE json_extract(result, '$.status') = 'rejected'",
    )?.n ?? -1
  );
}

/** An asset, a weekly from +3 days and a monthly from +10 days that absorbs it. */
async function pair(s: TestServer, admin: TestClient, monthlyLead: number) {
  const site = mainSiteId(s);
  const t = s.clock.now();
  const asset = await write(s, admin, "asset", "create", { site_id: site, name: "Conveyor 3" });
  const base = { site_id: site, asset_id: asset, interval_count: 1 };
  const weekly = await write(s, admin, "pm_schedule", "create", {
    ...base,
    title: "Weekly lube",
    interval_unit: "week",
    start_at: t + 3 * DAY,
    lead_days: 3,
    checklist: WEEKLY_LIST,
  });
  const monthly = await write(s, admin, "pm_schedule", "create", {
    ...base,
    title: "Monthly service",
    interval_unit: "month",
    start_at: t + 10 * DAY,
    lead_days: monthlyLead,
    checklist: MONTHLY_LIST,
    absorbs_ids: [weekly],
  });
  return { t, asset, weekly, monthly };
}

describe("nested PM on the server (contracts §98)", () => {
  it("the coinciding week is one work order — the monthly with the weekly's checklist — and the weekly's date is skipped as if done", async () => {
    const s = await server();
    const admin = await pairClient(s, FIRST_INVITE);
    const events: PmGeneratedEvent[] = [];
    s.runtime.pm.onGenerated((e) => events.push(e));
    const { t, weekly, monthly } = await pair(s, admin, 3);
    const w = (n: number) => occurrenceAt(t + 3 * DAY, n, 1, "week", ZONE);
    // +3 days: three days of lead are open, the monthly's +10 is a week away — alone
    expect(dues(s, weekly)).toEqual([w(0)]);
    expect(dues(s, monthly)).toEqual([]);

    // a week on: both windows open on the same day — one work order
    s.clock.advance(7 * DAY);
    await s.runtime.pm.runNow();
    expect(dues(s, monthly)).toEqual([t + 10 * DAY]);
    expect(dues(s, weekly)).toEqual([w(0)]);
    expect(fieldsOf(s, "pm_schedule", weekly).next_due_at).toBe(w(2));
    const wo = fieldsOf(s, "work_order", pmWorkOrderId(monthly, t + 10 * DAY));
    const snapshot = wo.checklist_snapshot as { version: number; items: unknown[] };
    expect(snapshot.version).toBe(2);
    expect(snapshot.items).toEqual([
      { id: "m1", label: "Check the gearbox", kind: "pass_fail" },
      { id: "n1", label: "Weekly lube", kind: "section" },
      { id: "n1_w1", label: "Grease the chain", kind: "pass_fail" },
      {
        id: "n1_w2",
        label: "Leak found where?",
        kind: "text",
        show_if: { item: "n1_w1", answer: "fail" },
      },
    ]);
    expect(absorbedOf(snapshot)).toEqual([{ pm_id: weekly, title: "Weekly lube", dues: [w(1)] }]);
    // the skip notifies no one; the monthly is a generation like any other
    expect(events.map((e) => e.schedule_id)).toEqual([weekly, monthly]);

    // the next week is the weekly's own again
    s.clock.advance(7 * DAY);
    await s.runtime.pm.runNow();
    expect(dues(s, weekly)).toEqual([w(0), w(2)]);

    // a restart and a second runner: nothing new, nothing refused
    const seq = s.runtime.authority.seq_high;
    const again = await s.reopen();
    servers.push(again);
    await again.runtime.pm.settled();
    const other = new PmGenerator({
      state: () => again.runtime.authority.store,
      push: (writes) => again.runtime.instanceOps(writes),
      clock: again.clock,
      intervalMs: 0,
    });
    const [a, b] = await Promise.all([again.runtime.pm.runNow(), other.runNow()]);
    expect(a.steps + b.steps).toBe(0);
    expect(again.runtime.authority.seq_high).toBe(seq);
    expect(rejectedOps(again)).toBe(0);
  });

  it("a weekly date whose window opens first waits for the monthly's, then is skipped", async () => {
    const s = await server();
    const admin = await pairClient(s, FIRST_INVITE);
    const { t, weekly, monthly } = await pair(s, admin, 0);
    const w1 = occurrenceAt(t + 3 * DAY, 1, 1, "week", ZONE);
    // the weekly's +10 window opens at +7; the monthly's (lead 0) only on the day itself
    s.clock.advance(7 * DAY);
    await s.runtime.pm.runNow();
    expect(dues(s, weekly)).toHaveLength(1);
    expect(fieldsOf(s, "pm_schedule", weekly).next_due_at).toBe(w1);
    expect(dues(s, monthly)).toEqual([]);
    s.clock.advance(3 * DAY);
    await s.runtime.pm.runNow();
    expect(dues(s, monthly)).toEqual([t + 10 * DAY]);
    expect(dues(s, weekly)).toHaveLength(1);
    expect(fieldsOf(s, "pm_schedule", weekly).next_due_at).toBe(
      occurrenceAt(t + 3 * DAY, 2, 1, "week", ZONE),
    );
    expect(rejectedOps(s)).toBe(0);
  });

  it("paused absorber: the weekly does not wait for it", async () => {
    const s = await server();
    const admin = await pairClient(s, FIRST_INVITE);
    const { t, weekly, monthly } = await pair(s, admin, 0);
    await write(s, admin, "pm_schedule", "update", { active: false }, monthly);
    s.clock.advance(7 * DAY);
    await s.runtime.pm.runNow();
    expect(dues(s, weekly)).toEqual([t + 3 * DAY, occurrenceAt(t + 3 * DAY, 1, 1, "week", ZONE)]);
    expect(dues(s, monthly)).toEqual([]);
  });
});
