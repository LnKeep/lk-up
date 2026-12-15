// A person without a site through the authority and a client (contracts §127.1–§127.3): the matrix
// gives them their own person row and nothing else, so at the next pull they are told to forget
// every record they held but that row (S1); a membership given back resends everything readable
// again and an op refused meanwhile is accepted when retried (S2); over random membership creates
// and deletes of two people, every replica equals what `visibleKeys` says for its actor after each
// pull, and a no-site actor's is at most its person row (S3); the client applies forgets in one
// sweep, with the answers of the nested loop it replaces (S4); and the registry keeps an ex-member,
// also when it has no previous actor, a fresh authority after a start or a restore (S5).

import { ROLES, type Role } from "@lkup/schema";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { EntityRef, HeldOp, PullResult } from "../authority.ts";
import { ClientNode } from "../client.ts";
import type { AcceptedOp } from "../op.ts";
import { mulberry32 } from "../prng.ts";
import { entityKey } from "../state.ts";
import {
  actor,
  createClient,
  createStand,
  createTestNode,
  createWo,
  enrol,
  pushAccepted,
  restoreStand,
  SITE_1,
  SITE_2,
  type Stand,
  syncOnce,
  type TestNode,
} from "../testkit.ts";
import { ulid } from "../ulid.ts";
import { exMemberActor, membershipActorHook } from "./actors.ts";
import { schemaRegistry } from "./index.ts";

interface World {
  stand: Stand;
  admin: TestNode;
}

async function world(seed: number): Promise<World> {
  const stand = await createStand({ seed, systemWrites: true });
  const admin = await createTestNode({
    seed: seed + 10,
    actor: actor(`nsadmin${seed}`, "admin", [SITE_1, SITE_2]),
    clock: stand.clock,
  });
  await enrol(stand, admin);
  return { stand, admin };
}

/** The keys of every record a client holds. */
const heldKeys = (client: ClientNode): Set<string> =>
  new Set(client.replica.states().map((s) => entityKey(s.entity, s.entity_id)));

/** The live membership ids of a person. */
function liveMemberships(stand: Stand, personId: string): string[] {
  return [...stand.authority.store.scan("membership")]
    .filter((m) => m.cls === "editable" && m.fields.person_id === personId && !m.fields.deleted_at)
    .map((m) => m.entity_id);
}

async function push(w: World, node: TestNode, ...ops: Awaited<ReturnType<TestNode["op"]>>[]) {
  w.stand.clock.advance(1000);
  return w.stand.authority.push(ops, { node_id: node.node_id });
}

/** Site rows, org-wide rows and a notification for the technician, written by the instance. */
async function seedPlant(w: World, technicianId: string): Promise<string> {
  const { system } = w.stand;
  const wo = await createWo(w.stand, system, { title: "pump" });
  await pushAccepted(w.stand.authority, system, [
    await system.op("asset", system.newId(), "create", { name: "press", site_id: SITE_1 }),
    await system.op("category", system.newId(), "create", {
      name: "Mechanical",
      applies_to: "work_order",
    }),
    await system.op("procedure", system.newId(), "create", {
      site_id: null,
      title: "Lock out",
      checklist: { version: 1, items: [{ id: "g", label: "Guard intact?", kind: "pass_fail" }] },
    }),
    await system.op("notification", system.newId(), "create", {
      person_id: technicianId,
      kind: "wo_assigned",
      entity: "work_order",
      entity_id: wo.id,
      params: { number: "WO-1", title: "pump" },
    }),
  ]);
  w.stand.clock.advance(1000);
  return wo.id;
}

