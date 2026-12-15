// Contracts §78 through the authority: `approval_required` on a start, the approval rows'
// `approval_not_allowed` (the matrix), `approval_too_late` and `approval_site_mismatch`, the one
// new edge of the status machine (`open → on_hold(waiting_approval)`), the hold reasons'
// `hold_reason_label_taken`, `hold_reason_def_needs_other` and `hold_reason_out_of_scope`, and a
// model-based property: random costs, approvals and starts — a start is accepted iff the oracle
// says no approval is needed.

import { needsApproval } from "@lkup/schema";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { Op } from "../op.ts";
import type { Role } from "../policy.ts";
import {
  actor,
  createStand,
  createTestNode,
  enrol,
  ORG_ID,
  pushAccepted,
  SITE_1,
  SITE_2,
  type Stand,
  type TestNode,
} from "../testkit.ts";
import { expectedCostOf, needsApprovalOf } from "./approvals.ts";
import { AUTO_START_CHECKLIST, AUTO_START_KEY, quietAutoStartRefusal } from "./auto-start.ts";

async function world(seed: number) {
  const stand = await createStand({ seed, systemWrites: true });
  const mk = async (name: string, role: Role, sites: string[], offset: number) => {
    const node = await createTestNode({
      seed: seed + offset,
      actor: actor(`${name}${seed}`, role, sites),
      clock: stand.clock,
    });
    await enrol(stand, node);
    return node;
  };
  const manager = await mk("manager", "manager", [SITE_1], 10);
  const technician = await mk("tech", "technician", [SITE_1], 20);
  const managerB = await mk("managerB", "manager", [SITE_2], 30);
  const tick = () => stand.clock.advance(1000);
  const push = async (node: TestNode, ops: Op[]) => {
    tick();
    const res = await stand.authority.push(ops, { node_id: node.node_id });
    return {
      accepted: res.accepted.length === ops.length,
      reasons: res.rejected.map((r) => r.reason),
      reason: res.rejected[0]?.reason ?? null,
    };
  };
  const system = stand.system;
  /** The org's threshold (null = off) through the admin's update. */
  const threshold = async (value: number | null) => {
    tick();
    await pushAccepted(stand.authority, system, [
      await system.op("org", ORG_ID, "update", {
        settings: value === null ? null : { approval_over: value },
      }),
    ]);
  };
  /** The technician's hourly rate, set by the admin. */
  const rate = async (person: TestNode, value: number | null) => {
    tick();
    await pushAccepted(stand.authority, system, [
      await system.op("person", person.actor.actor_id, "update", { hourly_rate: value }),
    ]);
  };
  const tech = technician.actor.actor_id;
  /** A work order of site 1 assigned to the technician. */
  const workOrder = async (extra: Record<string, unknown> = {}) => {
    const id = manager.newId();
    tick();
    await pushAccepted(stand.authority, manager, [
      await manager.op("work_order", id, "create", {
        site_id: SITE_1,
        title: "Gearbox",
        assignee_id: tech,
        ...extra,
      }),
    ]);
    return id;
  };
  const statusOf = (id: string) => stand.authority.store.get("work_order", id)?.fields.status;
  /** The status change and its transition from `node` (one push, like `writeMany`). */
  const move = async (
    node: TestNode,
    id: string,
    to: string,
    reason: string | null = null,
    extra: Record<string, unknown> = {},
  ) => {
    const from = statusOf(id) ?? "open";
    const payload: Record<string, unknown> = { status: to, ...extra };
    if (to === "on_hold") payload.hold_reason = reason;
    else if (from === "on_hold") payload.hold_reason = null;
    return push(node, [
      await node.op("work_order", id, "update", payload),
      await node.op("wo_status_transition", node.newId(), "append", {
        work_order_id: id,
        from_status: from,
        to_status: to,
        reason,
      }),
    ]);
  };
  const approval = async (
    node: TestNode,
    id: string,
    decision: string,
    extra: Record<string, unknown> = {},
  ) =>
    node.op("approval", node.newId(), "append", {
      work_order_id: id,
      site_id: SITE_1,
      decision,
      ...extra,
    });
  const decide = async (
    node: TestNode,
    id: string,
    decision: string,
    extra: Record<string, unknown> = {},
  ) => push(node, [await approval(node, id, decision, extra)]);
  /** Ask for approval: the request, the hold, its transition — one push. */
  const ask = async (node: TestNode, id: string) => {
    const from = statusOf(id) ?? "open";
    return push(node, [
      await approval(node, id, "requested"),
      await node.op("work_order", id, "update", {
        status: "on_hold",
        hold_reason: "waiting_approval",
      }),
      await node.op("wo_status_transition", node.newId(), "append", {
        work_order_id: id,
        from_status: from,
        to_status: "on_hold",
        reason: "waiting_approval",
      }),
    ]);
  };
  const cost = async (id: string, amount: number) =>
    push(technician, [
      await technician.op("additional_cost", technician.newId(), "append", {
        site_id: SITE_1,
        work_order_id: id,
        amount,
        label: "Crane hire",
      }),
    ]);
  const labor = async (id: string, minutes: number, rate_at: number | null) =>
    push(technician, [
      await technician.op("labor_entry", technician.newId(), "append", {
        site_id: SITE_1,
        work_order_id: id,
        person_id: tech,
        minutes,
        rate_at,
        worked_on: stand.clock.now(),
      }),
    ]);
  return {
    stand,
    system,
    manager,
    managerB,
    technician,
    tick,
    push,
    threshold,
    rate,
    workOrder,
    statusOf,
    move,
    decide,
    ask,
    cost,
    labor,
  };
}

