// Contracts §112: the hold reason of the plant's own on the transition row.
//   - `woStatusWrites` writes `reason_def_id` on the transition exactly when it writes
//     `hold_reason_def_id` on the work order (a property over random changes);
//   - the two invariants (`transition_reason_def_needs_other`, `transition_reason_def_out_of_scope`)
//     against an oracle, as a model-based property over random defs and transitions, and through
//     the authority for the cases that matter (`fk_missing`, a def deleted meanwhile, a retract);
//   - the history keeps the own reason after the hold ends (the work order clears its own);
//   - Needs attention's retry of a refused hold keeps it.

import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { Op } from "../op.ts";
import type { InvariantCtx, Role } from "../policy.ts";
import type { EntityState } from "../state.ts";
import {
  actor,
  createStand,
  createTestNode,
  enrol,
  pushAccepted,
  SITE_1,
  SITE_2,
  type TestNode,
} from "../testkit.ts";
import {
  TRANSITION_REASON_DEF_NEEDS_OTHER,
  TRANSITION_REASON_DEF_OUT_OF_SCOPE,
  transitionReasonDefInvariant,
} from "./approvals.ts";
import { woStatusWrites } from "./auto-start.ts";
import { transitionAttentionPairing } from "./invariants.ts";

const WO_STATUSES = ["open", "in_progress", "on_hold", "done", "closed"] as const;
const HOLD_REASONS = [
  "waiting_parts",
  "waiting_vendor",
  "waiting_approval",
  "waiting_access",
  "other",
] as const;

// ----- the builder ---------------------------------------------------------------------------

describe("woStatusWrites carries the own reason to the transition (contracts §112.2)", () => {
  const base = { workOrderId: "WO1", personId: "P1", now: 1234 };

  it("a hold with other and a def names it on the update and on the transition", () => {
    const [update, transition] = woStatusWrites({
      ...base,
      from: "in_progress",
      to: "on_hold",
      reason: "other",
      reasonDefId: "D1",
    });
    expect(update?.payload).toEqual({
      status: "on_hold",
      hold_reason: "other",
      hold_reason_def_id: "D1",
    });
    expect(transition?.payload).toEqual({
      work_order_id: "WO1",
      from_status: "in_progress",
      to_status: "on_hold",
      reason: "other",
      reason_def_id: "D1",
    });
  });

  it("no key on any other change: a built-in reason, a def without other, leaving the hold", () => {
    const keyOf = (c: Parameters<typeof woStatusWrites>[0]) => woStatusWrites(c)[1]?.payload ?? {};
    expect(
      "reason_def_id" in
        keyOf({ ...base, from: "in_progress", to: "on_hold", reason: "waiting_parts" }),
    ).toBe(false);
    expect(
      "reason_def_id" in
        keyOf({
          ...base,
          from: "in_progress",
          to: "on_hold",
          reason: "waiting_parts",
          reasonDefId: "D1",
        }),
    ).toBe(false);
    expect(
      "reason_def_id" in keyOf({ ...base, from: "in_progress", to: "on_hold", reason: "other" }),
    ).toBe(false);
    // leaving the hold clears the work order's def, the transition has no key
    const leave = woStatusWrites({
      ...base,
      from: "on_hold",
      to: "in_progress",
      clearReasonDef: true,
    });
    expect(leave[0]?.payload).toMatchObject({ hold_reason_def_id: null });
    expect("reason_def_id" in (leave[1]?.payload ?? {})).toBe(false);
  });

  it("property: the transition names the own reason iff the update does, and the same one", () => {
    fc.assert(
      fc.property(
        fc.constantFrom(...WO_STATUSES),
        fc.constantFrom(...WO_STATUSES),
        fc.option(fc.constantFrom(...HOLD_REASONS), { nil: null }),
        fc.option(fc.constantFrom("D1", "D2", "D3"), { nil: null }),
        fc.boolean(),
        (from, to, reason, def, clear) => {
          const [update, transition] = woStatusWrites({
            workOrderId: "WO1",
            personId: "P1",
            now: 1,
            from,
            to,
            reason,
            reasonDefId: def,
            clearReasonDef: clear,
          });
          const onUpdate = update?.payload.hold_reason_def_id;
          const onRow = transition?.payload.reason_def_id;
          const own = to === "on_hold" && reason === "other" && def !== null;
          // the row carries the key only for a hold with other and a def, and it is the update's
          expect(onRow).toBe(own ? def : undefined);
          if (own) expect(onUpdate).toBe(onRow);
          // the work order keeps its way of clearing; the row never carries null
          expect(onRow === null).toBe(false);
          // the hold reason on the row is the one on the update
          if (to === "on_hold")
            expect(transition?.payload.reason).toBe(update?.payload.hold_reason);
        },
      ),
      { numRuns: 300 },
    );
  });
});

