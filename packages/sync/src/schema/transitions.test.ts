// Contracts §60.2: a `wo_status_transition` shares the fate of its status change. The authority
// accepts a transition only when the work order's status is its `to_status` and was set by the
// pushing node's paired status change (its last op on the work order: an accepted update by the
// same person); otherwise `transition_not_applied`. On the client, a refused transition whose
// status change was refused too rides with it in Needs attention: one item, discarded and retried
// together. The WO-11 case from the owner's phone (ops 235–258 on 8434) is a named test; the
// property interleaves batches of two nodes over one work order.

import { WO_STATUSES, WO_TRANSITIONS, type WoStatus } from "@lkup/schema";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { Authority } from "../authority.ts";
import type { ClientNode } from "../client.ts";
import type { AcceptedOp, Op } from "../op.ts";
import { mulberry32 } from "../prng.ts";
import {
  actor,
  authorityOptions,
  createClient,
  createStand,
  createWo,
  ManualClock,
  pushAccepted,
  SITE_1,
  type Stand,
  syncOnce,
} from "../testkit.ts";
import { TRANSITION_NOT_APPLIED } from "./invariants.ts";

const MANAGER = actor("manager", "manager", [SITE_1]);
const TECH = actor("tech", "technician", [SITE_1]);

/** What Start / Hold / Done / Reopen write on a node: the status update, then the transition. */
async function statusChange(
  client: ClientNode,
  woId: string,
  to: WoStatus,
): Promise<{ status: Op; transition: Op }> {
  const wo = client.get("work_order", woId);
  const from = (wo?.cls === "editable" ? wo.fields.status : "open") as WoStatus;
  const payload: Record<string, unknown> = { status: to };
  if (to === "on_hold") payload.hold_reason = "waiting_parts";
  else if (from === "on_hold") payload.hold_reason = null;
  const status = await client.localWrite(
    { entity: "work_order", entity_id: woId, kind: "update", payload },
    { holdBack: true },
  );
  const transition = await client.localWrite(
    {
      entity: "wo_status_transition",
      kind: "append",
      payload: {
        work_order_id: woId,
        from_status: from,
        to_status: to,
        reason: to === "on_hold" ? "waiting_parts" : null,
      },
    },
    { holdBack: true },
  );
  client.release([status.op_id, transition.op_id]);
  return { status, transition };
}

function entryOf(authority: Authority, opId: string): AcceptedOp {
  const entry = authority.log.find((e) => e.op.op_id === opId);
  if (!entry) throw new Error(`op ${opId} is not in the log`);
  return entry.op;
}

function resultOf(authority: Authority, opId: string): string {
  const { result } = entryOf(authority, opId);
  return result.status === "accepted" ? "accepted" : `rejected: ${result.reason}`;
}

/** The work order's Timeline rows in log order, as `from -> to`. */
function timeline(authority: Authority, woId: string): string[] {
  return authority.log
    .filter(
      (e) =>
        e.op.entity === "wo_status_transition" &&
        e.op.result.status === "accepted" &&
        e.op.payload.work_order_id === woId,
    )
    .map((e) => `${e.op.payload.from_status} -> ${e.op.payload.to_status}`);
}

async function world(seed: number): Promise<{
  stand: Stand;
  web: ClientNode;
  phone: ClientNode;
  woId: string;
}> {
  const stand = await createStand({ seed, systemWrites: true });
  const web = await createClient(stand, { seed: seed + 10, actor: MANAGER });
  const phone = await createClient(stand, { seed: seed + 20, actor: TECH });
  const { id: woId } = await createWo(stand, stand.system, { assignee_id: TECH.actor_id });
  await syncOnce(web, stand.authority);
  await syncOnce(phone, stand.authority);
  return { stand, web, phone, woId };
}

