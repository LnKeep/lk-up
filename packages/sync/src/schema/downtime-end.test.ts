// Contracts §173 through the authority: an operator ends any stop of their site, whoever recorded it
// (a technician, `/report` with no reporter, a LineKeeper On device), and changes nothing else on it;
// another site's stop, the reason, the start, the machine, the mark and a delete stay refused. Two
// people who end one stop offline are both accepted and `ended_at` is per-field last-writer-wins by the
// ops' stamps, whichever arrives first.

import { DOWNTIME_SOURCE_REFUSED } from "@lkup/schema";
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
  const technician = await mk("technician", "technician", [SITE_1], 10);
  const operator = await mk("operator", "operator", [SITE_1], 20);
  const operator2 = await mk("operator2", "operator", [SITE_1], 30);
  const viewer = await mk("viewer", "viewer", [SITE_1], 40);
  const tick = (ms = 1000) => stand.clock.advance(ms);
  const { system } = stand;
  const asset = system.newId();
  const assetElsewhere = system.newId();
  tick();
  await pushAccepted(stand.authority, system, [
    await system.op("asset", asset, "create", { site_id: SITE_1, name: "Press" }),
    await system.op("asset", assetElsewhere, "create", { site_id: SITE_2, name: "Saw" }),
  ]);
  const push = async (node: TestNode, ops: Op[]) => {
    tick();
    const res = await stand.authority.push(ops, { node_id: node.node_id });
    return {
      accepted: res.accepted.length === ops.length,
      reason: res.rejected[0]?.reason ?? null,
    };
  };
  /** A stop made by `node` (the system node for a device's or a report's, `extra` names the rest). */
  const stop = async (node: TestNode, extra: Record<string, unknown> = {}, site = SITE_1) => {
    const id = node.newId();
    tick();
    const res = await push(node, [
      await node.op("downtime_event", id, "create", {
        site_id: site,
        asset_id: site === SITE_1 ? asset : assetElsewhere,
        started_at: stand.clock.now() - 3_600_000,
        reported_by: node === system ? null : node.actor.actor_id,
        ...extra,
      }),
    ]);
    expect(res.accepted, `the stop was refused: ${res.reason}`).toBe(true);
    return id;
  };
  const update = async (node: TestNode, id: string, patch: Record<string, unknown>) =>
    push(node, [await node.op("downtime_event", id, "update", patch)]);
  const fieldsOf = (id: string) => {
    const state = stand.authority.store.get("downtime_event", id);
    return state?.cls === "editable" ? state.fields : null;
  };
  return {
    stand,
    system,
    technician,
    operator,
    operator2,
    viewer,
    asset,
    stop,
    update,
    push,
    fieldsOf,
    tick,
  };
}

describe("an operator ends any stop of their site through the authority (contracts §173)", () => {
  it("ends a technician's stop, one from /report and one from a device; the mark stays", async () => {
    const w = await world(17301);
    const byTech = await w.stop(w.technician, { reason: "breakdown" });
    const anonymous = await w.stop(w.system);
    const fromDevice = await w.stop(w.system, { source: "device" });
    for (const id of [byTech, anonymous, fromDevice]) {
      const end = w.stand.clock.now();
      expect(await w.update(w.operator, id, { ended_at: end, note: "Belt back on" })).toEqual({
        accepted: true,
        reason: null,
      });
      expect(w.fieldsOf(id)).toMatchObject({ ended_at: end, note: "Belt back on" });
    }
    expect(w.fieldsOf(fromDevice)?.source).toBe("device");
    expect(w.fieldsOf(byTech)?.reported_by).toBe(w.technician.actor.actor_id);
    expect(w.fieldsOf(anonymous)?.reported_by ?? null).toBeNull();
  });

  it("changes nothing else: not the reason, the start, the machine, the request, the mark, another site's stop, a delete", async () => {
    const w = await world(17302);
    const id = await w.stop(w.technician, { reason: "breakdown" });
    const elsewhere = await w.stop(w.system, {}, SITE_2);
    const other = w.system.newId();
    const refused = async (node: TestNode, target: string, patch: Record<string, unknown>) =>
      (await w.update(node, target, patch)).reason;
    expect(await refused(w.operator, id, { reason: "planned" })).toContain(
      "operator may not change reason",
    );
    expect(await refused(w.operator, id, { started_at: w.stand.clock.now() - 1 })).toContain(
      "operator may not change started_at",
    );
    expect(await refused(w.operator, id, { asset_id: other })).toContain(
      "operator may not change asset_id",
    );
    expect(await refused(w.operator, id, { request_id: other })).toContain(
      "operator may not change request_id",
    );
    expect(await refused(w.operator, id, { ended_at: 1, source: "device" })).toBe(
      DOWNTIME_SOURCE_REFUSED,
    );
    expect(await refused(w.operator, elsewhere, { ended_at: w.stand.clock.now() })).toContain(
      "outside the actor's sites",
    );
    w.tick();
    const gone = await w.push(w.operator, [
      await w.operator.op("downtime_event", id, "delete", { deleted_at: w.stand.clock.now() }),
    ]);
    expect(gone.accepted).toBe(false);
    expect(gone.reason).toContain("operator may not delete downtime events");
    expect(w.fieldsOf(id)?.reason).toBe("breakdown");
    expect(w.fieldsOf(id)?.ended_at ?? null).toBeNull();
    expect(w.fieldsOf(id)?.deleted_at ?? null).toBeNull();
    expect(w.fieldsOf(elsewhere)?.ended_at ?? null).toBeNull();
  });

  it("a viewer ends nothing", async () => {
    const w = await world(17303);
    const id = await w.stop(w.technician);
    const res = await w.update(w.viewer, id, { ended_at: w.stand.clock.now() });
    expect(res.accepted).toBe(false);
    expect(res.reason).toContain("viewer");
    expect(w.fieldsOf(id)?.ended_at ?? null).toBeNull();
  });

  it("two people end one stop offline: both are accepted and the later stamp's end is the stop's, in either arrival order", async () => {
    for (const [seed, firstArrival] of [
      [17304, "earlier"],
      [17305, "later"],
    ] as const) {
      const w = await world(seed);
      const id = await w.stop(w.technician);
      // both write while offline: the operator first, the second operator ten seconds after
      w.tick();
      const earlier = await w.operator.op("downtime_event", id, "update", {
        ended_at: w.stand.clock.now(),
      });
      w.tick(10_000);
      const laterEnd = w.stand.clock.now();
      const later = await w.operator2.op("downtime_event", id, "update", { ended_at: laterEnd });
      const order =
        firstArrival === "earlier"
          ? [
              [w.operator, earlier],
              [w.operator2, later],
            ]
          : [
              [w.operator2, later],
              [w.operator, earlier],
            ];
      for (const [node, op] of order as Array<[TestNode, Op]>) {
        expect((await w.push(node, [op])).accepted).toBe(true);
      }
      expect(w.fieldsOf(id)?.ended_at, `arrival ${firstArrival} first`).toBe(laterEnd);
    }
  });
});
