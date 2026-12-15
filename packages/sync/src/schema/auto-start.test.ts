// The first checklist answer starts the work order (contracts §60.1): the writer (`woStatusWrites`,
// `checklistAutoStart`), the authority's two rules for the marked ops (`auto_start_not_open`,
// `transition_not_applied`), the client's quiet drop of a refused auto-start, and properties over
// random answer sequences × statuses × roles on several offline devices: exactly one transition
// per start, never a start on a work order that is not `open`, no answer lost, and no auto-start in
// Needs attention.

import { canWrite, HOLD_REASONS, WO_STATUSES, type WoStatus } from "@lkup/schema";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { ClientNode, LocalWrite } from "../client.ts";
import type { ActorCtx } from "../policy.ts";
import type { EditableState } from "../state.ts";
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
  AUTO_START_KEY,
  AUTO_START_NOT_OPEN,
  checklistAutoStart,
  isAutoStartOp,
  quietAutoStartRefusal,
  withChecklistAutoStart,
  woStatusWrites,
} from "./auto-start.ts";
import { TRANSITION_NOT_APPLIED } from "./invariants.ts";
import { toActor } from "./rows.ts";

const CHECKLIST = {
  version: 1,
  items: [
    { id: "g", label: "Guard intact?", kind: "pass_fail" },
    { id: "n", label: "Note", kind: "text" },
  ],
};

type Role = "manager" | "technician" | "operator";

interface Person {
  client: ClientNode;
  ctx: ActorCtx;
}

interface Plant {
  stand: Stand;
  people: Person[];
  woId: string;
}

/** A stand, one client per role, and an open work order with a checklist on site 1 (operators work on it). */
async function plant(seed: number, roles: readonly Role[]): Promise<Plant> {
  const stand = await createStand({ seed });
  const people: Person[] = [];
  for (const [i, role] of roles.entries()) {
    const ctx = actor(`as${seed}r${i}`, role, [SITE_1]);
    people.push({
      client: await createClient(stand, { seed: seed * 100 + i + 1, actor: ctx }),
      ctx,
    });
  }
  const operators = people.filter((p) => p.ctx.role === "operator").map((p) => p.ctx.actor_id);
  const { id } = await createWo(stand, stand.system, {
    checklist_snapshot: CHECKLIST,
    ...(operators[0] ? { assignee_id: operators[0] } : {}),
    ...(operators.length > 1 ? { helper_ids: operators.slice(1) } : {}),
  });
  for (const p of people) await syncOnce(p.client, stand.authority);
  return { stand, people, woId: id };
}

/** What the web's checklist does for one answer: the answer and the Start it brings, in one batch. */
async function answer(w: Plant, p: Person, item: "g" | "n", pass: boolean): Promise<LocalWrite[]> {
  const fields = item === "g" ? { pass } : { text: pass ? "ok" : "worn" };
  const writes = withChecklistAutoStart(
    [
      {
        entity: "checklist_result",
        kind: "append",
        payload: { work_order_id: w.woId, item_id: item, ...fields },
      },
    ],
    {
      workOrder: p.client.get("work_order", w.woId),
      actor: toActor(p.ctx),
      now: w.stand.clock.now(),
    },
  );
  for (const write of writes) await p.client.localWrite(write);
  return writes;
}

/** What the action bar does: a status change the person may make from what their device shows. */
async function act(w: Plant, p: Person, pick: number): Promise<boolean> {
  const wo = p.client.get("work_order", w.woId);
  if (wo?.cls !== "editable") return false;
  const from = (wo.fields.status ?? "open") as WoStatus;
  const choices = (["in_progress", "on_hold", "done", "open"] as const).filter((to) =>
    ({
      open: ["in_progress"],
      in_progress: ["on_hold", "done", "open"],
      on_hold: ["in_progress", "open"],
      done: ["open"],
      closed: ["open"],
    })[from].includes(to),
  );
  const to = choices[pick % choices.length];
  if (!to) return false;
  for (const write of woStatusWrites({
    workOrderId: w.woId,
    from,
    to,
    reason: to === "on_hold" ? HOLD_REASONS[0] : null,
    personId: p.ctx.actor_id,
    now: w.stand.clock.now(),
  }))
    await p.client.localWrite(write);
  return true;
}

async function syncAll(w: Plant): Promise<void> {
  for (let round = 0; round < 2; round++)
    for (const p of w.people) await syncOnce(p.client, w.stand.authority);
}

/** The accepted entries of the log, in order. */
function acceptedLog(w: Plant) {
  return w.stand.authority.log
    .filter((e) => e.receipt.result.status === "accepted")
    .map((e) => e.op);
}

