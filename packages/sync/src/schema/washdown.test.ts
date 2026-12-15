// Contracts §171.4: «Washdown done» is a `comment` of kind `washdown` on a machine, through the authority
// as each role signs it, and what an older build does with it. No client validates a pulled payload
// (`validatePayload` is the authority's alone), so a build whose comment kinds are `seen | fixed` applies
// the pulled comment as any comment: the proof below gives such a build a comment policy that would
// refuse the new kind, shows that it does refuse it when asked, and syncs the comment into a real
// client store with that registry — applied, held in the replica, nothing in Needs attention.

import { SCHEMA_VERSION, SYNCED_ENTITIES } from "@lkup/schema";
import { describe, expect, it } from "vitest";
import { ClientNode } from "../client.ts";
import { generateKeyPair } from "../crypto.ts";
import { EntityStore } from "../merge.ts";
import type { Op, Payload } from "../op.ts";
import { type EntityPolicy, PolicyRegistry, type Role } from "../policy.ts";
import { mulberry32 } from "../prng.ts";
import {
  actor,
  createStand,
  createTestNode,
  enrol,
  pushAccepted,
  SITE_1,
  SITE_2,
  syncOnce,
  type TestNode,
} from "../testkit.ts";
import { ulid } from "../ulid.ts";
import { schemaPolicy } from "./registry.ts";

type Who = "admin" | "manager" | "technician" | "operator" | "operator2" | "viewer";
const WHO: readonly Who[] = ["admin", "manager", "technician", "operator", "operator2", "viewer"];
const ROLE_OF: Record<Who, Role> = {
  admin: "admin",
  manager: "manager",
  technician: "technician",
  operator: "operator",
  operator2: "operator",
  viewer: "viewer",
};

async function world(seed: number) {
  const stand = await createStand({ seed, systemWrites: true });
  const nodes = new Map<Who, TestNode>();
  let offset = 10;
  for (const who of WHO) {
    const node = await createTestNode({
      seed: seed + offset,
      actor: actor(`${who}${seed}`, ROLE_OF[who], [SITE_1]),
      clock: stand.clock,
    });
    offset += 10;
    await enrol(stand, node);
    nodes.set(who, node);
  }
  const node = (w: Who): TestNode => nodes.get(w) as TestNode;
  const system = async (
    entity: string,
    id: string,
    kind: "create" | "update" | "delete",
    payload: Payload,
  ) => {
    stand.clock.advance(1000);
    await pushAccepted(stand.authority, stand.system, [
      await stand.system.op(entity, id, kind, payload),
    ]);
  };
  const assetId = stand.system.newId();
  await system("asset", assetId, "create", { site_id: SITE_1, name: "Filler" });
  const otherSiteAsset = stand.system.newId();
  await system("asset", otherSiteAsset, "create", { site_id: SITE_2, name: "Capper" });
  const workOrderId = stand.system.newId();
  await system("work_order", workOrderId, "create", {
    site_id: SITE_1,
    asset_id: assetId,
    title: "Belt",
    type: "corrective",
    priority: "medium",
    assignee_id: node("technician").actor.actor_id,
  });
  const push = async (w: Who, ops: Op[]) => {
    stand.clock.advance(1000);
    const res = await stand.authority.push(ops, { node_id: node(w).node_id });
    return { accepted: res.accepted.length, rejected: res.rejected.map((r) => r.reason) };
  };
  /** The comment the Washdown done tile signs (its `by` and `at` filled like `localWrite` does). */
  const washdown = (w: Who, over: Payload = {}) =>
    node(w).op("comment", node(w).newId(), "append", {
      entity: "asset",
      entity_id: assetId,
      body: "Washdown done",
      kind: "washdown",
      by_name: `Name of ${w}`,
      ...over,
    });
  const pulled = async (w: Who) =>
    (await stand.authority.pull(0, { node_id: node(w).node_id })).ops;
  return { stand, node, system, push, washdown, pulled, assetId, otherSiteAsset, workOrderId };
}

