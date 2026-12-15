// The out-of-limits rule on the server runtime (contracts §38): a checklist reading outside its
// limits makes the server commit a corrective work order and a comment on the PM work order as
// instance-signed ops and tell the site's leads and the assignee; a reading inside the limits
// changes nothing; a restart or a second runner writes nothing twice; Done waits for the required
// photo, which rides the blob queue as an attachment plus the answer naming the same hash. Since
// contracts §48 a Fail on a pass/fail item with `fail_creates_wo` does the same; since §58.1 an
// answer to a hidden item never acts (the last test).

import { correctiveWorkOrderId } from "@lkup/sync";
import { afterEach, describe, expect, it } from "vitest";
import { OutOfLimitsRule, outOfLimitsIds } from "./out-of-limits.ts";
import { pmWorkOrderId } from "./pm.ts";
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
const CHECKLIST = {
  version: 1,
  items: [
    { id: "t", label: "Heater temperature", kind: "number", unit: "°C", min: 150, max: 180 },
    { id: "a", label: "Air pressure", kind: "number", unit: "bar", min: 5.5, max: 7 },
    { id: "p", label: "Sealing plate", kind: "photo", required: true },
    // Contracts §48: a Fail on "g" asks for a corrective work order; on "c" it does not.
    { id: "g", label: "Guards closed", kind: "pass_fail", fail_creates_wo: true },
    { id: "c", label: "Cables undamaged", kind: "pass_fail" },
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
    await s.runtime.outOfLimits.idle();
    s.destroy();
  }
});

async function settle(s: TestServer): Promise<void> {
  await s.runtime.pm.settled();
  await s.runtime.outOfLimits.idle();
  await s.runtime.notifier.idle();
}

function scan(s: TestServer, entity: string) {
  return [...s.runtime.authority.store.scan(entity)];
}

function correctives(s: TestServer, pmWoId: string) {
  return scan(s, "work_order")
    .filter((w) => w.fields.source_work_order_id === pmWoId)
    .sort((a, b) => (a.entity_id < b.entity_id ? -1 : 1));
}

function rejectedOps(s: TestServer): number {
  return (
    s.runtime.db.get<{ n: number }>(
      "SELECT count(*) AS n FROM ops WHERE json_extract(result, '$.status') = 'rejected'",
    )?.n ?? -1
  );
}

/** A weekly schedule with the typed checklist, assigned to `assignee`; the generated work order. */
async function setUp(s: TestServer, admin: TestClient, assignee: string) {
  const asset = await admin.node.localWrite({
    entity: "asset",
    kind: "create",
    payload: { site_id: mainSiteId(s), name: "Sealer 1" },
  });
  const start = s.clock.now() + 2 * DAY;
  const schedule = await admin.node.localWrite({
    entity: "pm_schedule",
    kind: "create",
    payload: {
      site_id: mainSiteId(s),
      asset_id: asset.entity_id,
      title: "Sealer heaters check",
      interval_count: 1,
      interval_unit: "week",
      mode: "floating",
      start_at: start,
      lead_days: 3,
      assignee_id: assignee,
      checklist: CHECKLIST,
    },
  });
  expect((await admin.sync()).push?.rejected).toEqual([]);
  await settle(s);
  const woId = pmWorkOrderId(schedule.entity_id, start);
  expect(s.runtime.authority.store.get("work_order", woId)?.fields.number).toBe("WO-1");
  return { asset: asset.entity_id, schedule: schedule.entity_id, woId };
}

async function answer(
  s: TestServer,
  who: TestClient,
  woId: string,
  fields: Record<string, unknown>,
): Promise<string> {
  const op = await who.node.localWrite({
    entity: "checklist_result",
    kind: "append",
    payload: { work_order_id: woId, ...fields },
  });
  const out = await who.sync();
  expect(out.push?.rejected).toEqual([]);
  await settle(s);
  return op.op_id;
}