function woState(w: Plant): EditableState {
  const s = w.stand.authority.store.get("work_order", w.woId);
  if (s?.cls !== "editable") throw new Error("work order missing");
  return s;
}

/**
 * Replays the accepted log of the work order: every marked update was applied to an `open` work
 * order, every marked transition follows its own node's marked update (one each), and the counts
 * match. Returns the transitions in order.
 */
function checkLog(w: Plant): Array<{ from: unknown; to: unknown; marked: boolean }> {
  let status: unknown = "open";
  let lastSetter: { node: string; marked: boolean; paired: boolean } | null = null;
  const transitions: Array<{ from: unknown; to: unknown; marked: boolean }> = [];
  let markedUpdates = 0;
  let markedTransitions = 0;
  for (const op of acceptedLog(w)) {
    if (op.entity === "work_order" && op.entity_id === w.woId && "status" in op.payload) {
      const marked = isAutoStartOp(op);
      if (marked) {
        expect(status).toBe("open"); // never a start on a work order that is not open
        expect(op.payload.status).toBe("in_progress");
        markedUpdates++;
      }
      status = op.payload.status;
      lastSetter = { node: op.node_id, marked, paired: false };
    }
    if (op.entity === "wo_status_transition" && op.payload.work_order_id === w.woId) {
      const marked = isAutoStartOp(op);
      transitions.push({ from: op.payload.from_status, to: op.payload.to_status, marked });
      if (marked) {
        markedTransitions++;
        expect(op.payload).toMatchObject({ from_status: "open", to_status: "in_progress" });
        expect(status).toBe("in_progress");
        expect(lastSetter).toMatchObject({ node: op.node_id, marked: true, paired: false });
        if (lastSetter) lastSetter.paired = true;
      }
    }
  }
  expect(markedTransitions).toBe(markedUpdates);
  return transitions;
}

describe("woStatusWrites (contracts §60.1: the one builder of Start and the auto-start)", () => {
  const base = { workOrderId: "WO1", personId: "P1", now: 1234 };

  it("Start is the status update and the open → in_progress transition", () => {
    expect(woStatusWrites({ ...base, from: "open", to: "in_progress" })).toEqual([
      {
        entity: "work_order",
        entity_id: "WO1",
        kind: "update",
        payload: { status: "in_progress" },
      },
      {
        entity: "wo_status_transition",
        kind: "append",
        payload: {
          work_order_id: "WO1",
          from_status: "open",
          to_status: "in_progress",
          reason: null,
        },
      },
    ]);
  });

  it("a hold carries its reason, leaving it clears it, Done stamps and a reopen clears the close", () => {
    const [hold, holdT] = woStatusWrites({
      ...base,
      from: "in_progress",
      to: "on_hold",
      reason: "waiting_parts",
    });
    expect(hold?.payload).toEqual({ status: "on_hold", hold_reason: "waiting_parts" });
    expect(holdT?.payload.reason).toBe("waiting_parts");
    expect(woStatusWrites({ ...base, from: "on_hold", to: "in_progress" })[0]?.payload).toEqual({
      status: "in_progress",
      hold_reason: null,
    });
    expect(
      woStatusWrites({ ...base, from: "in_progress", to: "done", extra: { cause: "worn" } })[0]
        ?.payload,
    ).toEqual({ status: "done", cause: "worn", closed_at: 1234, closed_by: "P1" });
    expect(woStatusWrites({ ...base, from: "done", to: "open" })[0]?.payload).toEqual({
      status: "open",
      closed_at: null,
      closed_by: null,
    });
    expect(woStatusWrites({ ...base, from: "in_progress", to: "open" })[0]?.payload).toEqual({
      status: "open",
    });
  });

  it("contracts §78.5: a hold with other names its def; leaving a hold clears one when asked", () => {
    const hold = (reason: string, def: string | null) =>
      woStatusWrites({ ...base, from: "in_progress", to: "on_hold", reason, reasonDefId: def })[0]
        ?.payload;
    expect(hold("other", "D1")).toEqual({
      status: "on_hold",
      hold_reason: "other",
      hold_reason_def_id: "D1",
    });
    // a def rides only with other
    expect(hold("waiting_parts", "D1")).toEqual({
      status: "on_hold",
      hold_reason: "waiting_parts",
    });
    expect(
      woStatusWrites({
        ...base,
        from: "on_hold",
        to: "on_hold",
        reason: "waiting_parts",
        clearReasonDef: true,
      })[0]?.payload,
    ).toEqual({ status: "on_hold", hold_reason: "waiting_parts", hold_reason_def_id: null });
    expect(
      woStatusWrites({ ...base, from: "on_hold", to: "in_progress", clearReasonDef: true })[0]
        ?.payload,
    ).toEqual({ status: "in_progress", hold_reason: null, hold_reason_def_id: null });
  });
});

