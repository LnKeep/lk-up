// Contractor people and the confined actor through the authority (contracts §99.2, §99.3):
// `contractor_site_mismatch` (a contractor names a live site, staff none), `contractor_kind_fixed`
// (neither field changes after the create), `contractor_no_membership` (no membership names a
// contractor, the instance's neither); a node never writes a contractor (the matrix). A signer-like
// node with a `nodeActor` hook acts for a contractor confined to one work order: its status, an
// answer, a comment and a photo pass, another work order or another entity is refused, and once
// the hook says the link is gone every op is refused. A model-based property (fast-check) over
// random creates, kind changes and memberships by the instance.

import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { ActorCtx } from "../policy.ts";
import {
  actor,
  createStand,
  createTestNode,
  createWo,
  enrol,
  SITE_1,
  SITE_2,
  type Stand,
  type TestNode,
} from "../testkit.ts";
import { woStatusWrites } from "./auto-start.ts";
import {
  CONTRACTOR_KIND_FIXED,
  CONTRACTOR_NO_MEMBERSHIP,
  CONTRACTOR_SITE_MISMATCH,
} from "./contractors.ts";

async function push(stand: Stand, node: TestNode, op: Awaited<ReturnType<TestNode["op"]>>) {
  stand.clock.advance(1000);
  const res = await stand.authority.push([op], { node_id: node.node_id });
  return { accepted: res.accepted.length === 1, reason: res.rejected[0]?.reason ?? null };
}

async function contractor(stand: Stand, site: string | null, kind: string | null = "contractor") {
  const id = stand.system.newId();
  const payload: Record<string, unknown> = { name: "Acme Electric" };
  if (kind !== null) payload.kind = kind;
  if (site !== null) payload.contractor_site_id = site;
  return {
    id,
    ...(await push(stand, stand.system, await stand.system.op("person", id, "create", payload))),
  };
}

describe("contractor people (contracts §99.2)", () => {
  it("the instance makes one on a live site; a staff person names no site; neither field changes", async () => {
    const stand = await createStand({ seed: 9901, systemWrites: true });
    const made = await contractor(stand, SITE_1);
    expect(made.accepted).toBe(true);
    expect((await contractor(stand, null)).reason).toBe(CONTRACTOR_SITE_MISMATCH);
    expect((await contractor(stand, stand.system.newId())).reason).toBe(
      "fk_missing: contractor_site_id",
    );
    expect((await contractor(stand, SITE_1, null)).reason).toBe(CONTRACTOR_SITE_MISMATCH);
    const { system } = stand;
    const upd = (payload: Record<string, unknown>) =>
      system.op("person", made.id, "update", payload).then((op) => push(stand, system, op));
    expect((await upd({ contractor_site_id: SITE_2 })).reason).toBe(CONTRACTOR_KIND_FIXED);
    expect((await upd({ kind: null })).reason).toBe(CONTRACTOR_KIND_FIXED);
    // the same values again pass (a resend), and the name may change
    expect((await upd({ kind: "contractor", name: "Acme Electric Co" })).accepted).toBe(true);
    // a deleted site cannot take a new contractor (the FK invariant speaks first)
    const gone = await system.op("site", SITE_2, "delete", {});
    expect((await push(stand, system, gone)).accepted).toBe(true);
    expect((await contractor(stand, SITE_2)).reason).toBe("parent_deleted: site");
  });

  it("no membership names a contractor — the instance's neither", async () => {
    const stand = await createStand({ seed: 9902, systemWrites: true });
    const made = await contractor(stand, SITE_1);
    const m = await stand.system.op("membership", stand.system.newId(), "create", {
      person_id: made.id,
      site_id: SITE_1,
      role: "operator",
    });
    expect((await push(stand, stand.system, m)).reason).toBe(CONTRACTOR_NO_MEMBERSHIP);
  });

  it("an admin's node writes no contractor and names no contractor field", async () => {
    const stand = await createStand({ seed: 9903, systemWrites: true });
    const admin = await createTestNode({
      seed: 9913,
      actor: actor("contractor-admin", "admin", [SITE_1, SITE_2]),
      clock: stand.clock,
    });
    await enrol(stand, admin);
    const made = await contractor(stand, SITE_1);
    const byAdmin = async (
      id: string,
      kind: "create" | "update",
      payload: Record<string, unknown>,
    ) => push(stand, admin, await admin.op("person", id, kind, payload));
    const refused = "contractors are written by the server only";
    expect(
      (
        await byAdmin(admin.newId(), "create", {
          name: "X",
          kind: "contractor",
          contractor_site_id: SITE_1,
        })
      ).reason,
    ).toBe(refused);
    expect((await byAdmin(made.id, "update", { name: "Renamed" })).reason).toBe(refused);
    expect((await byAdmin(admin.actor.actor_id, "update", { kind: null })).reason).toBe(refused);
    expect((await byAdmin(admin.newId(), "create", { name: "Staff" })).accepted).toBe(true);
  });

  it("model: every instance op is accepted exactly when the model says so", async () => {
    type Step =
      | { t: "person"; contractor: boolean; site: "live" | "none" | "deleted" }
      | { t: "kind"; target: number; to: "contractor" | null | "site2" }
      | { t: "member"; target: number };
    const arbStep: fc.Arbitrary<Step> = fc.oneof(
      fc.record({
        t: fc.constant("person" as const),
        contractor: fc.boolean(),
        site: fc.constantFrom("live" as const, "none" as const, "deleted" as const),
      }),
      fc.record({
        t: fc.constant("kind" as const),
        target: fc.nat(5),
        to: fc.constantFrom("contractor" as const, null, "site2" as const),
      }),
      fc.record({ t: fc.constant("member" as const), target: fc.nat(5) }),
    );
    await fc.assert(
      fc.asyncProperty(fc.array(arbStep, { maxLength: 12 }), fc.nat(1000), async (steps, seed) => {
        const stand = await createStand({ seed: 9950 + seed, systemWrites: true });
        const { system } = stand;
        // SITE_2 is deleted up front: "deleted" names it, "live" names SITE_1.
        await push(stand, system, await system.op("site", SITE_2, "delete", {}));
        const people: Array<{ id: string; kind: string | null; site: string | null }> = [];
        for (const step of steps) {
          if (step.t === "person") {
            const id = system.newId();
            const site = step.site === "live" ? SITE_1 : step.site === "deleted" ? SITE_2 : null;
            const payload: Record<string, unknown> = { name: "P" };
            if (step.contractor) payload.kind = "contractor";
            if (site) payload.contractor_site_id = site;
            const r = await push(stand, system, await system.op("person", id, "create", payload));
            const expected = step.contractor ? site === SITE_1 : site === null;
            if (r.accepted !== expected) return false;
            if (r.accepted) people.push({ id, kind: step.contractor ? "contractor" : null, site });
          } else if (step.t === "kind") {
            const p = people[step.target % Math.max(1, people.length)];
            if (!p) continue;
            const patch: Record<string, unknown> =
              step.to === "site2" ? { contractor_site_id: SITE_2 } : { kind: step.to };
            const r = await push(stand, system, await system.op("person", p.id, "update", patch));
            const same =
              step.to === "site2" ? p.site === SITE_2 : (p.kind ?? null) === (step.to ?? null);
            if (r.accepted !== same) return false;
          } else {
            const p = people[step.target % Math.max(1, people.length)];
            if (!p) continue;
            const op = await system.op("membership", system.newId(), "create", {
              person_id: p.id,
              site_id: SITE_1,
              role: "technician",
            });
            const r = await push(stand, system, op);
            // A person may hold one membership per site: a second one is the unique index's.
            if (p.kind === "contractor" && r.reason !== CONTRACTOR_NO_MEMBERSHIP) return false;
            if (p.kind !== "contractor" && r.reason === CONTRACTOR_NO_MEMBERSHIP) return false;
          }
        }
        return true;
      }),
      { numRuns: 40 },
    );
  });
});