// ----- the invariants, against an oracle -----------------------------------------------------

describe("transitionReasonDefInvariant (contracts §112.3)", () => {
  interface Def {
    id: string;
    site: string | null;
    deleted: boolean;
  }

  /** A fake state: one work order on `woSite` and the defs. */
  function ctxOf(op: Op, woSite: string, defs: readonly Def[]): InvariantCtx {
    const lookup = (entity: string, id: string): EntityState | undefined => {
      if (entity === "work_order" && id === "WO1") {
        return {
          cls: "editable",
          entity,
          entity_id: id,
          fields: { site_id: woSite, status: "on_hold" },
          _clocks: {},
        };
      }
      const d = entity === "hold_reason_def" ? defs.find((x) => x.id === id) : undefined;
      if (!d) return undefined;
      return {
        cls: "editable",
        entity,
        entity_id: id,
        fields: { site_id: d.site, label: d.id, deleted_at: d.deleted ? 5 : null },
        _clocks: {},
      };
    };
    return { op, current: undefined, lookup, scan: () => [] };
  }

  const op = (kind: Op["kind"], payload: Record<string, unknown>): Op =>
    ({
      op_id: "O1",
      node_id: "N1",
      actor_id: "A1",
      entity: "wo_status_transition",
      entity_id: "T1",
      kind,
      payload,
      hlc: "0",
    }) as unknown as Op;

  it("property: refused iff a def is named for anything but a hold with other, or for a site's def of another site", () => {
    const defArb = fc.record({
      site: fc.constantFrom<string | null>(null, SITE_1, SITE_2),
      deleted: fc.boolean(),
    });
    fc.assert(
      fc.property(
        fc.constantFrom(SITE_1, SITE_2),
        fc.array(defArb, { minLength: 0, maxLength: 4 }),
        fc.constantFrom<Op["kind"]>("append", "retract", "create", "update"),
        fc.constantFrom(...WO_STATUSES),
        fc.constantFrom<string | null | undefined>(
          "other",
          "waiting_parts",
          "approved",
          "typed words",
          null,
          undefined,
        ),
        // absent, null, an existing def (by index), a def that is not in state
        fc.oneof(
          fc.constant<"absent" | "null" | "missing">("absent"),
          fc.constant<"absent" | "null" | "missing">("null"),
          fc.constant<"absent" | "null" | "missing">("missing"),
          fc.nat({ max: 3 }),
        ),
        (woSite, rawDefs, kind, to, reason, pick) => {
          const defs: Def[] = rawDefs.map((d, i) => ({ id: `D${i}`, ...d }));
          const payload: Record<string, unknown> = {
            work_order_id: "WO1",
            from_status: "in_progress",
            to_status: to,
          };
          if (reason !== undefined) payload.reason = reason;
          let named: Def | null = null;
          if (pick === "null") payload.reason_def_id = null;
          else if (pick === "missing") payload.reason_def_id = "D9";
          else if (typeof pick === "number") {
            named = defs[pick] ?? null;
            payload.reason_def_id = named ? named.id : "D9";
          }
          if (kind === "retract") payload.retracts = "T0";
          const got = transitionReasonDefInvariant(ctxOf(op(kind, payload), woSite, defs));

          // the oracle, from the contract: only an append that names a def is judged
          let want: string | null = null;
          const names = typeof payload.reason_def_id === "string";
          if (kind === "append" && names) {
            if (to !== "on_hold" || reason !== "other") want = TRANSITION_REASON_DEF_NEEDS_OTHER;
            else if (named !== null && named.site !== null && named.site !== woSite) {
              want = TRANSITION_REASON_DEF_OUT_OF_SCOPE;
            }
          }
          expect(got).toBe(want);
        },
      ),
      { numRuns: 500 },
    );
  });

  it("a def deleted meanwhile is accepted: the offline phone chose it (contracts §112.3)", () => {
    const defs: Def[] = [{ id: "D0", site: SITE_1, deleted: true }];
    const row = op("append", {
      work_order_id: "WO1",
      from_status: "in_progress",
      to_status: "on_hold",
      reason: "other",
      reason_def_id: "D0",
    });
    expect(transitionReasonDefInvariant(ctxOf(row, SITE_1, defs))).toBeNull();
  });
});