describe("checklistAutoStart (contracts §60.1)", () => {
  const wo = (fields: Record<string, unknown>): EditableState =>
    ({
      cls: "editable",
      entity: "work_order",
      entity_id: "WO1",
      fields: { site_id: SITE_1, title: "pump", ...fields },
      _clocks: {},
      _conflicts: [],
    }) as unknown as EditableState;
  const tech = toActor(actor("t", "technician", [SITE_1]));
  const op = toActor(actor("o", "operator", [SITE_1]));

  it("starts an open work order for a person who may change its status, marked on both ops", () => {
    const writes = checklistAutoStart({ workOrder: wo({ status: "open" }), actor: tech, now: 1 });
    expect(writes.map((w) => [w.entity, w.payload.status ?? w.payload.to_status])).toEqual([
      ["work_order", "in_progress"],
      ["wo_status_transition", "in_progress"],
    ]);
    for (const w of writes) {
      expect(w.payload[AUTO_START_KEY]).toBe("checklist");
      expect(isAutoStartOp(w)).toBe(true);
    }
    // the unset status is the schema's default `open`
    expect(checklistAutoStart({ workOrder: wo({}), actor: tech, now: 1 })).toHaveLength(2);
  });

  it("writes nothing on another status, a deleted or unknown work order, or for an outsider", () => {
    for (const status of WO_STATUSES.filter((s) => s !== "open"))
      expect(checklistAutoStart({ workOrder: wo({ status }), actor: tech, now: 1 })).toEqual([]);
    expect(
      checklistAutoStart({ workOrder: wo({ status: "open", deleted_at: 5 }), actor: tech, now: 1 }),
    ).toEqual([]);
    expect(checklistAutoStart({ workOrder: undefined, actor: tech, now: 1 })).toEqual([]);
    expect(checklistAutoStart({ workOrder: wo({ status: "open" }), actor: null, now: 1 })).toEqual(
      [],
    );
    // an operator the work order is not assigned to may neither answer nor start it
    expect(checklistAutoStart({ workOrder: wo({ status: "open" }), actor: op, now: 1 })).toEqual(
      [],
    );
    // the assignee operator may move the status (the matrix), so the answer starts it
    expect(
      checklistAutoStart({
        workOrder: wo({ status: "open", assignee_id: op.person_id }),
        actor: op,
        now: 1,
      }),
    ).toHaveLength(2);
  });

  it("property: the answer always stays first and whole; the start comes iff open and the matrix allows the status", () => {
    const roles = ["operator", "technician", "manager", "admin"] as const;
    fc.assert(
      fc.property(
        fc.constantFrom(...WO_STATUSES),
        fc.constantFrom(...roles),
        fc.boolean(),
        fc.boolean(),
        (status, role, assigned, deleted) => {
          const a = toActor(actor("x", role, [SITE_1]));
          const state = wo({
            status,
            ...(assigned ? { assignee_id: a.person_id } : {}),
            ...(deleted ? { deleted_at: 9 } : {}),
          });
          const answerWrite: LocalWrite = {
            entity: "checklist_result",
            kind: "append",
            payload: { work_order_id: "WO1", item_id: "g", pass: true },
          };
          const writes = withChecklistAutoStart([answerWrite], {
            workOrder: state,
            actor: a,
            now: 1,
          });
          expect(writes[0]).toEqual(answerWrite);
          const may = canWrite(
            a,
            "work_order",
            "update",
            { id: "WO1", ...state.fields },
            {
              status: "in_progress",
            },
          ).ok;
          const starts = status === "open" && !deleted && may;
          expect(writes.length).toBe(starts ? 3 : 1);
        },
      ),
      { numRuns: 200 },
    );
  });
});

describe("quietAutoStartRefusal (contracts §60.1)", () => {
  const marked = (entity: string, kind: "update" | "append") =>
    ({ entity, kind, payload: { [AUTO_START_KEY]: "checklist" } }) as never;
  it("drops a marked op refused because the work order was no longer open, nothing else", () => {
    for (const reason of [
      AUTO_START_NOT_OPEN,
      TRANSITION_NOT_APPLIED,
      "stale_write: status",
      "transition done -> in_progress is not allowed",
    ]) {
      expect(quietAutoStartRefusal(marked("work_order", "update"), reason)).toBe(true);
      expect(quietAutoStartRefusal(marked("wo_status_transition", "append"), reason)).toBe(true);
    }
    expect(quietAutoStartRefusal(marked("work_order", "update"), "technician may not …")).toBe(
      false,
    );
    expect(quietAutoStartRefusal(marked("work_order", "update"), "not_found")).toBe(false);
    // an unmarked Start is the person's own: it is never dropped
    const plain = { entity: "work_order", kind: "update", payload: { status: "in_progress" } };
    expect(quietAutoStartRefusal(plain as never, AUTO_START_NOT_OPEN)).toBe(false);
    expect(quietAutoStartRefusal(marked("checklist_result", "append"), AUTO_START_NOT_OPEN)).toBe(
      false,
    );
  });
});