describe("S1: the last membership goes — the next pull forgets everything but the person row", () => {
  it("a technician syncs the plant, the admin deletes their only membership: forget = every key of the previous cursor but person/<id>", async () => {
    const w = await world(11);
    const techActor = actor("nstech", "technician", [SITE_1]);
    const tech = await createClient(w.stand, { seed: 12, actor: techActor });
    const woId = await seedPlant(w, techActor.actor_id);

    await syncOnce(tech, w.stand.authority);
    const before = heldKeys(tech);
    // the plant, the reference rows, the org-wide procedure and the notification are all there
    expect(before.has(entityKey("work_order", woId))).toBe(true);
    const entities = new Set([...before].map((k) => k.split("/")[0]));
    for (const e of ["site", "category", "procedure", "notification", "asset", "person"]) {
      expect(entities.has(e), e).toBe(true);
    }
    const own = entityKey("person", techActor.actor_id);
    expect(before.has(own)).toBe(true);

    const [membership] = liveMemberships(w.stand, techActor.actor_id);
    expect(liveMemberships(w.stand, techActor.actor_id)).toHaveLength(1);
    const res = await push(
      w,
      w.admin,
      await w.admin.op("membership", membership as string, "delete", {}),
    );
    expect(res.rejected).toEqual([]);
    expect(w.stand.authority.getActor(techActor.actor_id)).toMatchObject({
      role: "technician",
      site_ids: [],
    });

    const out = await syncOnce(tech, w.stand.authority);
    expect(out.pull).toBeDefined();
    const forgotten = new Set(
      (out.pull?.forget ?? []).map((r) => entityKey(r.entity, r.entity_id)),
    );
    const expected = new Set([...before].filter((k) => k !== own));
    expect(forgotten).toEqual(expected);
    expect(out.pull?.forget.length).toBe(expected.size);
    // the replica and the authority's projection are exactly the person row
    expect(heldKeys(tech)).toEqual(new Set([own]));
    const actorNow = w.stand.authority.getActor(techActor.actor_id);
    expect(actorNow).toBeDefined();
    if (!actorNow) return;
    expect(
      w.stand.authority.projectionFor(actorNow).map((s) => entityKey(s.entity, s.entity_id)),
    ).toEqual([own]);
    // and a fresh bootstrap says the same
    const boot = await w.stand.authority.bootstrap({ node_id: tech.node_id });
    expect(boot.states.map((s) => entityKey(s.entity, s.entity_id))).toEqual([own]);
  });
});

describe("S2: a membership given back resends everything readable again", () => {
  it("resend brings every record back; an op refused meanwhile is accepted when retried", async () => {
    const w = await world(21);
    const techActor = actor("nstech2", "technician", [SITE_1]);
    const tech = await createClient(w.stand, { seed: 22, actor: techActor });
    const woId = await seedPlant(w, techActor.actor_id);
    await syncOnce(tech, w.stand.authority);
    const before = heldKeys(tech);

    const [membership] = liveMemberships(w.stand, techActor.actor_id);
    await push(w, w.admin, await w.admin.op("membership", membership as string, "delete", {}));
    await syncOnce(tech, w.stand.authority);
    expect(heldKeys(tech).size).toBe(1);

    // the technician (offline for the admin's work) edits the work order they no longer see; the
    // server refuses it with §118.3's reason and it waits in Needs attention
    const edit = await tech.localWrite({
      entity: "work_order",
      entity_id: woId,
      kind: "update",
      payload: { title: "pump, again" },
    });
    const refused = await syncOnce(tech, w.stand.authority);
    expect(refused.push?.rejected.map((r) => r.op_id)).toEqual([edit.op_id]);
    expect(tech.attention().map((i) => i.op.op_id)).toEqual([edit.op_id]);

    // a membership at the same site again (a new row)
    const res = await push(
      w,
      w.admin,
      await w.admin.op("membership", w.admin.newId(), "create", {
        person_id: techActor.actor_id,
        site_id: SITE_1,
        role: "technician",
      }),
    );
    expect(res.rejected).toEqual([]);
    const back = await syncOnce(tech, w.stand.authority);
    expect(back.pull?.resend.length).toBeGreaterThan(0);
    expect(back.pull?.forget).toEqual([]);
    // everything they held before is back, and the membership they were given
    expect(heldKeys(tech)).toEqual(
      new Set([
        ...before,
        entityKey("membership", liveMemberships(w.stand, techActor.actor_id)[0] as string),
      ]),
    );
    const technicianNow = w.stand.authority.getActor(techActor.actor_id);
    expect(technicianNow).toBeDefined();
    if (technicianNow) {
      expect(heldKeys(tech)).toEqual(
        new Set(
          w.stand.authority
            .projectionFor(technicianNow)
            .map((s) => entityKey(s.entity, s.entity_id)),
        ),
      );
    }

    // retry the refused change from Needs attention: accepted now
    const retried = await tech.retry(edit.op_id, (p) => p);
    const again = await syncOnce(tech, w.stand.authority);
    expect(again.push?.accepted).toEqual([retried.op_id]);
    expect(
      tech.get("work_order", woId)?.cls === "editable" && tech.get("work_order", woId),
    ).toBeTruthy();
    const state = w.stand.authority.store.get("work_order", woId);
    expect(state?.cls === "editable" ? state.fields.title : null).toBe("pump, again");
  });
});

