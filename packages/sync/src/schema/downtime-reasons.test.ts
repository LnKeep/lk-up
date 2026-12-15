// Contracts §86 through the authority: the downtime reasons' `downtime_reason_label_taken`,
// `downtime_reason_def_needs_other` and `downtime_reason_out_of_scope`, the matrix's refusal of a
// technician's def, an operator's stop with a def of the site, the shared reader
// (`downtimeReasonDefOf`), and a property: random stops (reason, def scope, the stop's site, create
// or a later update) are accepted iff the oracle says so.

import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { Op } from "../op.ts";
import type { Role } from "../policy.ts";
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
import { downtimeReasonDefOf } from "./downtime-reasons.ts";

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
  const technician = await mk("tech", "technician", [SITE_1, SITE_2], 20);
  const managerB = await mk("managerB", "manager", [SITE_2], 30);
  const operator = await mk("operator", "operator", [SITE_1], 40);
  const tick = () => stand.clock.advance(1000);
  const push = async (node: TestNode, ops: Op[]) => {
    tick();
    const res = await stand.authority.push(ops, { node_id: node.node_id });
    return {
      accepted: res.accepted.length === ops.length,
      reason: res.rejected[0]?.reason ?? null,
    };
  };
  const asset = async (site: string) => {
    const id = stand.system.newId();
    tick();
    await pushAccepted(stand.authority, stand.system, [
      await stand.system.op("asset", id, "create", {
        site_id: site,
        name: `Press ${id.slice(-4)}`,
      }),
    ]);
    return id;
  };
  const def = async (node: TestNode, label: string, site_id: string | null, planned = false) => {
    const id = node.newId();
    return {
      id,
      ...(await push(node, [
        await node.op("downtime_reason_def", id, "create", { label, site_id, planned }),
      ])),
    };
  };
  const assets = { [SITE_1]: await asset(SITE_1), [SITE_2]: await asset(SITE_2) };
  /** A stop of `site` from `node` (as themselves), with `extra`. */
  const stop = async (node: TestNode, site: string, extra: Record<string, unknown>) => {
    const id = node.newId();
    return {
      id,
      ...(await push(node, [
        await node.op("downtime_event", id, "create", {
          site_id: site,
          asset_id: assets[site],
          started_at: stand.clock.now(),
          reported_by: node.actor.actor_id,
          ...extra,
        }),
      ])),
    };
  };
  const update = async (node: TestNode, id: string, patch: Record<string, unknown>) =>
    push(node, [await node.op("downtime_event", id, "update", patch)]);
  const lookup = (e: string, id: string) => stand.authority.store.get(e, id);
  return { stand, manager, managerB, technician, operator, push, def, stop, update, lookup };
}