describe("the authority and the client (contracts §60.1)", () => {
  it("the first answer starts the work order: status in progress, one transition, later answers write only themselves", async () => {
    const w = await plant(601, ["technician"]);
    const [tech] = w.people as [Person];
    expect(await answer(w, tech, "g", true)).toHaveLength(3);
    // the view shows the start at once, offline
    expect(tech.client.get("work_order", w.woId)?.fields.status).toBe("in_progress");
    w.stand.clock.advance(1000);
    expect(await answer(w, tech, "n", true)).toHaveLength(1);
    await syncAll(w);
    expect(woState(w).fields.status).toBe("in_progress");
    expect(checkLog(w)).toEqual([{ from: "open", to: "in_progress", marked: true }]);
    expect(tech.client.attention()).toEqual([]);
  });

  it("a held work order is not resumed by an offline answer; the refusal stays out of Needs attention and the answer stands", async () => {
    const w = await plant(602, ["technician", "manager"]);
    const [tech, manager] = w.people as [Person, Person];
    // the technician answers offline while the work order is open on their phone
    await answer(w, tech, "g", false);
    w.stand.clock.advance(1000);
    // meanwhile the manager starts and holds it online
    await act(w, manager, 0);
    await syncOnce(manager.client, w.stand.authority);
    w.stand.clock.advance(1000);
    await act(w, manager, 0); // in_progress → on_hold
    await syncOnce(manager.client, w.stand.authority);
    expect(woState(w).fields.status).toBe("on_hold");
    w.stand.clock.advance(1000);
    await syncAll(w);
    // the start was refused (stale or not open), the answer accepted, the hold kept
    expect(woState(w).fields.status).toBe("on_hold");
    const refused = w.stand.authority.log.filter(
      (e) => e.receipt.result.status === "rejected" && isAutoStartOp(e.op),
    );
    expect(refused.map((e) => e.op.entity).sort()).toEqual(["wo_status_transition", "work_order"]);
    expect([...w.stand.authority.store.scan("checklist_result")]).toHaveLength(1);
    expect(tech.client.attention()).toEqual([]);
    // kept as evidence for recovery, born discarded
    expect(tech.client.needsAttention.map((i) => i.status)).toEqual(["discarded", "discarded"]);
    expect(tech.client.get("work_order", w.woId)?.fields.status).toBe("on_hold");
    expect(checkLog(w).filter((t) => t.marked)).toEqual([]);
  });

  it("a marked start on a work order held while the answer was in flight is refused auto_start_not_open (a plain resume is not)", async () => {
    const w = await plant(603, ["technician", "manager"]);
    const [tech, manager] = w.people as [Person, Person];
    await act(w, manager, 0);
    await syncOnce(manager.client, w.stand.authority);
    w.stand.clock.advance(1000);
    await act(w, manager, 0); // hold
    await syncOnce(manager.client, w.stand.authority);
    w.stand.clock.advance(1000);
    // a forged marked start written after the hold (the device thought it open)
    for (const write of checklistAutoStart({
      workOrder: { ...woState(w), fields: { ...woState(w).fields, status: "open" } },
      actor: toActor(tech.ctx),
      now: w.stand.clock.now(),
    }))
      await tech.client.localWrite(write);
    const res = await w.stand.authority.push(tech.client.pendingOps(), {
      node_id: tech.client.node_id,
    });
    expect(res.rejected.map((r) => r.reason)).toEqual([
      AUTO_START_NOT_OPEN,
      TRANSITION_NOT_APPLIED,
    ]);
    // the person's own Resume still works
    await syncAll(w);
    w.stand.clock.advance(1000);
    expect(await act(w, tech, 0)).toBe(true); // on_hold → in_progress
    await syncAll(w);
    expect(woState(w).fields.status).toBe("in_progress");
    expect(tech.client.attention()).toEqual([]);
  });

  it("two offline phones answer the same open work order: one start, one transition, both answers", async () => {
    const w = await plant(604, ["technician", "operator"]);
    const [tech, operator] = w.people as [Person, Person];
    await answer(w, tech, "g", true);
    w.stand.clock.advance(500);
    await answer(w, operator, "n", true);
    w.stand.clock.advance(500);
    await syncAll(w);
    expect(woState(w).fields.status).toBe("in_progress");
    expect(checkLog(w)).toEqual([{ from: "open", to: "in_progress", marked: true }]);
    expect([...w.stand.authority.store.scan("checklist_result")]).toHaveLength(2);
    expect([...w.stand.authority.store.scan("wo_status_transition")]).toHaveLength(1);
    for (const p of w.people) expect(p.client.attention()).toEqual([]);
  });

  it("a marked transition without its own start is refused transition_not_applied", async () => {
    const w = await plant(605, ["technician", "manager"]);
    const [tech, manager] = w.people as [Person, Person];
    await act(w, manager, 0); // the manager starts it
    await syncOnce(manager.client, w.stand.authority);
    w.stand.clock.advance(1000);
    const t = await tech.client.localWrite({
      entity: "wo_status_transition",
      kind: "append",
      payload: {
        work_order_id: w.woId,
        from_status: "open",
        to_status: "in_progress",
        reason: null,
        [AUTO_START_KEY]: "checklist",
      },
    });
    const res = await w.stand.authority.push([t], { node_id: tech.client.node_id });
    expect(res.rejected[0]?.reason).toBe(TRANSITION_NOT_APPLIED);
  });
});