const view = (stand: Stand) => ({
  scan: (e: string) => stand.authority.store.scan(e),
  lookup: (e: string, id: string) => stand.authority.store.get(e, id),
});

describe("approvals through the authority (contracts §78.1–78.4)", () => {
  it("a start over the threshold waits; asking holds it; an approval that covers the cost lets it start", async () => {
    const w = await world(7801);
    await w.rate(w.technician, 120);
    const id = await w.workOrder({ estimate_min: 600 });
    // approvals off: the expected cost is never in the way
    const free = await w.workOrder({ estimate_min: 600 });
    expect((await w.move(w.technician, free, "in_progress")).accepted).toBe(true);

    await w.threshold(1000);
    const { scan, lookup } = view(w.stand);
    const wo = w.stand.authority.store.get("work_order", id);
    expect(expectedCostOf(scan, lookup, id, wo?.fields ?? {})).toBe(1200);
    expect(needsApprovalOf(scan, lookup, id, wo?.fields ?? {}).needed).toBe(true);

    expect((await w.move(w.technician, id, "in_progress")).reasons).toEqual([
      "approval_required",
      "transition_not_applied",
    ]);
    // the new edge only with waiting_approval
    expect((await w.move(w.technician, id, "on_hold", "waiting_parts")).reason).toMatch(
      /only with hold_reason waiting_approval/,
    );
    expect((await w.ask(w.technician, id)).accepted).toBe(true);
    expect(w.statusOf(id)).toBe("on_hold");
    expect((await w.move(w.technician, id, "in_progress")).reason).toBe("approval_required");

    // only a manager at the work order's site decides
    expect((await w.decide(w.technician, id, "approved", { amount: 1200 })).reason).toBe(
      "approval_not_allowed",
    );
    expect((await w.decide(w.managerB, id, "approved", { amount: 1200 })).reason).toMatch(
      /outside the actor's sites|cannot read/,
    );
    // an approval below the cost does not cover it
    expect((await w.decide(w.manager, id, "approved", { amount: 1100 })).accepted).toBe(true);
    expect((await w.move(w.technician, id, "in_progress")).reason).toBe("approval_required");
    expect((await w.decide(w.manager, id, "approved", { amount: 1200 })).accepted).toBe(true);
    expect((await w.move(w.technician, id, "in_progress")).accepted).toBe(true);

    // a work order in progress whose cost grows is not stopped; the next start asks again
    expect((await w.cost(id, 500)).accepted).toBe(true);
    expect((await w.move(w.technician, id, "on_hold", "waiting_parts")).accepted).toBe(true);
    expect((await w.move(w.technician, id, "in_progress")).reason).toBe("approval_required");
    expect((await w.decide(w.manager, id, "approved", { amount: 1700 })).accepted).toBe(true);
    // a later rejection cancels the approval
    expect((await w.decide(w.manager, id, "rejected", { note: "Not this quarter" })).accepted).toBe(
      true,
    );
    expect((await w.move(w.technician, id, "in_progress")).reason).toBe("approval_required");
    expect((await w.decide(w.manager, id, "approved", { amount: 1700 })).accepted).toBe(true);
    expect((await w.move(w.technician, id, "in_progress")).accepted).toBe(true);

    // done: no more approvals of any kind
    expect((await w.move(w.technician, id, "done")).accepted).toBe(true);
    expect((await w.decide(w.manager, id, "approved", { amount: 1700 })).reason).toBe(
      "approval_too_late",
    );
    expect((await w.decide(w.technician, id, "requested")).reason).toBe("approval_too_late");
  });

  it("the row sits on the work order's site; payload rules hold", async () => {
    const w = await world(7802);
    const id = await w.workOrder();
    expect((await w.decide(w.manager, id, "requested", { site_id: SITE_2 })).reason).toMatch(
      /approval_site_mismatch|outside the actor's sites/,
    );
    const both = await createTestNode({
      seed: 78020,
      actor: actor("both7802", "manager", [SITE_1, SITE_2]),
      clock: w.stand.clock,
    });
    await enrol(w.stand, both);
    expect((await w.decide(both, id, "requested", { site_id: SITE_2 })).reason).toBe(
      "approval_site_mismatch",
    );
    expect((await w.decide(w.manager, id, "approved")).reason).toMatch(/amount/);
    expect((await w.decide(w.manager, id, "rejected")).reason).toMatch(/note/);
  });

  it("an auto-start refused for an approval is dropped quietly (the answer stands)", () => {
    const op = {
      entity: "work_order",
      kind: "update",
      payload: { status: "in_progress", [AUTO_START_KEY]: AUTO_START_CHECKLIST },
    } as unknown as Op;
    expect(quietAutoStartRefusal(op, "approval_required")).toBe(true);
    const plain = { ...op, payload: { status: "in_progress" } } as unknown as Op;
    expect(quietAutoStartRefusal(plain, "approval_required")).toBe(false);
  });

  it("property: a start is accepted iff the oracle says no approval is needed", async () => {
    type Step =
      | { t: "cost"; cents: number }
      | { t: "labor"; minutes: number; rate: number | null }
      | { t: "approve"; cents: number }
      | { t: "reject" }
      | { t: "start" };
    const step: fc.Arbitrary<Step> = fc.oneof(
      fc.record({ t: fc.constant("cost" as const), cents: fc.integer({ min: 0, max: 80_000 }) }),
      fc.record({
        t: fc.constant("labor" as const),
        minutes: fc.integer({ min: 1, max: 240 }),
        rate: fc.option(fc.integer({ min: 0, max: 150 }), { nil: null }),
      }),
      fc.record({
        t: fc.constant("approve" as const),
        cents: fc.integer({ min: 0, max: 300_000 }),
      }),
      fc.record({ t: fc.constant("reject" as const) }),
      fc.record({ t: fc.constant("start" as const) }),
    );
    let seed = 78100;
    await fc.assert(
      fc.asyncProperty(
        fc.option(fc.integer({ min: 0, max: 2000 }), { nil: null }),
        fc.option(fc.integer({ min: 30, max: 1200 }), { nil: null }),
        fc.option(fc.integer({ min: 10, max: 120 }), { nil: null }),
        fc.array(step, { minLength: 1, maxLength: 10 }),
        async (limit, estimate, hourly, steps) => {
          seed += 1;
          const w = await world(seed);
          await w.rate(w.technician, hourly);
          await w.threshold(limit);
          const id = await w.workOrder(estimate === null ? {} : { estimate_min: estimate });
          // the oracle's own books
          let spent = 0;
          let minutes = 0;
          const decisions: Array<{ approved: boolean; amount: number }> = [];
          const oracleCost = () => {
            const remaining =
              estimate !== null && hourly !== null
                ? (Math.max(0, estimate - minutes) / 60) * hourly
                : 0;
            return Math.round((spent + remaining) * 100) / 100;
          };
          for (const s of steps) {
            if (s.t === "cost") {
              expect((await w.cost(id, s.cents / 100)).accepted).toBe(true);
              spent += s.cents / 100;
            } else if (s.t === "labor") {
              expect((await w.labor(id, s.minutes, s.rate)).accepted).toBe(true);
              minutes += s.minutes;
              if (s.rate !== null) spent += Math.round((s.minutes / 60) * s.rate * 100) / 100;
            } else if (s.t === "approve") {
              expect(
                (await w.decide(w.manager, id, "approved", { amount: s.cents / 100 })).accepted,
              ).toBe(true);
              decisions.push({ approved: true, amount: s.cents / 100 });
            } else if (s.t === "reject") {
              expect((await w.decide(w.manager, id, "rejected", { note: "No" })).accepted).toBe(
                true,
              );
              decisions.push({ approved: false, amount: 0 });
            } else {
              const cost = oracleCost();
              const last = decisions.at(-1);
              const covered = last?.approved === true && last.amount >= cost;
              const expectStart = !(limit !== null && cost > limit && !covered);
              const res = await w.move(w.technician, id, "in_progress");
              expect(res.accepted, `cost ${cost} limit ${limit}`).toBe(expectStart);
              if (!expectStart) expect(res.reason).toBe("approval_required");
              // and the shared rule agrees with the oracle
              expect(
                needsApproval(
                  limit,
                  cost,
                  decisions.map((d, i) => ({
                    id: String(i).padStart(3, "0"),
                    decision: d.approved ? "approved" : "rejected",
                    amount: d.amount,
                    at: i,
                  })),
                ),
              ).toBe(!expectStart);
              if (res.accepted) {
                expect((await w.move(w.technician, id, "on_hold", "waiting_parts")).accepted).toBe(
                  true,
                );
              }
            }
          }
        },
      ),
      { numRuns: 25 },
    );
  }, 120_000);
});