describe("Washdown done through the authority (contracts §171.4)", () => {
  it("an operator, a technician, a manager and an admin append their own; every role of the site reads it", async () => {
    const w = await world(17301);
    for (const who of ["operator", "technician", "manager", "admin"] as const) {
      const res = await w.push(who, [await w.washdown(who)]);
      expect(res, who).toEqual({ accepted: 1, rejected: [] });
    }
    for (const who of WHO) {
      const seen = (await w.pulled(who)).filter(
        (op) => op.entity === "comment" && op.payload.kind === "washdown",
      );
      expect(seen, who).toHaveLength(4);
    }
  });

  it("a viewer is refused, and so is a washdown as someone else", async () => {
    const w = await world(17302);
    const viewer = await w.push("viewer", [await w.washdown("viewer")]);
    expect(viewer.accepted).toBe(0);
    expect(viewer.rejected[0]).toMatch(/viewer may not append comment/);
    const operator = w.node("operator");
    const asColleague = await operator.rawOp("comment", operator.newId(), "append", {
      entity: "asset",
      entity_id: w.assetId,
      body: "Washdown done",
      kind: "washdown",
      by: w.node("operator2").actor.actor_id,
      at: w.stand.clock.now(),
      retracts: null,
    });
    const res = await w.push("operator", [asColleague]);
    expect(res.accepted).toBe(0);
    expect(res.rejected).toHaveLength(1);
  });

  it("never on a work order, a request or another site's machine", async () => {
    const w = await world(17303);
    const onWo = await w.push("technician", [
      await w.washdown("technician", { entity: "work_order", entity_id: w.workOrderId }),
    ]);
    expect(onWo.accepted).toBe(0);
    expect(onWo.rejected[0]).toMatch(/washdown sits only on a machine/);
    const elsewhere = await w.push("operator", [
      await w.washdown("operator", { entity_id: w.otherSiteAsset }),
    ]);
    expect(elsewhere.accepted).toBe(0);
  });

  it("a washdown on a machine is retracted by its writer, not by a colleague operator", async () => {
    const w = await world(17304);
    const first = await w.washdown("operator");
    expect((await w.push("operator", [first])).accepted).toBe(1);
    const retract = async (who: Who) =>
      w.node(who).op("comment", w.node(who).newId(), "retract", {
        entity: "asset",
        entity_id: w.assetId,
        body: "Washdown done",
        kind: "washdown",
        retracts: first.entity_id,
      });
    expect((await w.push("operator2", [await retract("operator2")])).accepted).toBe(0);
    expect((await w.push("operator", [await retract("operator")])).accepted).toBe(1);
  });
});

// ----- an older build -----

const OLD_KINDS = ["seen", "fixed"];

/**
 * The registry of a build before §171: every synced entity, with the comment policy validating the kinds
 * of that day (`seen | fixed | none`). Only the authority ever runs `validatePayload`.
 */
function olderRegistry(): PolicyRegistry {
  const policies: EntityPolicy[] = SYNCED_ENTITIES.map((entity) => {
    const policy = schemaPolicy(entity);
    if (entity !== "comment") return policy;
    return {
      ...policy,
      validatePayload: (op: Op) => {
        const kind = op.payload.kind;
        return kind == null || OLD_KINDS.includes(String(kind))
          ? null
          : `kind: ${String(kind)} is not one of ${OLD_KINDS.join(", ")}`;
      },
    };
  });
  return new PolicyRegistry(policies, SCHEMA_VERSION);
}

describe("an older build applies a washdown comment as any comment (contracts §171, Old clients)", () => {
  it("its own comment policy would refuse the kind — and the store applies the pulled op all the same", async () => {
    const w = await world(17401);
    expect((await w.push("operator", [await w.washdown("operator")])).accepted).toBe(1);
    const op = (await w.pulled("operator2")).find(
      (o) => o.entity === "comment" && o.payload.kind === "washdown",
    ) as Op;
    expect(op).toBeDefined();
    const old = olderRegistry();
    // the registry is genuinely older: asked, it refuses the new kind …
    expect(old.require("comment").validatePayload?.(op)).toMatch(/not one of seen, fixed/);
    // … and the current build's own check accepts it
    expect(schemaPolicy("comment").validatePayload?.(op)).toBeNull();
    // … yet applying a pulled op never asks
    const store = new EntityStore(old);
    expect(store.apply(op)).toEqual({ applied: true });
    expect(store.get("comment", op.entity_id)?.fields).toMatchObject({
      kind: "washdown",
      body: "Washdown done",
      entity: "asset",
      entity_id: w.assetId,
    });
  });

  it("a client store with that registry syncs it: the comment is in its replica and Needs attention is empty", async () => {
    const w = await world(17402);
    const rng = mulberry32(17403);
    const operator = actor("older-operator", "operator", [SITE_1]);
    const client = new ClientNode({
      node_id: ulid(w.stand.clock.now(), rng.next),
      keys: await generateKeyPair(),
      policies: olderRegistry(),
      clock: w.stand.clock,
      random: rng.next,
    });
    const person = {
      ...(await createTestNode({ seed: 17404, actor: operator, clock: w.stand.clock })),
      node_id: client.node_id,
      keys: client.keys,
    };
    await enrol(w.stand, person);
    client.signIn(operator.actor_id);
    await syncOnce(client, w.stand.authority);
    expect(client.get("asset", w.assetId)).toBeDefined();

    const op = await w.washdown("technician");
    expect((await w.push("technician", [op])).accepted).toBe(1);
    const before = client.cursor;
    const outcome = await syncOnce(client, w.stand.authority);
    expect(
      outcome.pull?.ops.some((o) => o.entity === "comment" && o.entity_id === op.entity_id),
    ).toBe(true);
    expect(client.cursor).toBeGreaterThan(before);
    const held = client.get("comment", op.entity_id);
    expect(held?.fields).toMatchObject({ kind: "washdown", body: "Washdown done" });
    expect(client.needsAttention).toEqual([]);
  });
});