describe("a status transition shares the fate of its status change (contracts §60.2)", () => {
  it("WO-11: the phone's offline Start and Done after the web's Done leave no Timeline rows and one Needs attention item each", async () => {
    const { stand, web, phone, woId } = await world(11);
    const { authority, clock } = stand;

    // The web starts and finishes the work order while the phone is offline (seq 236–239).
    clock.advance(1000);
    await statusChange(web, woId, "in_progress");
    clock.advance(1000);
    await statusChange(web, woId, "done");
    await syncOnce(web, authority);
    expect(timeline(authority, woId)).toEqual(["open -> in_progress", "in_progress -> done"]);

    // The phone still sees `open`: Start, then Done, both queued offline (seq 255–258).
    clock.advance(1000);
    const start = await statusChange(phone, woId, "in_progress");
    clock.advance(1000);
    const done = await statusChange(phone, woId, "done");
    expect(phone.get("work_order", woId)?.fields.status).toBe("done");
    await syncOnce(phone, authority);

    expect(resultOf(authority, start.status.op_id)).toBe(
      "rejected: transition done -> in_progress is not allowed",
    );
    expect(resultOf(authority, start.transition.op_id)).toBe(`rejected: ${TRANSITION_NOT_APPLIED}`);
    expect(resultOf(authority, done.status.op_id)).toBe(
      "rejected: transition done -> done is not allowed",
    );
    // The status *is* done, but the web set it, not this Done.
    expect(resultOf(authority, done.transition.op_id)).toBe(`rejected: ${TRANSITION_NOT_APPLIED}`);
    // Timeline: only what happened, nothing by the phone.
    expect(timeline(authority, woId)).toEqual(["open -> in_progress", "in_progress -> done"]);
    expect(
      [...authority.store.scan("wo_status_transition")].filter(
        (r) => r.cls === "row" && r.actor_id === TECH.actor_id,
      ),
    ).toEqual([]);

    // Needs attention: two items (Start, Done), each with its transition riding along.
    expect(phone.attention().map((i) => i.op.op_id)).toEqual([
      start.status.op_id,
      done.status.op_id,
    ]);
    expect(phone.attentionRiders(start.status.op_id).map((i) => i.op.op_id)).toEqual([
      start.transition.op_id,
    ]);
    expect(phone.attentionRiders(done.status.op_id).map((i) => i.op.op_id)).toEqual([
      done.transition.op_id,
    ]);
    expect(phone.attentionRiders(done.status.op_id)[0]?.reason).toBe(TRANSITION_NOT_APPLIED);

    // Discarding either one discards both.
    expect(phone.discard(done.transition.op_id).map((i) => i.op.op_id)).toEqual([
      done.status.op_id,
      done.transition.op_id,
    ]);
    expect(phone.discard(start.status.op_id).map((i) => i.op.op_id)).toEqual([
      start.status.op_id,
      start.transition.op_id,
    ]);
    expect(phone.attention()).toEqual([]);
    expect(phone.needsAttention.every((i) => i.status === "discarded")).toBe(true);
    expect(phone.get("work_order", woId)?.fields.status).toBe("done");
  });

  it("accepts the pair written together, from a phone or the server", async () => {
    const { stand, phone, woId } = await world(12);
    stand.clock.advance(1000);
    const start = await statusChange(phone, woId, "in_progress");
    await syncOnce(phone, stand.authority);
    expect(resultOf(stand.authority, start.status.op_id)).toBe("accepted");
    expect(resultOf(stand.authority, start.transition.op_id)).toBe("accepted");

    // The server's own writes (the demo plant, instance-signed ops) pair the same way.
    const { system } = stand;
    stand.clock.advance(1000);
    await pushAccepted(stand.authority, system, [
      await system.op("work_order", woId, "update", { status: "done" }),
      await system.op("wo_status_transition", system.newId(), "append", {
        work_order_id: woId,
        from_status: "in_progress",
        to_status: "done",
      }),
    ]);
    expect(timeline(stand.authority, woId)).toEqual(["open -> in_progress", "in_progress -> done"]);
    expect(phone.attention()).toEqual([]);
  });

  it("refuses a transition without its status change, after someone else's, after a refused repeat or a later edit", async () => {
    const { stand, web, phone, woId } = await world(13);
    const { authority, clock } = stand;
    const lone = async (client: ClientNode, from: WoStatus, to: WoStatus) => {
      const op = await client.localWrite({
        entity: "wo_status_transition",
        kind: "append",
        payload: { work_order_id: woId, from_status: from, to_status: to, reason: null },
      });
      await syncOnce(client, authority);
      return resultOf(authority, op.op_id);
    };

    // No status change at all: the status is not `in_progress`.
    clock.advance(1000);
    expect(await lone(phone, "open", "in_progress")).toBe(`rejected: ${TRANSITION_NOT_APPLIED}`);

    // The web starts it; the phone's lone transition names the right status but not its change.
    clock.advance(1000);
    await statusChange(web, woId, "in_progress");
    await syncOnce(web, authority);
    await syncOnce(phone, authority);
    clock.advance(1000);
    expect(await lone(phone, "open", "in_progress")).toBe(`rejected: ${TRANSITION_NOT_APPLIED}`);

    // The phone's own Done is accepted with its transition; a repeated Done is refused (done ->
    // done) and so is its transition, although the status is still the phone's `done`.
    clock.advance(1000);
    const first = await statusChange(phone, woId, "done");
    await syncOnce(phone, authority);
    expect(resultOf(authority, first.transition.op_id)).toBe("accepted");
    clock.advance(1000);
    const again = await statusChange(phone, woId, "done");
    await syncOnce(phone, authority);
    expect(resultOf(authority, again.status.op_id)).toBe(
      "rejected: transition done -> done is not allowed",
    );
    expect(resultOf(authority, again.transition.op_id)).toBe(`rejected: ${TRANSITION_NOT_APPLIED}`);

    // An accepted status change followed by another write to the work order before the
    // transition: the transition no longer follows its change.
    clock.advance(1000);
    const reopen = await phone.localWrite({
      entity: "work_order",
      entity_id: woId,
      kind: "update",
      payload: { status: "open", closed_at: null, closed_by: null },
    });
    const title = await phone.localWrite({
      entity: "work_order",
      entity_id: woId,
      kind: "update",
      payload: { title: "pump, again" },
    });
    await syncOnce(phone, authority);
    expect(resultOf(authority, reopen.op_id)).toBe("accepted");
    expect(resultOf(authority, title.op_id)).toBe("accepted");
    expect(await lone(phone, "done", "open")).toBe(`rejected: ${TRANSITION_NOT_APPLIED}`);

    expect(timeline(authority, woId)).toEqual(["open -> in_progress", "in_progress -> done"]);
  });

  it("finds the paired change after a restart from the log and after a restore from a snapshot", async () => {
    const { stand, phone, woId } = await world(14);
    const { authority, clock } = stand;
    clock.advance(1000);
    const start = await statusChange(phone, woId, "in_progress");
    // The status change reached the log, the transition did not (push of the first op only).
    await authority.push([start.status], { node_id: phone.node_id });
    expect(resultOf(authority, start.status.op_id)).toBe("accepted");

    // Restart: a fresh authority with the same epochs, nodes and actors replays the log.
    const snap = authority.snapshot();
    const reloaded = new Authority(
      authorityOptions({
        instanceKey: authority.instanceKey,
        clock: new ManualClock(),
        random: mulberry32(5).next,
        epochs: snap.epochs,
      }),
    );
    for (const n of snap.nodes) await reloaded.registerNode(n);
    for (const a of snap.actors) reloaded.setActor(a);
    await reloaded.loadLog(authority.log.map((e) => e.op));
    await reloaded.push([start.transition], { node_id: phone.node_id });
    expect(resultOf(reloaded, start.transition.op_id)).toBe("accepted");

    // Restore from the snapshot (a new epoch; the old log kept for idempotency and pairing).
    const restored = await Authority.restoreFrom(
      snap,
      authorityOptions({
        instanceKey: authority.instanceKey,
        clock: stand.clock,
        random: mulberry32(6).next,
      }),
    );
    await restored.push([start.transition], { node_id: phone.node_id });
    expect(resultOf(restored, start.transition.op_id)).toBe("accepted");

    // Retention pruned the status change: nothing pairs with the transition any more.
    const pruned = await Authority.restoreFrom(
      snap,
      authorityOptions({
        instanceKey: authority.instanceKey,
        clock: stand.clock,
        random: mulberry32(7).next,
      }),
    );
    pruned.pruneLog(0);
    await pruned.push([start.transition], { node_id: phone.node_id });
    expect(resultOf(pruned, start.transition.op_id)).toBe(`rejected: ${TRANSITION_NOT_APPLIED}`);
  });

  it("retrying a refused status change writes its transition again from the status it now has", async () => {
    const { stand, web, phone, woId } = await world(15);
    const { authority, clock } = stand;
    clock.advance(1000);
    await statusChange(web, woId, "in_progress");
    await syncOnce(web, authority);
    // The phone, still on `open`, starts it too: refused with its transition.
    clock.advance(1000);
    const start = await statusChange(phone, woId, "in_progress");
    await syncOnce(phone, authority);
    expect(phone.attention().map((i) => i.op.op_id)).toEqual([start.status.op_id]);

    // Fixed to Done and retried: the transition rides along as in_progress -> done.
    clock.advance(1000);
    const outcome = await phone.retryWithRiders(start.status.op_id, () => ({
      status: "done",
    }));
    expect(outcome.riders).toHaveLength(1);
    expect(outcome.riders[0]?.op?.payload).toMatchObject({
      work_order_id: woId,
      from_status: "in_progress",
      to_status: "done",
    });
    await syncOnce(phone, authority);
    expect(resultOf(authority, outcome.op.op_id)).toBe("accepted");
    expect(timeline(authority, woId)).toEqual(["open -> in_progress", "in_progress -> done"]);
    expect(phone.attention()).toEqual([]);

    // A retry that no longer changes the status drops the transition.
    clock.advance(1000);
    const again = await statusChange(phone, woId, "done");
    await syncOnce(phone, authority);
    const dropped = await phone.retryWithRiders(again.status.op_id, () => ({ status: "done" }));
    expect(dropped.riders.map((r) => [r.item.op.op_id, r.op, r.item.status])).toEqual([
      [again.transition.op_id, null, "discarded"],
    ]);
  });

  it("property: interleaved batches of two nodes over one work order — the Timeline is the sequence of statuses actually applied", async () => {
    // `to`: a status, or the index of one the writer's view allows (what the app offers).
    type Step = { t: "write"; node: 0 | 1; to: WoStatus | number } | { t: "sync"; node: 0 | 1 };
    const step: fc.Arbitrary<Step> = fc.oneof(
      fc.record({
        t: fc.constant("write" as const),
        node: fc.constantFrom<0 | 1>(0, 1),
        to: fc.oneof(fc.constantFrom(...WO_STATUSES), fc.nat({ max: 2 }), fc.nat({ max: 2 })),
      }),
      fc.record({ t: fc.constant("sync" as const), node: fc.constantFrom<0 | 1>(0, 1) }),
    );
    let seed = 100;
    await fc.assert(
      fc.asyncProperty(fc.array(step, { minLength: 1, maxLength: 24 }), async (steps) => {
        seed += 1;
        const { stand, web, phone, woId } = await world(seed);
        const { authority, clock } = stand;
        const nodes = [web, phone] as const;
        const batches: Array<{ node: ClientNode; status: Op; transition: Op }> = [];
        for (const s of steps) {
          clock.advance(500);
          const node = nodes[s.node];
          if (s.t === "sync") {
            await syncOnce(node, authority);
            continue;
          }
          const wo = node.get("work_order", woId);
          const from = (wo?.cls === "editable" ? wo.fields.status : "open") as WoStatus;
          const allowed = WO_TRANSITIONS[from];
          const to = typeof s.to === "number" ? (allowed[s.to % allowed.length] ?? "open") : s.to;
          batches.push({ node, ...(await statusChange(node, woId, to)) });
        }
        for (const node of nodes) await syncOnce(node, authority);
        for (const node of nodes) await syncOnce(node, authority);

        // The statuses actually applied, in log order, and the Timeline rows.
        const applied = authority.log
          .filter(
            (e) =>
              e.op.entity === "work_order" &&
              e.op.entity_id === woId &&
              e.op.kind === "update" &&
              e.op.result.status === "accepted" &&
              "status" in e.op.payload,
          )
          .map((e) => e.op.payload.status);
        const rows = authority.log.filter(
          (e) =>
            e.op.entity === "wo_status_transition" &&
            e.op.payload.work_order_id === woId &&
            e.op.result.status === "accepted",
        );
        expect(rows.map((e) => e.op.payload.to_status)).toEqual(applied);
        const final = authority.store.get("work_order", woId)?.fields.status;
        expect(final).toBe(applied.at(-1) ?? "open");
        // A transition is accepted exactly when its own status change was; each refused pair
        // is one Needs attention item on its node, the transition riding with the change.
        for (const b of batches) {
          const statusOk = entryOf(authority, b.status.op_id).result.status === "accepted";
          const transitionOk = entryOf(authority, b.transition.op_id).result.status === "accepted";
          expect(transitionOk).toBe(statusOk);
          if (!statusOk) {
            expect(b.node.attention().map((i) => i.op.op_id)).toContain(b.status.op_id);
            expect(b.node.attentionRiders(b.status.op_id).map((i) => i.op.op_id)).toEqual([
              b.transition.op_id,
            ]);
          }
        }
        for (const node of nodes) {
          const refused = batches.filter(
            (b) =>
              b.node === node && entryOf(authority, b.status.op_id).result.status !== "accepted",
          );
          expect(node.attention()).toHaveLength(refused.length);
        }
      }),
      { numRuns: 60, seed: 6002 },
    );
  }, 120_000);
});