// ----- through the authority -----------------------------------------------------------------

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
  const managerB = await mk("managerB", "manager", [SITE_2], 30);
  const technician = await mk("tech", "technician", [SITE_1], 20);
  const tick = () => stand.clock.advance(1000);
  const push = async (node: TestNode, ops: Op[]) => {
    tick();
    const res = await stand.authority.push(ops, { node_id: node.node_id });
    return {
      accepted: res.accepted.length === ops.length,
      reason: res.rejected[0]?.reason ?? null,
      reasons: res.rejected.map((r) => r.reason),
    };
  };
  const def = async (node: TestNode, label: string, site_id: string | null) => {
    const id = node.newId();
    tick();
    await pushAccepted(stand.authority, node, [
      await node.op("hold_reason_def", id, "create", { label, site_id }),
    ]);
    return id;
  };
  const workOrder = async (extra: Record<string, unknown> = {}) => {
    const id = manager.newId();
    tick();
    await pushAccepted(stand.authority, manager, [
      await manager.op("work_order", id, "create", {
        site_id: SITE_1,
        title: "Gearbox",
        assignee_id: technician.actor.actor_id,
        ...extra,
      }),
    ]);
    return id;
  };
  const statusOf = (id: string) => stand.authority.store.get("work_order", id)?.fields.status;
  /** The writes of `woStatusWrites` as one push from `node`, like `writeMany`. */
  const change = async (
    node: TestNode,
    id: string,
    to: (typeof WO_STATUSES)[number],
    extra: Partial<Parameters<typeof woStatusWrites>[0]> = {},
  ) => {
    const from = (statusOf(id) ?? "open") as (typeof WO_STATUSES)[number];
    const writes = woStatusWrites({
      workOrderId: id,
      from,
      to,
      personId: node.actor.actor_id,
      now: stand.clock.now(),
      ...extra,
    });
    const ops: Op[] = [];
    for (const w of writes) {
      ops.push(await node.op(w.entity, w.entity_id ?? node.newId(), w.kind, w.payload));
    }
    return push(node, ops);
  };
  const transitions = (id: string) =>
    [...stand.authority.store.scan("wo_status_transition")]
      .filter((t) => t.fields.work_order_id === id)
      .map((t) => t.fields);
  return {
    stand,
    manager,
    managerB,
    technician,
    tick,
    push,
    def,
    workOrder,
    statusOf,
    change,
    transitions,
  };
}