describe("configurable downtime reasons through the authority (contracts §86.1)", () => {
  it("a label is unique per scope in any case; a delete frees it; a technician writes none", async () => {
    const w = await world(8610);
    const mould = await w.def(w.manager, "Mould change", SITE_1, true);
    expect(mould.accepted).toBe(true);
    expect((await w.def(w.manager, " mould CHANGE ", SITE_1)).reason).toBe(
      "downtime_reason_label_taken",
    );
    expect((await w.def(w.managerB, "Mould change", SITE_2)).accepted).toBe(true);
    expect((await w.def(w.manager, "Mould change", null)).accepted).toBe(true);
    expect((await w.def(w.manager, "MOULD change", null)).reason).toBe(
      "downtime_reason_label_taken",
    );
    // a rename into a taken label is refused too
    const qa = await w.def(w.manager, "Waiting for QA", SITE_1);
    expect(
      (
        await w.push(w.manager, [
          await w.manager.op("downtime_reason_def", qa.id, "update", { label: "mould change" }),
        ])
      ).reason,
    ).toBe("downtime_reason_label_taken");
    expect(
      (
        await w.push(w.manager, [
          await w.manager.op("downtime_reason_def", mould.id, "delete", {
            deleted_at: w.stand.clock.now(),
          }),
        ])
      ).accepted,
    ).toBe(true);
    expect((await w.def(w.manager, "Mould change", SITE_1)).accepted).toBe(true);
    expect((await w.def(w.technician, "Mine", SITE_1)).reason).toBe(
      "technician may not create downtime reasons",
    );
    expect((await w.def(w.operator, "Mine", SITE_1)).reason).toBe(
      "operator may not create downtime reasons",
    );
  });

  it("a stop names a def only with other, of its site or org-wide; an operator records one", async () => {
    const w = await world(8611);
    const mine = (await w.def(w.manager, "Mould change", SITE_1, true)).id;
    const org = (await w.def(w.manager, "Waiting for QA", null)).id;
    const theirs = (await w.def(w.managerB, "Tank cleaning", SITE_2)).id;

    expect(
      (await w.stop(w.technician, SITE_1, { reason: "planned", reason_def_id: mine })).reason,
    ).toBe("downtime_reason_def_needs_other");
    // a stop without a reason reads as unspecified (`downtimeReasonOf`, contracts §144): not `other`
    expect((await w.stop(w.technician, SITE_1, { reason_def_id: mine })).reason).toBe(
      "downtime_reason_def_needs_other",
    );
    expect(
      (await w.stop(w.technician, SITE_1, { reason: "other", reason_def_id: theirs })).reason,
    ).toBe("downtime_reason_out_of_scope");
    expect(
      (await w.stop(w.technician, SITE_2, { reason: "other", reason_def_id: theirs })).accepted,
    ).toBe(true);
    const byOperator = await w.stop(w.operator, SITE_1, { reason: "other", reason_def_id: mine });
    expect(byOperator.accepted).toBe(true);
    const fields = w.lookup("downtime_event", byOperator.id)?.fields ?? {};
    expect(downtimeReasonDefOf(w.lookup, fields)).toEqual({
      id: mine,
      label: "Mould change",
      planned: true,
      deleted: false,
    });
    // the operator may not change it afterwards (the matrix), a technician may
    expect((await w.update(w.operator, byOperator.id, { reason_def_id: org })).reason).toBe(
      "operator may not change reason_def_id on downtime",
    );
    expect((await w.update(w.technician, byOperator.id, { reason_def_id: org })).accepted).toBe(
      true,
    );
    // a def with another reason is refused; leaving `other` with null passes
    expect(
      (await w.update(w.technician, byOperator.id, { reason: "breakdown", reason_def_id: org }))
        .reason,
    ).toBe("downtime_reason_def_needs_other");
    expect(
      (await w.update(w.technician, byOperator.id, { reason: "breakdown", reason_def_id: null }))
        .accepted,
    ).toBe(true);
    expect(w.lookup("downtime_event", byOperator.id)?.fields.reason_def_id).toBeNull();
    // the reader: only with `other`
    expect(downtimeReasonDefOf(w.lookup, { reason: "breakdown", reason_def_id: mine })).toBeNull();
    expect(downtimeReasonDefOf(w.lookup, { reason: "other", reason_def_id: null })).toBeNull();
  });

  it("an old phone changing the reason alone is not judged; a def deleted meanwhile is accepted", async () => {
    const w = await world(8612);
    const mine = (await w.def(w.manager, "Mould change", SITE_1, true)).id;
    const s = await w.stop(w.technician, SITE_1, { reason: "other", reason_def_id: mine });
    expect(s.accepted).toBe(true);
    expect((await w.update(w.technician, s.id, { reason: "changeover" })).accepted).toBe(true);
    // the screens show the def only with `other`
    expect(
      downtimeReasonDefOf(w.lookup, w.lookup("downtime_event", s.id)?.fields ?? {}),
    ).toBeNull();
    expect(
      (
        await w.push(w.manager, [
          await w.manager.op("downtime_reason_def", mine, "delete", {
            deleted_at: w.stand.clock.now(),
          }),
        ])
      ).accepted,
    ).toBe(true);
    const late = await w.stop(w.technician, SITE_1, { reason: "other", reason_def_id: mine });
    expect(late.reason).toBeNull();
    expect(
      downtimeReasonDefOf(w.lookup, w.lookup("downtime_event", late.id)?.fields ?? {})?.deleted,
    ).toBe(true);
  });

  it("property: a stop with a def is accepted iff the reason is other and the def is of its site or org-wide", async () => {
    const w = await world(8613);
    const defs = {
      site1: (await w.def(w.manager, "Mould change", SITE_1, true)).id,
      site2: (await w.def(w.managerB, "Tank cleaning", SITE_2)).id,
      org: (await w.def(w.manager, "Waiting for QA", null)).id,
    } as const;
    const defSite = { site1: SITE_1, site2: SITE_2, org: null } as const;
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom(SITE_1, SITE_2),
        fc.option(
          fc.constantFrom(
            "breakdown",
            "planned",
            "changeover",
            "no_operator",
            "no_material",
            "other",
          ),
          { nil: undefined },
        ),
        fc.constantFrom<keyof typeof defs>("site1", "site2", "org"),
        fc.boolean(),
        async (site, reason, which, later) => {
          const withReason = reason === undefined ? {} : { reason };
          const scope = defSite[which];
          const expected = reason === "other" && (scope === null || scope === site);
          let accepted: boolean;
          if (later) {
            const s = await w.stop(w.technician, site, {});
            expect(s.accepted).toBe(true);
            accepted = (
              await w.update(w.technician, s.id, { ...withReason, reason_def_id: defs[which] })
            ).accepted;
          } else {
            accepted = (
              await w.stop(w.technician, site, { ...withReason, reason_def_id: defs[which] })
            ).accepted;
          }
          return accepted === expected;
        },
      ),
      { numRuns: 60 },
    );
  });
});