describe("out of limits (contracts §38)", () => {
  it("a reading outside the limits: one corrective work order, a comment, the leads and the assignee told — never the actor", async () => {
    const s = await server();
    const admin = await pairClient(s, FIRST_INVITE);
    const mia = await inviteFor(admin, "Mia Manager", "manager");
    const tom = await pairClient(s, (await inviteFor(admin, "Tom Tech", "technician")).code);
    const { asset, woId } = await setUp(s, admin, tom.person_id);
    const events: unknown[] = [];
    s.runtime.outOfLimits.onChanged((e) => events.push(e));
    await tom.sync();

    // inside the limits: nothing follows
    await answer(s, tom, woId, { item_id: "t", value: 172 });
    expect(correctives(s, woId)).toEqual([]);

    // outside: the corrective, the comment, the notices (the ids derive from the answer row)
    const opId = await answer(s, tom, woId, { item_id: "t", value: 190 });
    const row = scan(s, "checklist_result").find((r) => r.cls === "row" && r.op_id === opId);
    const ids = outOfLimitsIds(woId, "t", opId, Number(row?.fields.at));
    const [corrective] = correctives(s, woId);
    expect(corrective?.entity_id).toBe(ids.work_order);
    expect(corrective?.fields).toMatchObject({
      number: "WO-2",
      type: "corrective",
      status: "open",
      priority: "high",
      site_id: mainSiteId(s),
      asset_id: asset,
      title: "Heater temperature: 190 °C (limits 150–180 °C)",
      description:
        "Out of limits on WO-1 (Sealer heaters check): Heater temperature read 190 °C, limits 150–180 °C.",
      source_work_order_id: woId,
    });
    expect(corrective?.fields.assignee_id).toBeUndefined();
    const log = s.runtime.authority.log.filter(
      (e) => e.op.entity_id === ids.work_order || e.op.entity_id === ids.comment,
    );
    expect(log.map((e) => [e.op.entity, e.op.kind, e.op.actor_id, e.op.node_id])).toEqual([
      ["work_order", "create", SYSTEM_ACTOR_ID, s.instanceId],
      ["comment", "append", SYSTEM_ACTOR_ID, s.instanceId],
    ]);
    const comment = s.runtime.authority.store.get("comment", ids.comment);
    expect(comment?.fields).toMatchObject({
      entity: "work_order",
      entity_id: woId,
      body: "Out of limits → WO-2 (Heater temperature: 190 °C, limits 150–180 °C)",
      by: SYSTEM_ACTOR_ID,
    });
    // the admin and Mia (site leads) are told; Tom wrote the answer and is not; no wo_comment
    const notices = scan(s, "notification").map((n) => ({
      id: n.entity_id,
      person: n.fields.person_id,
      kind: n.fields.kind,
      entity_id: n.fields.entity_id,
      params: n.fields.params,
    }));
    const limits = notices.filter((n) => n.kind === "checklist_out_of_limits");
    expect(limits.map((n) => n.person).sort()).toEqual([admin.person_id, mia.person_id].sort());
    for (const n of limits) {
      expect(n.id).toBe(ids.notification(String(n.person)));
      expect(n.entity_id).toBe(ids.work_order);
      expect(n.params).toEqual({
        number: "WO-2",
        title: "Heater temperature: 190 °C (limits 150–180 °C)",
        item: "Heater temperature",
        value: 190,
        unit: "°C",
        limits: "150–180 °C",
        pm_number: "WO-1",
      });
    }
    expect(notices.filter((n) => n.kind === "wo_comment")).toEqual([]);
    expect(events).toEqual([
      {
        work_order_id: woId,
        item_id: "t",
        result_op_id: opId,
        corrective_id: ids.work_order,
        created: true,
      },
    ]);

    // a corrected answer inside the limits creates nothing; a second reading outside is its own
    await answer(s, tom, woId, { item_id: "t", value: 175 });
    expect(correctives(s, woId)).toHaveLength(1);
    await answer(s, tom, woId, { item_id: "a", value: 4.8 });
    expect(correctives(s, woId).map((w) => w.fields.title)).toEqual([
      "Heater temperature: 190 °C (limits 150–180 °C)",
      "Air pressure: 4.8 bar (limits 5.5–7 bar)",
    ]);
    // the corrective reaches the technician's phone like any work order of the site
    await tom.sync();
    expect(tom.node.replica.get("work_order", ids.work_order)?.fields.source_work_order_id).toBe(
      woId,
    );
    expect(rejectedOps(s)).toBe(0);
  });

  it("a restart, a sweep and a second runner write nothing twice", async () => {
    let s = await server();
    const admin = await pairClient(s, FIRST_INVITE);
    const tom = await pairClient(s, (await inviteFor(admin, "Tom Tech", "technician")).code);
    const { woId } = await setUp(s, admin, tom.person_id);
    await tom.sync();
    await answer(s, tom, woId, { item_id: "t", value: 200 });
    await answer(s, tom, woId, { item_id: "a", value: 9 });
    expect(correctives(s, woId)).toHaveLength(2);
    const before = s.runtime.authority.seq_high;

    expect(await s.runtime.outOfLimits.runNow()).toBe(2);
    await settle(s);
    expect(s.runtime.authority.seq_high).toBe(before);

    s = await s.reopen();
    servers.push(s);
    await settle(s);
    expect(s.runtime.authority.seq_high).toBe(before);

    const other = new OutOfLimitsRule({
      state: () => s.runtime.authority.store,
      push: (writes) => s.runtime.instanceOps(writes),
      notify: (drafts) => s.runtime.notifier.notify(drafts),
      clock: s.clock,
    });
    await Promise.all([s.runtime.outOfLimits.runNow(), other.runNow()]);
    await settle(s);
    expect(s.runtime.authority.seq_high).toBe(before);
    expect(correctives(s, woId)).toHaveLength(2);
    expect(rejectedOps(s)).toBe(0);
  });

  it("Done waits for the required photo, which rides the blob queue as an attachment plus the answer", async () => {
    const s = await server();
    const admin = await pairClient(s, FIRST_INVITE);
    const tom = await pairClient(s, (await inviteFor(admin, "Tom Tech", "technician")).code);
    const { woId } = await setUp(s, admin, tom.person_id);
    await tom.sync();
    await tom.node.localWrite({
      entity: "work_order",
      entity_id: woId,
      kind: "update",
      payload: { status: "in_progress" },
    });
    expect((await tom.sync()).push?.rejected).toEqual([]);
    s.clock.advance(60_000);
    await tom.node.localWrite({
      entity: "work_order",
      entity_id: woId,
      kind: "update",
      payload: { status: "done", closed_at: s.clock.now(), closed_by: tom.person_id },
    });
    const refused = await tom.sync();
    expect(refused.push?.rejected.map((r) => r.reason)).toEqual(["checklist_incomplete: p"]);
    // the photo: the attachment and the answer naming the same hash, in one push
    const sha = "e".repeat(64);
    await tom.node.localWrite({
      entity: "attachment_link",
      kind: "append",
      payload: { blob_sha: sha, entity: "work_order", entity_id: woId, kind: "photo" },
    });
    await tom.node.localWrite({
      entity: "checklist_result",
      kind: "append",
      payload: { work_order_id: woId, item_id: "p", blob_sha: sha },
    });
    s.clock.advance(60_000);
    await tom.node.localWrite({
      entity: "work_order",
      entity_id: woId,
      kind: "update",
      payload: { status: "done", closed_at: s.clock.now(), closed_by: tom.person_id },
    });
    expect((await tom.sync()).push?.rejected).toEqual([]);
    expect(s.runtime.authority.store.get("work_order", woId)?.fields.status).toBe("done");
    await settle(s);
    expect(correctives(s, woId)).toEqual([]);
  });

  it("a Fail on a pass/fail item with the flag (contracts §48): the corrective titled Failed, the comment, the notices with reason failed; a Fail without the flag and a Pass do nothing; nothing twice", async () => {
    const s = await server();
    const admin = await pairClient(s, FIRST_INVITE);
    const mia = await inviteFor(admin, "Mia Manager", "manager");
    const tom = await pairClient(s, (await inviteFor(admin, "Tom Tech", "technician")).code);
    const { asset, woId } = await setUp(s, admin, tom.person_id);
    const events: unknown[] = [];
    s.runtime.outOfLimits.onChanged((e) => events.push(e));
    await tom.sync();

    // a Fail on an item without the flag and a Pass on the flagged one: nothing follows
    await answer(s, tom, woId, { item_id: "c", pass: false });
    await answer(s, tom, woId, { item_id: "g", pass: true });
    expect(correctives(s, woId)).toEqual([]);
    expect(events).toEqual([]);

    // the Fail: the corrective, the comment, the notices (the ids derive from the answer row —
    // the web app derives the corrective's the same way and links it as soon as it arrives)
    const opId = await answer(s, tom, woId, { item_id: "g", pass: false });
    const row = scan(s, "checklist_result").find((r) => r.cls === "row" && r.op_id === opId);
    const at = Number(row?.fields.at);
    const ids = outOfLimitsIds(woId, "g", opId, at);
    expect(await correctiveWorkOrderId(woId, "g", opId, at)).toBe(ids.work_order);
    const [corrective] = correctives(s, woId);
    expect(corrective?.entity_id).toBe(ids.work_order);
    expect(corrective?.fields).toMatchObject({
      number: "WO-2",
      type: "corrective",
      status: "open",
      priority: "high",
      site_id: mainSiteId(s),
      asset_id: asset,
      title: "Failed: Guards closed — Sealer 1",
      description: "Checklist item failed on WO-1 (Sealer heaters check): Guards closed.",
      source_work_order_id: woId,
    });
    expect(corrective?.fields.assignee_id).toBeUndefined();
    const log = s.runtime.authority.log.filter(
      (e) => e.op.entity_id === ids.work_order || e.op.entity_id === ids.comment,
    );
    expect(log.map((e) => [e.op.entity, e.op.kind, e.op.actor_id, e.op.node_id])).toEqual([
      ["work_order", "create", SYSTEM_ACTOR_ID, s.instanceId],
      ["comment", "append", SYSTEM_ACTOR_ID, s.instanceId],
    ]);
    expect(s.runtime.authority.store.get("comment", ids.comment)?.fields).toMatchObject({
      entity: "work_order",
      entity_id: woId,
      body: "Failed → WO-2 (Guards closed)",
      by: SYSTEM_ACTOR_ID,
    });
    const notices = scan(s, "notification").map((n) => ({
      id: n.entity_id,
      person: n.fields.person_id,
      kind: n.fields.kind,
      entity_id: n.fields.entity_id,
      params: n.fields.params,
    }));
    const failed = notices.filter((n) => n.kind === "checklist_out_of_limits");
    expect(failed.map((n) => n.person).sort()).toEqual([admin.person_id, mia.person_id].sort());
    for (const n of failed) {
      expect(n.id).toBe(ids.notification(String(n.person)));
      expect(n.entity_id).toBe(ids.work_order);
      expect(n.params).toEqual({
        number: "WO-2",
        title: "Failed: Guards closed — Sealer 1",
        item: "Guards closed",
        asset: "Sealer 1",
        pm_number: "WO-1",
        reason: "failed",
      });
    }
    expect(notices.filter((n) => n.kind === "wo_comment")).toEqual([]);
    expect(events).toEqual([
      {
        work_order_id: woId,
        item_id: "g",
        result_op_id: opId,
        corrective_id: ids.work_order,
        created: true,
      },
    ]);

    // a Pass afterwards creates nothing; a second Fail is its own answer with its own corrective
    await answer(s, tom, woId, { item_id: "g", pass: true });
    expect(correctives(s, woId)).toHaveLength(1);
    await answer(s, tom, woId, { item_id: "g", pass: false });
    expect(correctives(s, woId).map((w) => w.fields.title)).toEqual([
      "Failed: Guards closed — Sealer 1",
      "Failed: Guards closed — Sealer 1",
    ]);
    // a sweep and a restart write nothing twice
    const before = s.runtime.authority.seq_high;
    expect(await s.runtime.outOfLimits.runNow()).toBe(2);
    await settle(s);
    expect(s.runtime.authority.seq_high).toBe(before);
    const reopened = await s.reopen();
    servers.push(reopened);
    await settle(reopened);
    expect(reopened.runtime.authority.seq_high).toBe(before);
    expect(correctives(reopened, woId)).toHaveLength(2);
    expect(rejectedOps(reopened)).toBe(0);
  });

  it("a contractor's out-of-limits and Fail answers name the contractor in the notices (contracts §114.5); the other notices of the case stay as they were", async () => {
    const s = await server();
    const admin = await pairClient(s, FIRST_INVITE);
    const mia = await inviteFor(admin, "Mia Manager", "manager");
    const tom = await pairClient(s, (await inviteFor(admin, "Tom Tech", "technician")).code);
    const { woId } = await setUp(s, admin, tom.person_id);
    await tom.sync();
    // a link for a free name: the answers come through the signer node as that contractor person
    const made = await admin.fetch(`/api/work-orders/${woId}/contractor-links`, {
      method: "POST",
      body: JSON.stringify({ name: "Acme Electric", expires_days: 7 }),
    });
    expect(made.status).toBe(201);
    const { token } = (await made.json()) as { token: string };
    const post = async (body: Record<string, unknown>) => {
      const res = await s.app.request(`/api/contractor/${token}/answers`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      expect(res.status).toBe(200);
      await settle(s);
    };
    await post({ item_id: "t", value: "190" });
    await post({ item_id: "g", pass: false });

    const notices = scan(s, "notification")
      .filter((n) => n.fields.kind === "checklist_out_of_limits")
      .map((n) => ({ person: n.fields.person_id, params: n.fields.params }));
    // the leads and the assignee are told of each answer; the contractor is none of them
    const told = [admin.person_id, mia.person_id, tom.person_id].sort();
    const people = (reading: boolean) =>
      notices
        .filter((n) => ((n.params as { reason?: string }).reason === "failed") !== reading)
        .map((n) => n.person)
        .sort();
    expect(people(true)).toEqual(told);
    expect(people(false)).toEqual(told);
    for (const n of notices) {
      expect(n.params).toMatchObject({ by: "Acme Electric", by_kind: "contractor" });
    }
    expect(
      notices.find((n) => (n.params as { reason?: string }).reason !== "failed")?.params,
    ).toEqual({
      number: "WO-2",
      title: "Heater temperature: 190 °C (limits 150–180 °C)",
      item: "Heater temperature",
      value: 190,
      unit: "°C",
      limits: "150–180 °C",
      pm_number: "WO-1",
      by: "Acme Electric",
      by_kind: "contractor",
    });
    expect(
      notices.find((n) => (n.params as { reason?: string }).reason === "failed")?.params,
    ).toEqual({
      number: "WO-3",
      title: "Failed: Guards closed — Sealer 1",
      item: "Guards closed",
      asset: "Sealer 1",
      pm_number: "WO-1",
      reason: "failed",
      by: "Acme Electric",
      by_kind: "contractor",
    });
    expect(rejectedOps(s)).toBe(0);
  });

  it("contracts §58.1, §59.1: an answer to a hidden item never acts; an offline Fail loses to a newer Pass from the web, and the follow-up's answer is spent — Fail again shows it empty, answered again it acts", async () => {
    const s = await server();
    const admin = await pairClient(s, FIRST_INVITE);
    const tom = await pairClient(s, (await inviteFor(admin, "Tom Tech", "technician")).code);
    const checklist = {
      version: 1,
      items: [
        { id: "g", label: "Guard intact?", kind: "pass_fail" },
        {
          id: "t",
          label: "Gap after the fix",
          kind: "number",
          unit: "mm",
          max: 2,
          show_if: { item: "g", answer: "fail" },
        },
      ],
    };
    const newWo = async (title: string) => {
      const wo = await admin.node.localWrite({
        entity: "work_order",
        kind: "create",
        payload: { site_id: mainSiteId(s), title, checklist_snapshot: checklist },
      });
      expect((await admin.sync()).push?.rejected).toEqual([]);
      await settle(s);
      await tom.sync();
      return wo.entity_id;
    };

    // an out-of-limits answer while its item is hidden: accepted, nothing follows
    const first = await newWo("Door guard A");
    await answer(s, tom, first, { item_id: "t", value: 5 });
    expect(scan(s, "checklist_result")).toHaveLength(1);
    expect(correctives(s, first)).toEqual([]);
    // the Fail shows the item: the rule re-runs over the work order's answers and acts on it
    await answer(s, tom, first, { item_id: "g", pass: false });
    expect(correctives(s, first).map((w) => w.fields.title)).toEqual([
      "Gap after the fix: 5 mm (limits ≤ 2 mm)",
    ]);
    // a Pass hides it again: the corrective stays, a new hidden answer makes none
    await answer(s, tom, first, { item_id: "g", pass: true });
    await answer(s, tom, first, { item_id: "t", value: 9 });
    expect(correctives(s, first)).toHaveLength(1);

    // PHONE_TEST 91: the phone answers Fail and the follow-up offline; the web's Pass is newer
    // (explicit times: the clients stamp `at` from the wall clock, the same millisecond here)
    const second = await newWo("Door guard B");
    const t0 = Date.now();
    await tom.node.localWrite({
      entity: "checklist_result",
      kind: "append",
      payload: { work_order_id: second, item_id: "g", pass: false, at: t0 + 1_000 },
    });
    await tom.node.localWrite({
      entity: "checklist_result",
      kind: "append",
      payload: { work_order_id: second, item_id: "t", value: 7, at: t0 + 2_000 },
    });
    await answer(s, admin, second, { item_id: "g", pass: true, at: t0 + 3_000 });
    expect((await tom.sync()).push?.rejected).toEqual([]);
    await settle(s);
    expect(correctives(s, second)).toEqual([]);
    // a restart's sweep acts on nothing hidden either
    const before = s.runtime.authority.seq_high;
    const reopened = await s.reopen();
    servers.push(reopened);
    await settle(reopened);
    expect(reopened.runtime.authority.seq_high).toBe(before);
    expect(correctives(reopened, second)).toEqual([]);
    expect(rejectedOps(reopened)).toBe(0);
  });

  it("contracts §59.1 (PHONE_TEST 91): after the race, Fail again shows the follow-up empty and nothing acts; answered out of limits again, the corrective appears — and stays when a Pass hides it", async () => {
    const s = await server();
    const admin = await pairClient(s, FIRST_INVITE);
    const tom = await pairClient(s, (await inviteFor(admin, "Tom Tech", "technician")).code);
    const wo = await admin.node.localWrite({
      entity: "work_order",
      kind: "create",
      payload: {
        site_id: mainSiteId(s),
        title: "Door guard C",
        checklist_snapshot: {
          version: 1,
          items: [
            { id: "g", label: "Guard intact?", kind: "pass_fail" },
            {
              id: "t",
              label: "Gap after the fix",
              kind: "number",
              unit: "mm",
              max: 2,
              show_if: { item: "g", answer: "fail" },
            },
          ],
        },
      },
    });
    expect((await admin.sync()).push?.rejected).toEqual([]);
    await settle(s);
    await tom.sync();
    const id = wo.entity_id;
    const t0 = Date.now();
    await tom.node.localWrite({
      entity: "checklist_result",
      kind: "append",
      payload: { work_order_id: id, item_id: "g", pass: false, at: t0 + 1_000 },
    });
    await tom.node.localWrite({
      entity: "checklist_result",
      kind: "append",
      payload: { work_order_id: id, item_id: "t", value: 5, at: t0 + 2_000 },
    });
    await answer(s, admin, id, { item_id: "g", pass: true, at: t0 + 3_000 });
    expect((await tom.sync()).push?.rejected).toEqual([]);
    await settle(s);
    expect(correctives(s, id)).toEqual([]);
    // Fail again: the follow-up shows, but its answer was spent by the Pass — nothing acts
    await answer(s, admin, id, { item_id: "g", pass: false, at: t0 + 4_000 });
    expect(correctives(s, id)).toEqual([]);
    // answered again out of limits: the corrective
    const again = await answer(s, tom, id, { item_id: "t", value: 5, at: t0 + 5_000 });
    expect(correctives(s, id).map((w) => w.entity_id)).toEqual([
      outOfLimitsIds(id, "t", again, t0 + 5_000).work_order,
    ]);
    // a Pass hides it again: the corrective stays; a restart's sweep writes nothing more
    await answer(s, admin, id, { item_id: "g", pass: true, at: t0 + 6_000 });
    expect(correctives(s, id)).toHaveLength(1);
    const before = s.runtime.authority.seq_high;
    const reopened = await s.reopen();
    servers.push(reopened);
    await settle(reopened);
    expect(reopened.runtime.authority.seq_high).toBe(before);
    expect(correctives(reopened, id)).toHaveLength(1);
    expect(rejectedOps(reopened)).toBe(0);
  });
});