describe("the own reason on the transition through the authority (contracts §112)", () => {
  it("the row is accepted with the def, and the history keeps it after Resume while the work order clears its own", async () => {
    const w = await world(11201);
    const crane = await w.def(w.manager, "Waiting for the crane", SITE_1);
    const id = await w.workOrder();
    expect((await w.change(w.technician, id, "in_progress")).accepted).toBe(true);
    expect(
      (await w.change(w.technician, id, "on_hold", { reason: "other", reasonDefId: crane }))
        .accepted,
    ).toBe(true);
    expect(w.stand.authority.store.get("work_order", id)?.fields.hold_reason_def_id).toBe(crane);
    expect(
      (await w.change(w.technician, id, "in_progress", { clearReasonDef: true })).accepted,
    ).toBe(true);
    // the work order has forgotten the reason, the history has not
    expect(w.stand.authority.store.get("work_order", id)?.fields.hold_reason_def_id).toBeNull();
    const holds = w.transitions(id).filter((t) => t.to_status === "on_hold");
    expect(holds).toHaveLength(1);
    expect(holds[0]).toMatchObject({ reason: "other", reason_def_id: crane });
    expect(
      w
        .transitions(id)
        .filter((t) => t.to_status !== "on_hold")
        .every((t) => t.reason_def_id === undefined),
    ).toBe(true);
  });

  it("refuses the key on a move that is not a hold with other, and a def of another site", async () => {
    const w = await world(11202);
    const mine = await w.def(w.manager, "QA hold", SITE_1);
    const theirs = await w.def(w.managerB, "Tank", SITE_2);
    const org = await w.def(w.manager, "Shutdown", null);
    // a transition built by hand on a fresh work order each time (a refused row does not undo its
    // accepted status change): a def on a built-in reason, on a Done, on a def of another site
    const hand = async (payload: Record<string, unknown>, status: Record<string, unknown>) => {
      const id = await w.workOrder();
      await w.change(w.technician, id, "in_progress");
      return w.push(w.technician, [
        await w.technician.op("work_order", id, "update", status),
        await w.technician.op("wo_status_transition", w.technician.newId(), "append", {
          work_order_id: id,
          from_status: "in_progress",
          ...payload,
        }),
      ]);
    };
    expect(
      (
        await hand(
          { to_status: "on_hold", reason: "waiting_parts", reason_def_id: mine },
          { status: "on_hold", hold_reason: "waiting_parts" },
        )
      ).reasons,
    ).toEqual([TRANSITION_REASON_DEF_NEEDS_OTHER]);
    expect(
      (
        await hand(
          { to_status: "done", reason: null, reason_def_id: mine },
          { status: "done", closed_at: 1 },
        )
      ).reasons,
    ).toEqual([TRANSITION_REASON_DEF_NEEDS_OTHER]);
    // another site's def: the work order's own update refuses it (and so the row rides refused,
    // `transition_not_applied`); with a status change that names none, the row's own rule says so
    const viaUpdate = await hand(
      { to_status: "on_hold", reason: "other", reason_def_id: theirs },
      { status: "on_hold", hold_reason: "other", hold_reason_def_id: theirs },
    );
    expect(viaUpdate.reasons).toContain("hold_reason_out_of_scope");
    const crossed = await hand(
      { to_status: "on_hold", reason: "other", reason_def_id: theirs },
      { status: "on_hold", hold_reason: "other" },
    );
    expect(crossed.reasons).toEqual([TRANSITION_REASON_DEF_OUT_OF_SCOPE]);
    // the org-wide one and the site's own pass
    for (const def of [org, mine]) {
      expect(
        (
          await hand(
            { to_status: "on_hold", reason: "other", reason_def_id: def },
            { status: "on_hold", hold_reason: "other", hold_reason_def_id: def },
          )
        ).accepted,
      ).toBe(true);
    }
  });

  it("a def that does not exist is fk_missing; a def deleted meanwhile still passes", async () => {
    const w = await world(11203);
    const crane = await w.def(w.manager, "Waiting for the crane", SITE_1);
    const id = await w.workOrder();
    await w.change(w.technician, id, "in_progress");
    const ghost = w.technician.newId();
    const missing = await w.change(w.technician, id, "on_hold", {
      reason: "other",
      reasonDefId: ghost,
    });
    expect(missing.accepted).toBe(false);
    expect(missing.reasons).toContain("fk_missing: reason_def_id");
    // the manager removes the reason while the technician's phone is offline
    w.tick();
    await pushAccepted(w.stand.authority, w.manager, [
      await w.manager.op("hold_reason_def", crane, "delete", { deleted_at: w.stand.clock.now() }),
    ]);
    const late = await w.change(w.technician, id, "on_hold", {
      reason: "other",
      reasonDefId: crane,
    });
    expect(late.accepted).toBe(true);
    expect(w.transitions(id).find((t) => t.to_status === "on_hold")?.reason_def_id).toBe(crane);
  });

  it("a transition from an old phone (no key) is accepted as before and reads as Other", async () => {
    const w = await world(11204);
    const crane = await w.def(w.manager, "Waiting for the crane", SITE_1);
    const id = await w.workOrder();
    await w.change(w.technician, id, "in_progress");
    // a build 23: the work order names the def, its transition does not
    expect(
      (
        await w.push(w.technician, [
          await w.technician.op("work_order", id, "update", {
            status: "on_hold",
            hold_reason: "other",
            hold_reason_def_id: crane,
          }),
          await w.technician.op("wo_status_transition", w.technician.newId(), "append", {
            work_order_id: id,
            from_status: "in_progress",
            to_status: "on_hold",
            reason: "other",
          }),
        ])
      ).accepted,
    ).toBe(true);
    const row = w.transitions(id).find((t) => t.to_status === "on_hold");
    expect(row).toMatchObject({ reason: "other" });
    expect(row?.reason_def_id).toBeUndefined();
  });

  it("a retract of a hold row keeps its copy of the key and is not judged again", async () => {
    const w = await world(11205);
    const crane = await w.def(w.manager, "Waiting for the crane", SITE_1);
    const id = await w.workOrder();
    await w.change(w.technician, id, "in_progress");
    await w.change(w.technician, id, "on_hold", { reason: "other", reasonDefId: crane });
    const row = [...w.stand.authority.store.scan("wo_status_transition")].find(
      (t) => t.fields.to_status === "on_hold",
    );
    expect(row?.cls).toBe("row");
    if (row?.cls !== "row") return;
    const retract = await w.manager.op("wo_status_transition", w.manager.newId(), "retract", {
      work_order_id: id,
      from_status: "in_progress",
      to_status: "on_hold",
      reason: "other",
      reason_def_id: crane,
      retracts: row.entity_id,
    });
    const res = await w.push(w.manager, [retract]);
    expect(res.reasons).not.toContain(TRANSITION_REASON_DEF_NEEDS_OTHER);
    expect(res.reasons).not.toContain(TRANSITION_REASON_DEF_OUT_OF_SCOPE);
  });

  it("property: holds built by woStatusWrites with a def of the site or org-wide are accepted and remembered; a def of another site is refused whole", async () => {
    type Pick = "site" | "org" | "other_site" | "none";
    let seed = 11300;
    await fc.assert(
      fc.asyncProperty(
        fc.array(
          fc.record({
            reason: fc.constantFrom(...HOLD_REASONS),
            pick: fc.constantFrom<Pick>("site", "org", "other_site", "none"),
          }),
          { minLength: 1, maxLength: 4 },
        ),
        async (holds) => {
          seed += 1;
          const w = await world(seed);
          const defs: Record<Pick, string | null> = {
            site: await w.def(w.manager, "QA hold", SITE_1),
            org: await w.def(w.manager, "Shutdown", null),
            other_site: await w.def(w.managerB, "Tank", SITE_2),
            none: null,
          };
          const id = await w.workOrder();
          expect((await w.change(w.technician, id, "in_progress")).accepted).toBe(true);
          const want: Array<{ reason: string; def: string | null }> = [];
          for (const h of holds) {
            const def = defs[h.pick];
            const res = await w.change(w.technician, id, "on_hold", {
              reason: h.reason,
              reasonDefId: def,
              clearReasonDef: true,
            });
            const own = h.reason === "other" && def !== null;
            // the oracle: only another site's def with other is refused; the work order stays held
            // or not as it was, and nothing is written for a refused push
            const refused = own && h.pick === "other_site";
            expect(res.accepted, `${h.reason} ${h.pick}`).toBe(!refused);
            if (!refused) want.push({ reason: h.reason, def: own ? def : null });
            const resume = await w.change(w.technician, id, "in_progress", {
              clearReasonDef: true,
            });
            if (!refused) expect(resume.accepted).toBe(true);
            else expect(w.statusOf(id)).toBe("in_progress");
          }
          const rows = w
            .transitions(id)
            .filter((t) => t.to_status === "on_hold")
            .sort((a, b) => Number(a.at) - Number(b.at));
          // each accepted hold is in the history with its reason and its own def, none else
          expect(rows.map((r) => ({ reason: r.reason, def: r.reason_def_id ?? null }))).toEqual(
            want,
          );
          // and the work order itself has forgotten it
          expect(
            w.stand.authority.store.get("work_order", id)?.fields.hold_reason_def_id ?? null,
          ).toBe(null);
        },
      ),
      { numRuns: 20 },
    );
  }, 120_000);
});

