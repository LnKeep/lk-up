// The approvals rule on the server runtime (contracts §78.4): a request tells the site's managers
// and admins (never the asker); an approval of a work order held with `waiting_approval` puts it
// back where the hold came from with a transition `approved` and tells the asker and the assignee
// (never the decider); a rejection tells them with its note and changes nothing; ids derive from
// the approval's op id, so a restart, a sweep and a second runner write nothing twice; a missed
// return (the rule silent meanwhile) is made by the start sweep.

import { afterEach, describe, expect, it } from "vitest";
import { ApprovalsRule, approvalIds } from "./approvals.ts";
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

const servers: TestServer[] = [];
async function server(): Promise<TestServer> {
  const s = await createTestServer();
  servers.push(s);
  return s;
}
afterEach(async () => {
  for (const s of servers.splice(0)) {
    await s.runtime.pm.settled();
    await s.runtime.approvals.idle();
    s.destroy();
  }
});

async function settle(s: TestServer): Promise<void> {
  await s.runtime.pm.settled();
  await s.runtime.approvals.idle();
  await s.runtime.notifier.idle();
}

function scan(s: TestServer, entity: string) {
  return [...s.runtime.authority.store.scan(entity)];
}

function status(s: TestServer, id: string): unknown {
  return s.runtime.authority.store.get("work_order", id)?.fields.status ?? "open";
}

function notices(s: TestServer, kind: string) {
  return scan(s, "notification")
    .filter((n) => n.fields.kind === kind)
    .map((n) => ({
      id: n.entity_id,
      person: n.fields.person_id as string,
      entity_id: n.fields.entity_id,
      params: n.fields.params as Record<string, unknown>,
    }))
    .sort((a, b) => (a.person < b.person ? -1 : 1));
}

async function push(s: TestServer, who: TestClient): Promise<void> {
  const out = await who.sync();
  expect(out.push?.rejected).toEqual([]);
  await settle(s);
}

/** A plant with a threshold of 100, Tom at 60 an hour, a work order of 3 hours assigned to him. */
async function plant() {
  const s = await server();
  const admin = await pairClient(s, FIRST_INVITE);
  const mia = await inviteFor(admin, "Mia Manager", "manager");
  const tomInvite = await inviteFor(admin, "Tom Tech", "technician");
  const tom = await pairClient(s, tomInvite.code);
  const org = scan(s, "org")[0];
  if (!org) throw new Error("no org");
  await admin.node.localWrite({
    entity: "org",
    entity_id: org.entity_id,
    kind: "update",
    payload: { settings: { approval_over: 100 } },
  });
  await admin.node.localWrite({
    entity: "person",
    entity_id: tom.person_id,
    kind: "update",
    payload: { hourly_rate: 60 },
  });
  const wo = await admin.node.localWrite({
    entity: "work_order",
    kind: "create",
    payload: {
      site_id: mainSiteId(s),
      title: "Gearbox rebuild",
      assignee_id: tom.person_id,
      estimate_min: 180,
    },
  });
  await push(s, admin);
  await tom.sync();
  return { s, admin, mia, tom, woId: wo.entity_id };
}

/** Ask for approval as the card does: the request, the hold, its transition — one push. */
async function ask(s: TestServer, who: TestClient, woId: string): Promise<string> {
  const from = String(status(s, woId) ?? "open");
  const op = await who.node.localWrite({
    entity: "approval",
    kind: "append",
    payload: { work_order_id: woId, site_id: mainSiteId(s), decision: "requested", amount: 180 },
  });
  await who.node.localWrite({
    entity: "work_order",
    entity_id: woId,
    kind: "update",
    payload: { status: "on_hold", hold_reason: "waiting_approval" },
  });
  await who.node.localWrite({
    entity: "wo_status_transition",
    kind: "append",
    payload: {
      work_order_id: woId,
      from_status: from,
      to_status: "on_hold",
      reason: "waiting_approval",
    },
  });
  await push(s, who);
  return op.entity_id;
}

async function decide(
  s: TestServer,
  who: TestClient,
  woId: string,
  decision: "approved" | "rejected",
  extra: Record<string, unknown>,
) {
  const op = await who.node.localWrite({
    entity: "approval",
    kind: "append",
    payload: { work_order_id: woId, site_id: mainSiteId(s), decision, ...extra },
  });
  await push(s, who);
  return op;
}

async function move(s: TestServer, who: TestClient, woId: string, to: string) {
  const from = String(status(s, woId) ?? "open");
  await who.node.localWrite({
    entity: "work_order",
    entity_id: woId,
    kind: "update",
    payload: { status: to, ...(from === "on_hold" ? { hold_reason: null } : {}) },
  });
  await who.node.localWrite({
    entity: "wo_status_transition",
    kind: "append",
    payload: { work_order_id: woId, from_status: from, to_status: to, reason: null },
  });
  const out = await who.sync();
  await settle(s);
  return out.push?.rejected ?? [];
}