describe("the confined actor through the nodeActor hook (contracts §99.3)", () => {
  it("a signer acts for a contractor on its work order only, and not at all once the link is gone", async () => {
    const live = new Map<string, ActorCtx>();
    let signerId = "";
    const stand = await createStand({
      seed: 9904,
      systemWrites: true,
      hooks: {
        nodeActor: (node, actorId) => {
          if (node.node_id !== signerId) return undefined;
          return live.get(actorId) ?? "contractor_link_inactive";
        },
      },
    });
    const tech = await createTestNode({
      seed: 9914,
      actor: actor("contractor-tech", "technician", [SITE_1, SITE_2]),
      clock: stand.clock,
    });
    await enrol(stand, tech);
    const mine = await createWo(stand, tech);
    const other = await createWo(stand, tech);
    const made = await contractor(stand, SITE_1);
    const confined: ActorCtx = {
      actor_id: made.id,
      role: "operator",
      site_ids: [SITE_1],
      site_roles: { [SITE_1]: "operator" },
      confined_to: mine.id,
    };
    // The signer: registered for nobody (its own id), signs as the contractor.
    const signer = await createTestNode({ seed: 9924, actor: confined, clock: stand.clock });
    signerId = signer.node_id;
    await stand.authority.registerNode({
      node_id: signer.node_id,
      actor_id: signer.node_id,
      public_key: signer.keys.publicKeyB64,
      revoked: false,
    });
    live.set(made.id, confined);

    const start = woStatusWrites({
      workOrderId: mine.id,
      from: "open",
      to: "in_progress",
      personId: made.id,
      now: stand.clock.now(),
    });
    for (const w of start) {
      const op = await signer.op(w.entity, w.entity_id ?? signer.newId(), w.kind, w.payload);
      expect((await push(stand, signer, op)).accepted, w.entity).toBe(true);
    }
    const comment = (wo: string) =>
      signer.op("comment", signer.newId(), "append", {
        entity: "work_order",
        entity_id: wo,
        body: "On site",
      });
    expect((await push(stand, signer, await comment(mine.id))).accepted).toBe(true);
    expect((await push(stand, signer, await comment(other.id))).reason).toBe(
      "a contractor link writes only its own work order",
    );
    const reassign = await signer.op("work_order", mine.id, "update", { assignee_id: null });
    expect((await push(stand, signer, reassign)).reason).toBe(
      "operator may not change assignee_id on a work order",
    );
    const asset = await signer.op("asset", signer.newId(), "create", {
      site_id: SITE_1,
      name: "Press",
    });
    expect((await push(stand, signer, asset)).reason).toBe(
      "a contractor link may not create asset",
    );
    // the link is gone: everything is refused, its own work order too
    live.delete(made.id);
    expect((await push(stand, signer, await comment(mine.id))).reason).toBe(
      "contractor_link_inactive",
    );
    // and the signer never acts for the system or anyone without a link
    const asSystem = await createTestNode({
      seed: 9934,
      actor: { ...confined, actor_id: stand.system.actor.actor_id },
      clock: stand.clock,
    });
    const forged = await asSystem.rawOp("comment", signer.newId(), "append", {
      entity: "work_order",
      entity_id: mine.id,
      body: "x",
      by: stand.system.actor.actor_id,
      at: stand.clock.now(),
    });
    const res = await stand.authority.push([forged], { node_id: signer.node_id });
    // signed with another key under the signer's node id: not even authentic
    expect(res.accepted).toEqual([]);
  });
});