describe("S3: replicas follow the matrix while memberships come and go", () => {
  it("property: after each pull a replica equals visibleKeys of its actor; a no-site actor's is at most its person row", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(
          fc.oneof(
            fc.record({
              kind: fc.constant("toggle" as const),
              who: fc.constantFrom(0, 1),
              site: fc.constantFrom(SITE_1, SITE_2),
              role: fc.constantFrom<Role>("viewer", "operator", "technician", "manager"),
            }),
            fc.record({ kind: fc.constant("sync" as const), who: fc.constantFrom(0, 1) }),
          ),
          { minLength: 4, maxLength: 24 },
        ),
        fc.integer({ min: 1, max: 1_000_000 }),
        async (steps, seed) => {
          const w = await world(seed);
          const actors = [
            actor(`ns3a${seed}`, "technician", [SITE_1]),
            actor(`ns3b${seed}`, "operator", [SITE_2]),
          ];
          const clients = [
            await createClient(w.stand, { seed: seed + 1, actor: actors[0] as never }),
            await createClient(w.stand, { seed: seed + 2, actor: actors[1] as never }),
          ];
          await seedPlant(w, (actors[0] as { actor_id: string }).actor_id);
          for (const c of clients) await syncOnce(c, w.stand.authority);

          const check = (i: number) => {
            const who = actors[i];
            const client = clients[i];
            if (!who || !client) return false;
            const registry = w.stand.authority.getActor(who.actor_id);
            if (!registry) return false;
            const held = heldKeys(client);
            const visible = w.stand.authority.visibleKeys(registry);
            if (held.size !== visible.size || ![...held].every((k) => visible.has(k))) return false;
            if (registry.site_ids.length === 0) {
              return [...held].every((k) => k === entityKey("person", who.actor_id));
            }
            return true;
          };

          for (const step of steps) {
            const who = actors[step.who];
            if (!who) return false;
            if (step.kind === "sync") {
              await syncOnce(clients[step.who] as ClientNode, w.stand.authority);
              if (!check(step.who)) return false;
              continue;
            }
            const live = [...w.stand.authority.store.scan("membership")].find(
              (m) =>
                m.cls === "editable" &&
                m.fields.person_id === who.actor_id &&
                m.fields.site_id === step.site &&
                !m.fields.deleted_at,
            );
            const op = live
              ? await w.admin.op("membership", live.entity_id, "delete", {})
              : await w.admin.op("membership", w.admin.newId(), "create", {
                  person_id: who.actor_id,
                  site_id: step.site,
                  role: step.role,
                });
            const res = await push(w, w.admin, op);
            if (res.rejected.length > 0) return false;
          }
          // a last round for both: everyone converges
          for (const i of [0, 1]) {
            await syncOnce(clients[i] as ClientNode, w.stand.authority);
            if (!check(i)) return false;
          }
          return true;
        },
      ),
      { numRuns: 30 },
    );
  }, 120_000);
});