describe("approvals (contracts §78.4)", () => {
  it("a request tells the leads; an approval puts the work order back and tells the asker; a rejection tells with its note", async () => {
    const { s, admin, mia, tom, woId } = await plant();
    // over the threshold: the start is refused
    const refused = await move(s, tom, woId, "in_progress");
    expect(refused.map((r) => r.reason)).toContain("approval_required");
    expect(status(s, woId)).toBe("open");

    const requestId = await ask(s, tom, woId);
    expect(status(s, woId)).toBe("on_hold");
    const requested = notices(s, "wo_approval_requested");
    expect(requested.map((n) => n.person)).toEqual([admin.person_id, mia.person_id].sort());
    const requestRow = s.runtime.authority.store.get("approval", requestId);
    const requestOp = requestRow?.cls === "row" ? requestRow.op_id : "";
    for (const n of requested) {
      expect(n.id).toBe(
        approvalIds(requestOp, Number(requestRow?.fields.at)).notification(n.person),
      );
      expect(n.entity_id).toBe(woId);
      expect(n.params).toMatchObject({ number: "WO-1", title: "Gearbox rebuild", by: "Tom Tech" });
    }

    // the admin approves: back to open with a transition `approved`, Tom told, the admin not
    const approval = await decide(s, admin, woId, "approved", { amount: 180 });
    expect(status(s, woId)).toBe("open");
    const ids = approvalIds(approval.op_id, Number(approval.payload.at));
    const transition = s.runtime.authority.store.get("wo_status_transition", ids.transition);
    expect(transition?.fields).toMatchObject({
      work_order_id: woId,
      from_status: "on_hold",
      to_status: "open",
      reason: "approved",
      by: SYSTEM_ACTOR_ID,
    });
    expect(s.runtime.authority.store.get("work_order", woId)?.fields.hold_reason).toBeNull();
    const decided = notices(s, "wo_approval_decided");
    expect(decided.map((n) => n.person)).toEqual([tom.person_id]);
    expect(decided[0]?.params).toMatchObject({ decision: "approved", number: "WO-1" });
    await tom.sync();
    expect(await move(s, tom, woId, "in_progress")).toEqual([]);

    // in progress, the cost grows; a hold for approval comes back to in_progress
    await tom.node.localWrite({
      entity: "additional_cost",
      kind: "append",
      payload: { site_id: mainSiteId(s), work_order_id: woId, amount: 500, label: "Crane hire" },
    });
    await push(s, tom);
    await ask(s, tom, woId);
    await decide(s, admin, woId, "rejected", { note: "Not this quarter" });
    expect(status(s, woId)).toBe("on_hold");
    const rejected = notices(s, "wo_approval_decided").filter(
      (n) => n.params.decision === "rejected",
    );
    expect(rejected.map((n) => n.person)).toEqual([tom.person_id]);
    expect(rejected[0]?.params.reason).toBe("Not this quarter");
    // an approval below the expected cost cannot bring it back to in_progress
    await decide(s, admin, woId, "approved", { amount: 600 });
    expect(status(s, woId)).toBe("on_hold");
    await decide(s, admin, woId, "approved", { amount: 680 });
    expect(status(s, woId)).toBe("in_progress");
    // Mia was never told of a decision
    expect(notices(s, "wo_approval_decided").some((n) => n.person === mia.person_id)).toBe(false);

    // a restart, a sweep and a second runner write nothing more
    const before = s.runtime.authority.seq_high;
    expect(await s.runtime.approvals.runNow()).toBe(0);
    const reopened = await s.reopen();
    servers.push(reopened);
    await settle(reopened);
    expect(reopened.runtime.authority.seq_high).toBe(before);
    const other = new ApprovalsRule({
      state: () => reopened.runtime.authority.store,
      push: (writes) => reopened.runtime.instanceOps(writes),
      notify: (drafts) => reopened.runtime.notifier.notify(drafts),
      clock: reopened.clock,
    });
    await Promise.all([reopened.runtime.approvals.runNow(), other.runNow()]);
    await settle(reopened);
    expect(reopened.runtime.authority.seq_high).toBe(before);
  });

  it("an approval the rule missed is made by the start sweep, once, with its notices", async () => {
    const { s, admin, tom, woId } = await plant();
    await ask(s, tom, woId);
    s.runtime.approvals.mute(true);
    const approval = await decide(s, admin, woId, "approved", { amount: 180 });
    expect(status(s, woId)).toBe("on_hold");
    expect(notices(s, "wo_approval_decided")).toEqual([]);
    s.runtime.approvals.mute(false);

    const reopened = await s.reopen();
    servers.push(reopened);
    await settle(reopened);
    expect(status(reopened, woId)).toBe("open");
    const ids = approvalIds(approval.op_id, Number(approval.payload.at));
    expect(
      reopened.runtime.authority.store.get("wo_status_transition", ids.transition),
    ).toBeDefined();
    expect(notices(reopened, "wo_approval_decided").map((n) => n.person)).toEqual([tom.person_id]);
    const after = reopened.runtime.authority.seq_high;
    expect(await reopened.runtime.approvals.runNow()).toBe(0);
    await settle(reopened);
    expect(reopened.runtime.authority.seq_high).toBe(after);
  });

  it("a manager's pre-emptive approval of an open work order changes no status", async () => {
    const { s, admin, tom, woId } = await plant();
    await decide(s, admin, woId, "approved", { amount: 200 });
    expect(status(s, woId)).toBe("open");
    expect(notices(s, "wo_approval_decided").map((n) => n.person)).toEqual([tom.person_id]);
    await tom.sync();
    expect(await move(s, tom, woId, "in_progress")).toEqual([]);
  });
});