describe("properties (contracts §60.1)", () => {
  const roleArb = fc.constantFrom<Role>("manager", "technician", "operator");
  const step = (n: number) =>
    fc.oneof(
      fc.record({
        k: fc.constant("answer" as const),
        who: fc.nat(n - 1),
        item: fc.constantFrom<"g" | "n">("g", "n"),
        pass: fc.boolean(),
      }),
      fc.record({ k: fc.constant("sync" as const), who: fc.nat(n - 1) }),
      fc.record({ k: fc.constant("act" as const), who: fc.nat(n - 1), pick: fc.nat(3) }),
    );

  it("answers only: exactly one transition (open → in progress), no answer lost, nothing in Needs attention", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 1, max: 10_000 }),
        fc.array(roleArb, { minLength: 1, maxLength: 3 }),
        fc.array(
          fc.tuple(fc.nat(2), fc.constantFrom<"g" | "n">("g", "n"), fc.boolean(), fc.boolean()),
          {
            minLength: 1,
            maxLength: 8,
          },
        ),
        async (seed, roles, answers) => {
          const w = await plant(1000 + seed, roles);
          let written = 0;
          for (const [who, item, pass, sync] of answers) {
            const p = w.people[who % w.people.length] as Person;
            await answer(w, p, item, pass);
            written++;
            w.stand.clock.advance(250);
            if (sync) await syncOnce(p.client, w.stand.authority);
          }
          await syncAll(w);
          expect(checkLog(w)).toEqual([{ from: "open", to: "in_progress", marked: true }]);
          expect(woState(w).fields.status).toBe("in_progress");
          expect([...w.stand.authority.store.scan("checklist_result")]).toHaveLength(written);
          for (const p of w.people) {
            expect(p.client.attention()).toEqual([]);
            expect(p.client.pendingOps()).toEqual([]);
            expect(p.client.get("work_order", w.woId)?.fields.status).toBe("in_progress");
          }
        },
      ),
      { numRuns: 25 },
    );
  });

  it("answers × status changes × roles: a start only on an open work order, each with exactly one transition, no answer lost, no auto-start in Needs attention", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 1, max: 10_000 }),
        fc.array(roleArb, { minLength: 2, maxLength: 3 }),
        fc.array(step(3), { minLength: 1, maxLength: 14 }),
        async (seed, roles, steps) => {
          const w = await plant(20_000 + seed, roles);
          let written = 0;
          for (const s of steps) {
            const p = w.people[s.who % w.people.length] as Person;
            if (s.k === "answer") {
              await answer(w, p, s.item, s.pass);
              written++;
            } else if (s.k === "act") await act(w, p, s.pick);
            else await syncOnce(p.client, w.stand.authority);
            w.stand.clock.advance(300);
          }
          await syncAll(w);
          checkLog(w);
          expect([...w.stand.authority.store.scan("checklist_result")]).toHaveLength(written);
          for (const p of w.people) {
            expect(p.client.pendingOps()).toEqual([]);
            for (const item of p.client.attention()) {
              expect(isAutoStartOp(item.op)).toBe(false);
              expect(item.op.entity).not.toBe("checklist_result");
            }
          }
        },
      ),
      { numRuns: 30 },
    );
  });
});