/** The nested loop `applyPull` replaced (the oracle of S4, spelled out). */
function nestedLoop(held: Map<string, HeldOp>, forget: readonly EntityRef[]): Set<string> {
  const left = new Map(held);
  for (const ref of forget) {
    for (const [id, h] of left) {
      if (h.op.entity === ref.entity && h.op.entity_id === ref.entity_id) left.delete(id);
    }
  }
  return new Set(left.keys());
}

function heldOp(id: string, entity: string, entityId: string): HeldOp {
  return { op: { op_id: id, entity, entity_id: entityId }, receipt: { op_id: id } } as HeldOp;
}

function pullOf(forget: EntityRef[]): PullResult {
  return {
    epoch: "e1",
    epochs: [],
    seq_high: 1,
    base_cursor: 0,
    cursor: 1,
    ops: [],
    receipts: [],
    forget,
    resend: [],
  };
}

describe("S4: the forget sweep of applyPull ≡ the nested loop it replaces", () => {
  const newClient = () =>
    new ClientNode({
      node_id: ulid(1, mulberry32(4).next),
      keys: {} as never,
      policies: schemaRegistry(),
    });

  it("property: random held ops and random forgets leave the same held ops", () => {
    const arbKey = fc.record({
      entity: fc.constantFrom("work_order", "asset", "comment", "person"),
      id: fc.constantFrom("a", "b", "c", "d", "e"),
    });
    fc.assert(
      fc.property(
        fc.array(arbKey, { maxLength: 40 }),
        fc.array(arbKey, { maxLength: 12 }),
        (heldKeysList, forgetKeys) => {
          const client = newClient();
          const held = new Map<string, HeldOp>();
          heldKeysList.forEach((k, i) => {
            held.set(`op${i}`, heldOp(`op${i}`, k.entity, k.id));
          });
          for (const [id, h] of held) client.replicaHeld.set(id, h);
          const forget = forgetKeys.map((k) => ({ entity: k.entity, entity_id: k.id }));
          const expected = nestedLoop(held, forget);
          const res = client.applyPull(pullOf(forget));
          return (
            res.applied &&
            JSON.stringify([...client.replicaHeld.keys()].sort()) ===
              JSON.stringify([...expected].sort())
          );
        },
      ),
      { numRuns: 300 },
    );
  });

  it("a 20 000 x 20 000 case completes (the nested loop is 4 x 10^8 comparisons)", () => {
    const client = newClient();
    const N = 20_000;
    const forget: EntityRef[] = [];
    for (let i = 0; i < N; i++) {
      client.replicaHeld.set(`op${i}`, heldOp(`op${i}`, "work_order", `wo${i}`));
      forget.push({ entity: "work_order", entity_id: `wo${i}` });
    }
    // one held op that is not forgotten stays
    client.replicaHeld.set("keep", heldOp("keep", "asset", "kept"));
    const started = performance.now();
    const res = client.applyPull(pullOf(forget));
    const elapsed = performance.now() - started;
    expect(res.applied).toBe(true);
    expect([...client.replicaHeld.keys()]).toEqual(["keep"]);
    expect(elapsed).toBeLessThan(2000);
  });
});