// ----- Needs attention -----------------------------------------------------------------------

describe("Needs attention's retry of a refused hold (contracts §112.2)", () => {
  const stamp = (n: number) => `${String(n).padStart(15, "0")}-0000-x`;
  const op = (entity: string, kind: Op["kind"], payload: Record<string, unknown>): Op =>
    ({
      op_id: `O-${entity}-${JSON.stringify(payload).length}`,
      node_id: "N1",
      actor_id: "A1",
      entity,
      entity_id: entity === "work_order" ? "WO1" : "T1",
      kind,
      payload,
      hlc: stamp(1),
    }) as unknown as Op;
  const before = {
    cls: "editable",
    entity: "work_order",
    entity_id: "WO1",
    fields: { status: "in_progress" },
    _clocks: {},
  } as unknown as EntityState;
  const refusedRow = (extra: Record<string, unknown>) =>
    op("wo_status_transition", "append", {
      work_order_id: "WO1",
      from_status: "in_progress",
      to_status: "on_hold",
      reason: "other",
      ...extra,
    });
  const retry = (retried: Record<string, unknown>, row: Op) =>
    transitionAttentionPairing.retryPayload?.(row, op("work_order", "update", retried), before) ??
    null;

  it("keeps the own reason of the retried change, else the refused row's", () => {
    expect(
      retry({ status: "on_hold", hold_reason: "other", hold_reason_def_id: "D2" }, refusedRow({})),
    ).toEqual({
      work_order_id: "WO1",
      from_status: "in_progress",
      to_status: "on_hold",
      reason: "other",
      reason_def_id: "D2",
    });
    expect(
      retry({ status: "on_hold", hold_reason: "other" }, refusedRow({ reason_def_id: "D1" }))
        ?.reason_def_id,
    ).toBe("D1");
  });

  it("drops it when the form changed the reason to a built-in one, and writes none for a built-in hold", () => {
    const fixed = retry(
      { status: "on_hold", hold_reason: "waiting_parts" },
      refusedRow({ reason_def_id: "D1" }),
    );
    expect(fixed).toEqual({
      work_order_id: "WO1",
      from_status: "in_progress",
      to_status: "on_hold",
      reason: "waiting_parts",
    });
    expect("reason_def_id" in (fixed ?? {})).toBe(false);
    // not a hold at all: no key even when the refused row had one
    const start = retry(
      { status: "in_progress" },
      op("wo_status_transition", "append", {
        work_order_id: "WO1",
        from_status: "open",
        to_status: "in_progress",
        reason: null,
      }),
    );
    expect(start).toBeNull();
  });
});
