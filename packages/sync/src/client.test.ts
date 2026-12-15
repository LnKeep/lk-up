import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { actor, createClient, createStand, ManualClock, SITE_1, syncOnce } from "./testkit.ts";
import { ulid } from "./ulid.ts";

describe("client node", () => {
  it("shows pending writes optimistically and only confirms them through pull", async () => {
    const clock = new ManualClock();
    const stand = await createStand({ seed: 1, clock });
    const { authority } = stand;
    const manager = await createClient(stand, {
      seed: 11,
      actor: actor("m", "manager", [SITE_1]),
    });
    await syncOnce(manager, authority); // bootstrap
    const op = await manager.localWrite({
      entity: "work_order",
      kind: "create",
      payload: { title: "pump", status: "open", site_id: SITE_1 },
    });
    // the node clock completed what the schema requires
    expect(op.payload).toMatchObject({ created_at: clock.now(), updated_at: clock.now() });
    // optimistic: visible in the view, absent from the confirmed replica, number still unknown
    expect(manager.get("work_order", op.entity_id)?.fields.title).toBe("pump");
    expect(manager.get("work_order", op.entity_id)?.fields.number).toBeUndefined();
    expect(manager.replica.get("work_order", op.entity_id)).toBeUndefined();
    expect(manager.pendingOps()).toHaveLength(1);

    // the push response alone does not confirm
    const res = await authority.push(manager.pendingOps(), { node_id: manager.node_id });
    manager.applyPushResponse(res);
    expect(manager.pendingOps()).toHaveLength(1);

    // the pull does, and brings the server-assigned number
    await syncOnce(manager, authority, { skipPush: true });
    expect(manager.pendingOps()).toHaveLength(0);
    expect(manager.replica.get("work_order", op.entity_id)?.fields.number).toBe("WO-1");
    expect(manager.outboxes.get(manager.activeActor ?? "")?.confirmed.has(op.op_id)).toBe(true);
  });

  it("fills by/at on appends, copies the corrected row into a retract and stamps deletes", async () => {
    const clock = new ManualClock();
    const stand = await createStand({ seed: 4, clock });
    const manager = await createClient(stand, { seed: 14, actor: actor("m4", "manager") });
    await syncOnce(manager, stand.authority);
    const wo = await manager.localWrite({
      entity: "work_order",
      kind: "create",
      payload: { title: "pump", site_id: SITE_1 },
    });
    const note = await manager.localWrite({
      entity: "comment",
      kind: "append",
      payload: { entity: "work_order", entity_id: wo.entity_id, body: "noisy" },
    });
    expect(note.payload).toMatchObject({ by: manager.activeActor, at: clock.now() });
    clock.advance(1000);
    const retract = await manager.localWrite({
      entity: "comment",
      kind: "retract",
      payload: { retracts: note.entity_id },
    });
    expect(retract.payload).toEqual({
      entity: "work_order",
      entity_id: wo.entity_id,
      body: "noisy",
      retracts: note.entity_id,
      by: manager.activeActor,
      at: clock.now(),
    });
    const del = await manager.localWrite({
      entity: "work_order",
      entity_id: wo.entity_id,
      kind: "delete",
      payload: {},
    });
    expect(del.payload).toEqual({ deleted_at: clock.now() });
    await syncOnce(manager, stand.authority);
    await syncOnce(manager, stand.authority);
    expect(manager.attention()).toEqual([]);
    expect(manager.pendingOps()).toEqual([]);
    const row = stand.authority.store.get("comment", note.entity_id);
    expect(row?.cls === "row" && row.retracted_by).toBe(retract.entity_id);
    expect(stand.authority.store.get("work_order", wo.entity_id)?.fields.deleted_at).toBe(
      clock.now(),
    );
  });

  it("sign-out keeps the person's queue sealed and invisible to the next person; it drains on return", async () => {
    const clock = new ManualClock();
    const stand = await createStand({ seed: 2, clock });
    const { authority } = stand;
    const tech = actor("t", "technician", [SITE_1]);
    const other = actor("o", "technician", [SITE_1]);
    const phone = await createClient(stand, { seed: 12, actor: tech });
    await syncOnce(phone, authority);
    const logged = authority.log.length; // setup ops, including the technician's enrolment
    await phone.localWrite({
      entity: "work_order",
      kind: "create",
      payload: { title: "offline", status: "open", site_id: SITE_1 },
    });
    // a second queued write of another entity; a movement would need a part and a storeroom in
    // state (contracts §35), which this test is not about
    await phone.localWrite({
      entity: "request",
      kind: "create",
      payload: { site_id: SITE_1, title: "Belt noise", reporter_id: tech.actor_id },
    });
    expect(phone.pendingOps()).toHaveLength(2);

    phone.signOut("keep");
    expect(phone.pendingOps()).toEqual([]);
    expect(phone.replica.states()).toEqual([]);
    expect(phone.outboxes.get(tech.actor_id)?.sealed).toBe(true);
    expect(phone.outboxes.get(tech.actor_id)?.pending.size).toBe(2);

    // another person on the same device sees nothing of it
    authority.setActor(other);
    authority.bindNode(phone.node_id, other.actor_id);
    phone.signIn(other.actor_id);
    expect(phone.pendingOps()).toEqual([]);
    await syncOnce(phone, authority);
    expect(authority.log).toHaveLength(logged);
    phone.signOut("discard");

    // the technician returns: the queue is unsealed and goes out
    authority.bindNode(phone.node_id, tech.actor_id);
    phone.signIn(tech.actor_id);
    expect(phone.pendingOps()).toHaveLength(2);
    await syncOnce(phone, authority); // bootstrap first (replica was wiped)
    await syncOnce(phone, authority);
    expect(phone.pendingOps()).toEqual([]);
    expect(authority.log.slice(logged).map((e) => e.op.result.status)).toEqual([
      "accepted",
      "accepted",
    ]);

    // explicit discard drops the queue
    await phone.localWrite({
      entity: "comment",
      kind: "append",
      payload: { entity: "work_order", entity_id: ulid(3), body: "y" },
    });
    phone.signOut("discard");
    expect(phone.outboxes.get(tech.actor_id)?.pending.size).toBe(0);
  });

  it("discards stale pull responses whose base cursor it no longer holds", async () => {
    const stand = await createStand({ seed: 3 });
    const { authority } = stand;
    const manager = await createClient(stand, { seed: 13, actor: actor("m", "manager", [SITE_1]) });
    await syncOnce(manager, authority);
    const ctx = { node_id: manager.node_id };
    const a = await authority.pull(manager.confirmed_seq, ctx, manager.cursor);
    const b = await authority.pull(manager.confirmed_seq, ctx, manager.cursor);
    expect(manager.applyPull(b)).toEqual({ epochChanged: false, applied: true });
    expect(manager.applyPull(a)).toEqual({ epochChanged: false, applied: false });
    expect(manager.cursor).toBe(b.cursor);
  });

  it("a phone minutes behind the server whose first sync is a bootstrap edits a strict field", async () => {
    const serverClock = new ManualClock();
    const stand = await createStand({ seed: 21, clock: serverClock });
    const manager = await createClient(stand, { seed: 31, actor: actor("m21", "manager") });
    await syncOnce(manager, stand.authority);
    const wo = await manager.localWrite({
      entity: "work_order",
      kind: "create",
      payload: { title: "pump", status: "open", site_id: SITE_1 },
    });
    await syncOnce(manager, stand.authority);
    serverClock.advance(60_000);
    await manager.localWrite({
      entity: "work_order",
      kind: "update",
      entity_id: wo.entity_id,
      payload: { status: "in_progress" },
    });
    await syncOnce(manager, stand.authority);

    // the technician's phone runs ten minutes slow; its first contact is a bootstrap
    const phoneClock = new ManualClock(serverClock.now() - 10 * 60_000);
    const phone = await createClient(stand, {
      seed: 41,
      actor: actor("t21", "technician"),
      clock: phoneClock,
    });
    await syncOnce(phone, stand.authority);
    expect(phone.get("work_order", wo.entity_id)?.fields.status).toBe("in_progress");
    const done = await phone.localWrite({
      entity: "work_order",
      kind: "update",
      entity_id: wo.entity_id,
      payload: { status: "done" },
    });
    const out = await syncOnce(phone, stand.authority);
    expect(out.push?.rejected).toEqual([]);
    expect(out.push?.accepted).toEqual([done.op_id]);
    expect(phone.attention()).toEqual([]);
  });

  it("states resent by a pull move the clock too", async () => {
    const serverClock = new ManualClock();
    const stand = await createStand({ seed: 22, clock: serverClock });
    const phoneClock = new ManualClock(serverClock.now() - 10 * 60_000);
    const phone = await createClient(stand, {
      seed: 42,
      actor: actor("t22", "technician"),
      clock: phoneClock,
    });
    await syncOnce(phone, stand.authority);
    const before = phone.hlc.peek();
    const state = {
      cls: "editable" as const,
      entity: "work_order",
      entity_id: phone.node_id,
      fields: { title: "x" },
      _clocks: { title: { hlc: stand.system.hlc.send(), op_id: phone.node_id } },
    };
    const pull = await stand.authority.pull(
      phone.confirmed_seq,
      { node_id: phone.node_id },
      phone.cursor,
    );
    phone.applyPull({ ...pull, resend: [state] });
    expect(phone.hlc.peek() > before).toBe(true);
    expect(phone.hlc.peek() >= state._clocks.title.hlc).toBe(true);
  });

  it("rejectUnlogged moves a pending op to Needs attention with no receipt; recovery does not count it as evidence", async () => {
    const clock = new ManualClock();
    const stand = await createStand({ seed: 34, clock });
    const { authority } = stand;
    const manager = await createClient(stand, {
      seed: 341,
      actor: actor("m", "manager", [SITE_1]),
    });
    await syncOnce(manager, authority);
    const op = await manager.localWrite({
      entity: "work_order",
      kind: "create",
      payload: { title: "pump", status: "open", site_id: SITE_1 },
    });
    expect(manager.rejectUnlogged("not-pending", "op_id_reused")).toBe(false);
    expect(manager.rejectUnlogged(op.op_id, "op_id_reused")).toBe(true);
    expect(manager.pendingOps()).toEqual([]);
    expect(manager.get("work_order", op.entity_id)).toBeUndefined();
    expect(manager.attention()).toEqual([
      { op, receipt: null, reason: "op_id_reused", status: "open" },
    ]);
    // no receipt, no evidence: the payload for a recovery holds nothing of it
    const payload = manager.detectEpochChange("another-epoch", []);
    expect(payload?.held.map((h) => h.op.op_id)).not.toContain(op.op_id);
    expect(payload?.outbox).toEqual([]);
    // a retry is a new op with a new id, queued as usual
    const retried = await manager.retry(op.op_id, (p) => ({ ...p, title: "pump (again)" }));
    expect(retried.op_id).not.toBe(op.op_id);
    expect(manager.pendingOps()).toEqual([retried]);
    expect(manager.attention()).toEqual([]);
  });

  it("a held-back batch is in the outbox and the view but never pushed until released", async () => {
    const stand = await createStand({ seed: 23 });
    const manager = await createClient(stand, {
      seed: 33,
      actor: actor("m23", "manager", [SITE_1]),
    });
    await syncOnce(manager, stand.authority);
    const alone = await manager.localWrite({
      entity: "work_order",
      kind: "create",
      payload: { title: "alone", status: "open", site_id: SITE_1 },
    });
    const first = await manager.localWrite(
      {
        entity: "work_order",
        kind: "create",
        payload: { title: "a", status: "open", site_id: SITE_1 },
      },
      { holdBack: true },
    );
    // the second op of the batch sees the first: its _base names the first op's clock
    const second = await manager.localWrite(
      {
        entity: "work_order",
        entity_id: first.entity_id,
        kind: "update",
        payload: { title: "b", priority: "high" },
      },
      { holdBack: true },
    );
    expect(second.payload._base).toMatchObject({ title: first.op_id, priority: null });
    expect(manager.get("work_order", first.entity_id)?.fields).toMatchObject({
      title: "b",
      priority: "high",
    });
    expect(manager.pendingOps().map((o) => o.op_id)).toEqual([
      alone.op_id,
      first.op_id,
      second.op_id,
    ]);
    expect(manager.pushableOps().map((o) => o.op_id)).toEqual([alone.op_id]);
    manager.release([first.op_id, second.op_id]);
    expect(manager.pushableOps().map((o) => o.op_id)).toEqual([
      alone.op_id,
      first.op_id,
      second.op_id,
    ]);
  });

  it("property: a push taken at any moment carries every op of a batch or none of it", async () => {
    const stand = await createStand({ seed: 24 });
    const manager = await createClient(stand, {
      seed: 34,
      actor: actor("m24", "manager", [SITE_1]),
    });
    await syncOnce(manager, stand.authority);
    let n = 0;
    const yieldFor = async (ticks: number) => {
      for (let t = 0; t < ticks; t += 1) await new Promise((r) => setTimeout(r, 0));
    };
    await fc.assert(
      fc.asyncProperty(
        // several multi-step writes at once: per batch, the pause before each op and before release
        fc.array(fc.array(fc.integer({ min: 0, max: 2 }), { minLength: 2, maxLength: 5 }), {
          minLength: 1,
          maxLength: 3,
        }),
        async (plans) => {
          const batches: string[][] = plans.map(() => []);
          const snapshots: Set<string>[] = [];
          // a sync round may take the outbox at any moment; take it after every signature and pause
          const look = () => snapshots.push(new Set(manager.pushableOps().map((o) => o.op_id)));
          await Promise.all(
            plans.map(async (pauses, b) => {
              const ids = batches[b] ?? [];
              try {
                for (const pause of pauses.slice(1)) {
                  await yieldFor(pause);
                  look();
                  n += 1;
                  const op = await manager.localWrite(
                    {
                      entity: "work_order",
                      kind: "create",
                      payload: { title: `w${n}`, status: "open", site_id: SITE_1 },
                    },
                    { holdBack: true },
                  );
                  ids.push(op.op_id);
                  look();
                }
                await yieldFor(pauses[0] ?? 0); // the database write
                look();
                for (const id of ids) {
                  expect(manager.pendingOps().some((o) => o.op_id === id)).toBe(true);
                }
              } finally {
                manager.release(ids);
              }
            }),
          );
          look();
          for (const snap of snapshots) {
            for (const ids of batches) {
              const inside = ids.filter((id) => snap.has(id)).length;
              expect(inside === 0 || inside === ids.length).toBe(true);
            }
          }
          const last = snapshots[snapshots.length - 1] ?? new Set<string>();
          for (const ids of batches) for (const id of ids) expect(last.has(id)).toBe(true);
        },
      ),
      { numRuns: 60 },
    );
  }, 60_000);
});