describe("configurable hold reasons through the authority (contracts §78.5)", () => {
  it("a label is unique per scope in any case; a delete frees it; a technician writes none", async () => {
    const w = await world(7810);
    const def = async (node: TestNode, label: string, site_id: string | null) => {
      const id = node.newId();
      return {
        id,
        ...(await w.push(node, [
          await node.op("hold_reason_def", id, "create", { label, site_id }),
        ])),
      };
    };
    const crane = await def(w.manager, "Waiting for the crane", SITE_1);
    expect(crane.accepted).toBe(true);
    expect((await def(w.manager, " waiting FOR the crane ", SITE_1)).reason).toBe(
      "hold_reason_label_taken",
    );
    expect((await def(w.managerB, "Waiting for the crane", SITE_2)).accepted).toBe(true);
    expect((await def(w.manager, "Waiting for the crane", null)).accepted).toBe(true);
    expect((await def(w.manager, "waiting for the crane", null)).reason).toBe(
      "hold_reason_label_taken",
    );
    expect(
      (
        await w.push(w.manager, [
          await w.manager.op("hold_reason_def", crane.id, "delete", {
            deleted_at: w.stand.clock.now(),
          }),
        ])
      ).accepted,
    ).toBe(true);
    expect((await def(w.manager, "Waiting for the crane", SITE_1)).accepted).toBe(true);
    expect((await def(w.technician, "Mine", SITE_1)).reason).toBe(
      "technician may not create hold reasons",
    );
  });

  it("a work order names a def only held with other, of its site or org-wide; leaving the hold clears it", async () => {
    const w = await world(7811);
    const make = async (node: TestNode, label: string, site_id: string | null) => {
      const id = node.newId();
      await pushAccepted(w.stand.authority, node, [
        await node.op("hold_reason_def", id, "create", { label, site_id }),
      ]);
      return id;
    };
    const mine = await make(w.manager, "QA hold", SITE_1);
    const org = await make(w.manager, "Shutdown", null);
    const other = await make(w.managerB, "Tank", SITE_2);
    const id = await w.workOrder();
    expect((await w.move(w.technician, id, "in_progress")).accepted).toBe(true);
    expect(
      (await w.move(w.technician, id, "on_hold", "waiting_parts", { hold_reason_def_id: mine }))
        .reason,
    ).toBe("hold_reason_def_needs_other");
    expect(
      (await w.move(w.technician, id, "on_hold", "other", { hold_reason_def_id: other })).reason,
    ).toBe("hold_reason_out_of_scope");
    expect(
      (await w.move(w.technician, id, "on_hold", "other", { hold_reason_def_id: org })).accepted,
    ).toBe(true);
    expect(w.stand.authority.store.get("work_order", id)?.fields.hold_reason_def_id).toBe(org);
    // a def with another status is refused; leaving the hold with null passes
    expect(
      (await w.move(w.technician, id, "in_progress", null, { hold_reason_def_id: mine })).reason,
    ).toBe("hold_reason_def_needs_other");
    expect(
      (await w.move(w.technician, id, "in_progress", null, { hold_reason_def_id: null })).accepted,
    ).toBe(true);
    expect(w.stand.authority.store.get("work_order", id)?.fields.hold_reason_def_id).toBeNull();
    expect(
      (await w.move(w.technician, id, "on_hold", "other", { hold_reason_def_id: mine })).accepted,
    ).toBe(true);
  });
});