describe("S5: the registry keeps an ex-member — also with no previous actor", () => {
  it("exMemberActor: the highest role of their rows, no sites; a person who never had a row has none", async () => {
    const w = await world(51);
    const manager = actor("nsm", "manager", [SITE_1, SITE_2]);
    const node = await createTestNode({ seed: 52, actor: manager, clock: w.stand.clock });
    // technician at one site, manager at the other: the highest role is manager
    await enrol(w.stand, {
      ...node,
      actor: {
        ...manager,
        role: "manager",
        site_roles: { [SITE_1]: "technician", [SITE_2]: "manager" },
      },
    });
    const rows = liveMemberships(w.stand, manager.actor_id);
    expect(rows).toHaveLength(2);
    expect(exMemberActor(manager.actor_id, w.stand.authority.store.scan)).toBeNull();
    expect(exMemberActor("01NEVERAMEMBER00000000000", w.stand.authority.store.scan)).toBeNull();

    for (const id of rows) {
      const res = await push(w, w.admin, await w.admin.op("membership", id, "delete", {}));
      expect(res.rejected).toEqual([]);
    }
    expect(liveMemberships(w.stand, manager.actor_id)).toEqual([]);
    const ex = exMemberActor(manager.actor_id, w.stand.authority.store.scan);
    expect(ex).toEqual({
      actor_id: manager.actor_id,
      role: "manager",
      site_ids: [],
      site_roles: {},
    });

    // a person row without any membership never gets an actor
    const lone = w.stand.system.newId();
    await pushAccepted(w.stand.authority, w.stand.system, [
      await w.stand.system.op("person", lone, "create", { name: "Lone" }),
    ]);
    expect(exMemberActor(lone, w.stand.authority.store.scan)).toBeNull();
  });

  it("a fresh authority and the hook: after a restore with an empty registry the ex-member gets an actor; the live keep theirs", async () => {
    const w = await world(61);
    const techActor = actor("nstech6", "technician", [SITE_1]);
    const tech = await createClient(w.stand, { seed: 62, actor: techActor });
    await seedPlant(w, techActor.actor_id);
    await syncOnce(tech, w.stand.authority);
    const [membership] = liveMemberships(w.stand, techActor.actor_id);
    const op = await w.admin.op("membership", membership as string, "delete", {});
    await push(w, w.admin, op);

    // a server that starts from its log: no actor in the registry for anyone
    const snapshot = w.stand.authority.snapshot();
    const fresh = await restoreStand(w.stand, { ...snapshot, actors: [] });
    expect(fresh.authority.getActor(techActor.actor_id)).toBeUndefined();
    membershipActorHook(op as AcceptedOp, fresh.authority);
    expect(fresh.authority.getActor(techActor.actor_id)).toEqual({
      actor_id: techActor.actor_id,
      role: "technician",
      site_ids: [],
      site_roles: {},
    });
    // …and the device of such a person (registered in the snapshot) is told to forget, not answered
    // `actor_unknown`
    const boot = await fresh.authority.bootstrap({ node_id: tech.node_id });
    expect(boot.states.map((s) => entityKey(s.entity, s.entity_id))).toEqual([
      entityKey("person", techActor.actor_id),
    ]);
    // a registry that already holds the actor keeps it (the previous actor wins, as before)
    const previous = {
      actor_id: techActor.actor_id,
      role: "admin" as const,
      site_ids: [] as string[],
    };
    fresh.authority.setActor(previous);
    membershipActorHook(op as AcceptedOp, fresh.authority);
    expect(fresh.authority.getActor(techActor.actor_id)).toMatchObject({
      role: "admin",
      site_ids: [],
    });
    expect(ROLES).toContain("admin");
  });

  it("exMemberActor: none for a removed person (review L3); the live ex-member keeps theirs", async () => {
    const w = await world(71);
    const techActor = actor("nstech7", "technician", [SITE_1]);
    await createClient(w.stand, { seed: 72, actor: techActor });
    await seedPlant(w, techActor.actor_id);
    const { scan } = w.stand.authority.store;
    const lookup = (e: string, id: string) => w.stand.authority.store.get(e, id);
    for (const id of liveMemberships(w.stand, techActor.actor_id)) {
      await push(w, w.admin, await w.admin.op("membership", id, "delete", {}));
    }
    // before the delete: the ex-member has an actor with the lookup too
    expect(exMemberActor(techActor.actor_id, scan, lookup)).toMatchObject({ site_ids: [] });
    // a removed person: the person row is soft-deleted → no actor, with the lookup
    await pushAccepted(w.stand.authority, w.stand.system, [
      await w.stand.system.op("person", techActor.actor_id, "delete", {}),
    ]);
    expect(exMemberActor(techActor.actor_id, scan, lookup)).toBeNull();
    // without the lookup (the old call) nothing is judged
    expect(exMemberActor(techActor.actor_id, scan)).toMatchObject({ role: "technician" });
  });
});
