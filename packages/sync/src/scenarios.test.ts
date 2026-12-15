// Plan 6, phase 1 scenarios 1-3 and 5-8, run in process against the pure core over the real
// matrix of @lkup/schema (the same steps the two-phone prototype runs over HTTPS).

import { describe, expect, it } from "vitest";
import type { Authority } from "./authority.ts";
import type { ClientNode } from "./client.ts";
import {
  actor,
  createClient,
  createStand,
  ManualClock,
  pushAccepted,
  restoreStand,
  SITE_1,
  SITE_2,
  type Stand,
  syncOnce,
  type TestNode,
} from "./testkit.ts";

interface Rig {
  stand: Stand;
  clock: ManualClock;
  authority: Authority;
  /** The first admin: people and memberships are changed through its ops. */
  system: TestNode;
  manager: ClientNode;
  technician: ClientNode;
  operator: ClientNode;
  all: ClientNode[];
}

async function rig(seed: number, opts: { operatorSites?: string[] } = {}): Promise<Rig> {
  const clock = new ManualClock();
  const stand = await createStand({ seed, clock });
  const manager = await createClient(stand, {
    seed: seed + 1,
    actor: actor(`m${seed}`, "manager", [SITE_1, SITE_2]),
  });
  const technician = await createClient(stand, {
    seed: seed + 2,
    actor: actor(`t${seed}`, "technician", [SITE_1]),
  });
  const operator = await createClient(stand, {
    seed: seed + 3,
    actor: actor(`o${seed}`, "operator", opts.operatorSites ?? [SITE_1]),
  });
  const all = [manager, technician, operator];
  for (const c of all) await syncOnce(c, stand.authority); // bootstrap
  return {
    stand,
    clock,
    authority: stand.authority,
    system: stand.system,
    manager,
    technician,
    operator,
    all,
  };
}

async function syncAll(r: Rig, rounds = 2): Promise<void> {
  for (let i = 0; i < rounds; i++) {
    for (const c of r.all) await syncOnce(c, r.authority);
  }
}

function expectConverged(r: Rig): void {
  for (const c of r.all) {
    const actorCtx = r.authority.getActor(c.activeActor ?? "");
    if (!actorCtx) throw new Error("actor");
    expect(c.pendingOps()).toEqual([]);
    expect(c.replica.snapshot()).toEqual(r.authority.projectionFor(actorCtx));
  }
}

/** A work order by `by`, assigned to the technician unless `extra` says otherwise. */
async function newWorkOrder(r: Rig, by: ClientNode, extra: Record<string, unknown> = {}) {
  const op = await by.localWrite({
    entity: "work_order",
    kind: "create",
    payload: {
      title: "pump",
      status: "open",
      site_id: SITE_1,
      assignee_id: r.technician.activeActor,
      ...extra,
    },
  });
  await syncAll(r);
  r.clock.advance(1000);
  return op.entity_id;
}

const workOrdersOf = (c: ClientNode) =>
  c.replica
    .states()
    .filter((s) => s.entity === "work_order")
    .map((s) => s.entity_id);

describe("phase-1 scenarios (plan 6)", () => {
  it("(1) two nodes edit the same work order offline and converge, with a conflict note", async () => {
    for (const managerFirst of [true, false]) {
      const r = await rig(managerFirst ? 100 : 101);
      const wo = await newWorkOrder(r, r.manager);
      // both offline
      await r.manager.localWrite({
        entity: "work_order",
        entity_id: wo,
        kind: "update",
        payload: { title: "manager title", priority: "high" },
      });
      r.clock.advance(60_000);
      await r.technician.localWrite({
        entity: "work_order",
        entity_id: wo,
        kind: "update",
        payload: { title: "technician title", status: "in_progress" },
      });
      expect(r.manager.get("work_order", wo)?.fields.title).toBe("manager title");
      expect(r.technician.get("work_order", wo)?.fields.title).toBe("technician title");
      // back online, in either order
      const order = managerFirst ? [r.manager, r.technician] : [r.technician, r.manager];
      for (const c of order) await syncOnce(c, r.authority);
      await syncAll(r);
      expectConverged(r);
      const final = r.authority.store.get("work_order", wo);
      expect(final?.fields).toMatchObject({
        title: "technician title", // later HLC wins per field
        priority: "high", // untouched by the technician: the manager's value stays
        status: "in_progress",
      });
      // exactly one conflict, whatever the order: the manager's title, written without seeing
      // the technician's; the status change was sequential (it saw the create) and is not one,
      // and the `updated_at` both carry never counts
      expect(r.authority.store.conflictNotes.map((n) => n.field)).toEqual(["title"]);
      expect(r.authority.store.conflictNotes[0]?.losing_value).toBe("manager title");
      expect(r.manager.replica.conflictNotes.map((n) => n.field)).toEqual(["title"]);
      expect(r.manager.attention()).toEqual([]);
      expect(r.technician.attention()).toEqual([]);
    }
  });

  it("(2) permission revoked: the record is forgotten and the queued edit lands in Needs attention", async () => {
    const r = await rig(200);
    const wo = await newWorkOrder(r, r.manager);
    expect(r.technician.replica.get("work_order", wo)).toBeDefined();
    // offline edit by the technician
    await r.technician.localWrite({
      entity: "work_order",
      entity_id: wo,
      kind: "update",
      payload: { priority: "low" },
    });
    // meanwhile the admin moves the technician to another site: the membership ops (a membership
    // keeps its site, contracts §127.6, so the move is a delete and a create), from which the
    // authority re-derives the actor (contracts §1)
    const membership = [...r.authority.store.scan("membership")].find(
      (m) => m.fields.person_id === r.technician.activeActor && m.fields.site_id === SITE_1,
    );
    if (!membership) throw new Error("membership");
    await pushAccepted(r.authority, r.system, [
      await r.system.op("membership", membership.entity_id, "delete", {}),
      await r.system.op("membership", r.system.newId(), "create", {
        person_id: r.technician.activeActor,
        site_id: SITE_2,
        role: membership.fields.role,
      }),
    ]);
    expect(r.authority.getActor(r.technician.activeActor ?? "")?.site_ids).toEqual([SITE_2]);
    await syncOnce(r.technician, r.authority);
    expect(r.technician.replica.get("work_order", wo)).toBeUndefined(); // forget
    expect(r.technician.replica.get("site", SITE_1)).toBeUndefined(); // and the site itself
    expect(r.technician.get("work_order", wo)).toBeUndefined(); // the pending op left the outbox
    expect(r.technician.pendingOps()).toEqual([]);
    expect(r.technician.attention().map((a) => a.reason)).toEqual([
      "work_order row is outside the actor's sites",
    ]);
    await syncAll(r);
    expectConverged(r);

    // the same through a work order op: the manager reassigns the operator's work order
    const r2 = await rig(201);
    const mine = await newWorkOrder(r2, r2.manager, { assignee_id: r2.operator.activeActor });
    expect(r2.operator.replica.get("work_order", mine)).toBeDefined();
    await r2.manager.localWrite({
      entity: "work_order",
      entity_id: mine,
      kind: "update",
      payload: { assignee_id: r2.technician.activeActor },
    });
    await syncAll(r2);
    expect(r2.operator.replica.get("work_order", mine)).toBeUndefined();
    expectConverged(r2);
  });

  it("(3) a stale status transition is rejected and can be fixed and retried or discarded", async () => {
    const r = await rig(300);
    const wo = await newWorkOrder(r, r.manager);
    await r.manager.localWrite({
      entity: "work_order",
      entity_id: wo,
      kind: "update",
      payload: { status: "in_progress" },
    });
    r.clock.advance(1000);
    await r.technician.localWrite({
      entity: "work_order",
      entity_id: wo,
      kind: "update",
      payload: { status: "in_progress" },
    });
    await syncOnce(r.manager, r.authority);
    await syncOnce(r.technician, r.authority);
    const [item] = r.technician.attention();
    expect(item?.reason).toBe("transition in_progress -> in_progress is not allowed");
    // the view shows the server's truth, not the rejected write
    expect(r.technician.get("work_order", wo)?.fields.status).toBe("in_progress");
    // fix and retry: on_hold (with its reason) is a valid next step
    const retried = await r.technician.retry(item?.op.op_id ?? "", () => ({
      status: "on_hold",
      hold_reason: "waiting_parts",
    }));
    expect(r.technician.attention()).toEqual([]);
    expect(retried.payload).toMatchObject({ status: "on_hold", hold_reason: "waiting_parts" });
    await syncAll(r);
    expect(r.authority.store.get("work_order", wo)?.fields.status).toBe("on_hold");
    expectConverged(r);
    // discard path: the operator may not touch a work order that is not assigned to them
    await r.operator.localWrite({
      entity: "work_order",
      entity_id: wo,
      kind: "update",
      payload: { title: "operator cannot" },
    });
    await syncOnce(r.operator, r.authority);
    expect(r.operator.attention().map((a) => a.reason)).toEqual([
      "operator may only update work orders assigned to them or they help on",
    ]);
    r.operator.discard(r.operator.attention()[0]?.op.op_id ?? "");
    expect(r.operator.attention()).toEqual([]);
    expect(r.operator.needsAttention[0]?.status).toBe("discarded");
  });

  it("(5) restore without journal: clients bring back the lost tail in order, unsent ops are validated, gaps reported", async () => {
    // the operator belongs to both sites, so a work order on site 2 assigned to them is
    // something the technician (site 1 only) never sees
    const r = await rig(500, { operatorSites: [SITE_1, SITE_2] });
    const wo1 = await newWorkOrder(r, r.manager); // WO-1
    const snapshot = r.authority.snapshot(); // backup taken here
    const wo2 = await newWorkOrder(r, r.manager); // WO-2, lost with the disk
    await r.technician.localWrite({
      entity: "work_order",
      entity_id: wo1,
      kind: "update",
      payload: { status: "in_progress" },
    });
    await syncAll(r);
    // WO-3 on site 2, assigned to the operator: visible to the manager and the operator only
    const wo3 = await newWorkOrder(r, r.manager, {
      site_id: SITE_2,
      assignee_id: r.operator.activeActor,
    });
    await r.operator.localWrite({
      entity: "comment",
      kind: "append",
      payload: { entity: "work_order", entity_id: wo3, body: "still broken" },
    });
    await syncOnce(r.operator, r.authority);
    await syncOnce(r.operator, r.authority);
    // one more op everyone can see, so the technician holds a receipt *after* the comment's seq
    await r.manager.localWrite({
      entity: "work_order",
      entity_id: wo1,
      kind: "update",
      payload: { title: "renamed" },
    });
    await syncAll(r);
    const before = r.authority.store.snapshot();
    const oldSeqHigh = r.authority.seq_high;

    // the server dies; a new one is restored from the snapshot with the same instance key
    const restored = (await restoreStand(r.stand, snapshot, { seed: 1 })).authority;
    expect(restored.store.get("work_order", wo2)).toBeUndefined();
    // an unsent op written while the server was down
    await r.technician.localWrite({
      entity: "comment",
      kind: "append",
      payload: { entity: "work_order", entity_id: wo1, body: "written during the outage" },
    });
    // the technician comes back first: it never received the site-2 work order nor the comment on
    // it, so those two sequence numbers are known gaps until a device that holds them returns
    const t = await syncOnce(r.technician, restored);
    expect(t.recovered?.restored).toBeGreaterThan(0);
    expect(t.recovered?.revalidated.accepted).toBe(1);
    expect(t.recovered?.known_gaps.count).toBe(2);
    const m = await syncOnce(r.manager, restored);
    expect(m.recovered?.known_gaps.count).toBe(0);
    const o = await syncOnce(r.operator, restored);
    expect(o.recovered?.restored).toBe(0); // everything it holds is already back
    // everything after the snapshot is back, in the original order, with the original numbers
    const numbers = restored.log
      .filter((e) => e.op.kind === "create" && e.op.entity === "work_order")
      .map((e) => e.op.result.assigned?.number);
    expect(numbers).toEqual(["WO-2", "WO-3"]);
    expect(restored.store.get("work_order", wo1)?.fields.status).toBe("in_progress");
    // same state as before the crash, plus the outage comment
    const after = restored.store
      .snapshot()
      .filter((s) => s.fields.body !== "written during the outage");
    expect(after).toEqual(before);
    expect(restored.seq_high).toBeLessThanOrEqual(oldSeqHigh);
    // and every replica matches the new server
    const r2: Rig = { ...r, authority: restored };
    await syncAll(r2);
    expectConverged(r2);
  });

  it("(6) an operator node never receives another person's work order via pull or bootstrap", async () => {
    const r = await rig(600);
    const mine = await newWorkOrder(r, r.manager, { assignee_id: r.operator.activeActor });
    const theirs = await newWorkOrder(r, r.manager, { assignee_id: null });
    await r.manager.localWrite({
      entity: "comment",
      kind: "append",
      payload: { entity: "work_order", entity_id: theirs, body: "confidential" },
    });
    await syncAll(r);
    const visible = () => workOrdersOf(r.operator);
    const seesConfidential = () =>
      r.operator.replica.states().some((s) => s.fields.body === "confidential");
    expect(visible()).toEqual([mine]);
    expect(seesConfidential()).toBe(false);
    // a fresh bootstrap says the same
    r.operator.clearReplica();
    await syncOnce(r.operator, r.authority);
    expect(visible()).toEqual([mine]);
    // assignment makes it visible, un-assignment forgets it again
    await r.manager.localWrite({
      entity: "work_order",
      entity_id: theirs,
      kind: "update",
      payload: { assignee_id: r.operator.activeActor },
    });
    await syncAll(r);
    expect(visible().sort()).toEqual([mine, theirs].sort());
    expect(seesConfidential()).toBe(true); // the comment follows its work order
    await r.manager.localWrite({
      entity: "work_order",
      entity_id: theirs,
      kind: "update",
      payload: { assignee_id: null },
    });
    await syncAll(r);
    expect(visible()).toEqual([mine]);
    expect(seesConfidential()).toBe(false);
    expectConverged(r);
  });

  it("(7) the server crashes between commit and response: the retry is applied once with the same seq and receipt", async () => {
    const r = await rig(700);
    const logged = r.authority.log.length; // the stand's own ops
    await r.manager.localWrite({
      entity: "work_order",
      kind: "create",
      payload: { title: "pump", status: "open", site_id: SITE_1 },
    });
    // commit happens, the response is lost (and no pull happens before the retry)
    await syncOnce(r.manager, r.authority, { dropPushResponse: true, skipPull: true });
    expect(r.authority.log).toHaveLength(logged + 1);
    const first = r.authority.log[logged];
    // the client still holds the op and simply pushes again
    expect(r.manager.pendingOps()).toHaveLength(1);
    const retry = await r.authority.push(r.manager.pendingOps(), { node_id: r.manager.node_id });
    expect(r.authority.log).toHaveLength(logged + 1);
    expect(retry.receipts).toEqual([first?.receipt]);
    expect(retry.receipts[0]?.server_seq).toBe(logged + 1);
    // the pull confirms it exactly once
    await syncOnce(r.manager, r.authority);
    expect(r.manager.pendingOps()).toEqual([]);
    expect(workOrdersOf(r.manager)).toEqual([first?.op.entity_id]);
    expect(r.authority.store.get("work_order", first?.op.entity_id ?? "")?.fields.number).toBe(
      "WO-1",
    );
    await syncAll(r);
    expectConverged(r);
  });

  it("(8) recover receives accepted, rejected and unsent ops mixed together", async () => {
    const r = await rig(800);
    const wo = await newWorkOrder(r, r.manager);
    const snapshot = r.authority.snapshot();
    // accepted after the snapshot
    await r.technician.localWrite({
      entity: "work_order",
      entity_id: wo,
      kind: "update",
      payload: { status: "in_progress" },
    });
    await syncAll(r);
    // rejected after the snapshot: the manager's stale transition
    await r.manager.localWrite({
      entity: "work_order",
      entity_id: wo,
      kind: "update",
      payload: { status: "in_progress" },
    });
    await syncOnce(r.manager, r.authority);
    expect(r.manager.attention()).toHaveLength(1);
    // unsent: written while offline
    await r.manager.localWrite({
      entity: "comment",
      kind: "append",
      payload: { entity: "work_order", entity_id: wo, body: "offline note" },
    });
    const restored = (await restoreStand(r.stand, snapshot, { seed: 2 })).authority;
    const m = await syncOnce(r.manager, restored);
    expect(m.recovered?.restored).toBe(1); // the technician's transition, held by the manager
    expect(m.recovered?.revalidated).toEqual({ accepted: 1, rejected: 1 });
    expect(m.recovered?.rejected.map((x) => x.reason)).toEqual([
      "transition in_progress -> in_progress is not allowed",
    ]);
    expect(m.recovered?.known_gaps).toEqual({ count: 0, ranges: [] });
    expect(r.manager.pendingOps()).toEqual([]);
    // the old rejection stays in Needs attention once; the re-validated copy is not added twice
    expect(r.manager.attention()).toHaveLength(1);
    const r2: Rig = { ...r, authority: restored };
    await syncAll(r2);
    expectConverged(r2);
  });
});
