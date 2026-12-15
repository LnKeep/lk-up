// Contracts §172.2, part 9b: a team marked **Washdown crew** (`team.kind = 'washdown'`) through the
// authority and a real client store. The manager marks and clears it with the team's own rule (nothing
// in the matrix changes), a kind nobody knows is refused, the member operator's phone holds the crew
// and another operator's does not, and an older build — whose `team` policy would refuse a `kind` —
// applies the pulled crew without a word and renames it without clearing the mark (Old clients).

import { SCHEMA_VERSION, SYNCED_ENTITIES } from "@lkup/schema";
import { describe, expect, it } from "vitest";
import { ClientNode } from "../client.ts";
import { generateKeyPair } from "../crypto.ts";
import type { Op } from "../op.ts";
import { type EntityPolicy, PolicyRegistry } from "../policy.ts";
import { mulberry32 } from "../prng.ts";
import { actor, createStand, createTestNode, enrol, SITE_1, syncOnce } from "../testkit.ts";
import { ulid } from "../ulid.ts";
import { schemaPolicy } from "./registry.ts";

async function world(seed: number) {
  const stand = await createStand({ seed, systemWrites: true });
  const node = async (
    name: string,
    role: "manager" | "technician" | "operator",
    offset: number,
  ) => {
    const n = await createTestNode({
      seed: seed + offset,
      actor: actor(`${name}${seed}`, role, [SITE_1]),
      clock: stand.clock,
    });
    await enrol(stand, n);
    return n;
  };
  const manager = await node("manager", "manager", 10);
  const technician = await node("tech", "technician", 20);
  const wes = await node("wes", "operator", 30);
  const olga = await node("olga", "operator", 40);
  const push = async (who: typeof manager, op: Op) => {
    stand.clock.advance(1000);
    const res = await stand.authority.push([op], { node_id: who.node_id });
    return { accepted: res.accepted.length === 1, reason: res.rejected[0]?.reason ?? null };
  };
  return { stand, manager, technician, wes, olga, push };
}

describe("a team's kind (contracts §172.2)", () => {
  it("a manager marks a team Washdown crew and clears it; a technician cannot; a kind nobody knows is refused; a plain team writes none", async () => {
    const w = await world(17801);
    const { manager, technician, wes, push } = w;
    const members = [wes.actor.actor_id];
    const crewId = manager.newId();
    expect(
      (
        await push(
          manager,
          await manager.op("team", crewId, "create", {
            name: "Washdown",
            site_id: SITE_1,
            member_ids: members,
            kind: "washdown",
          }),
        )
      ).accepted,
    ).toBe(true);
    expect(w.stand.authority.store.get("team", crewId)?.fields).toMatchObject({ kind: "washdown" });

    // a plain team (the payload of an older client or a build that does not tick the switch)
    const plainId = manager.newId();
    expect(
      (
        await push(
          manager,
          await manager.op("team", plainId, "create", {
            name: "Mechanics",
            site_id: SITE_1,
            member_ids: members,
          }),
        )
      ).accepted,
    ).toBe(true);
    expect(w.stand.authority.store.get("team", plainId)?.fields.kind ?? null).toBeNull();

    // the switch is one more field of the team's update: on, off, and a bad word
    expect(
      (await push(manager, await manager.op("team", plainId, "update", { kind: "washdown" })))
        .accepted,
    ).toBe(true);
    expect(w.stand.authority.store.get("team", plainId)?.fields.kind).toBe("washdown");
    expect(
      (await push(manager, await manager.op("team", plainId, "update", { kind: null }))).accepted,
    ).toBe(true);
    expect(w.stand.authority.store.get("team", plainId)?.fields.kind).toBeNull();
    for (const kind of ["rinse", "check", ""]) {
      const bad = await push(manager, await manager.op("team", plainId, "update", { kind }));
      expect(bad.accepted, kind).toBe(false);
    }
    const bad = await push(
      manager,
      await manager.op("team", manager.newId(), "create", {
        name: "Rinse",
        site_id: SITE_1,
        member_ids: members,
        kind: "rinse",
      }),
    );
    expect(bad.accepted).toBe(false);

    // the team's own rule: a technician and an operator write no team, kind or not
    const byTech = await push(
      technician,
      await technician.op("team", crewId, "update", { kind: null }),
    );
    expect(byTech).toMatchObject({ accepted: false, reason: "technician may not update teams" });
    const byMember = await push(wes, await wes.op("team", crewId, "update", { kind: null }));
    expect(byMember.accepted).toBe(false);
    expect(w.stand.authority.store.get("team", crewId)?.fields.kind).toBe("washdown");
  });

  it("the member operator's phone holds the crew with its kind; another operator's does not (an operator reads the teams they are in)", async () => {
    const w = await world(17811);
    const { manager, wes, olga } = w;
    const crewId = manager.newId();
    await w.push(
      manager,
      await manager.op("team", crewId, "create", {
        name: "Washdown",
        site_id: SITE_1,
        member_ids: [wes.actor.actor_id],
        kind: "washdown",
      }),
    );
    const phone = async (n: typeof wes, seed: number) => {
      const rng = mulberry32(seed);
      const client = new ClientNode({
        node_id: n.node_id,
        keys: n.keys,
        policies: new PolicyRegistry(
          SYNCED_ENTITIES.map((entity) => schemaPolicy(entity)),
          SCHEMA_VERSION,
        ),
        clock: w.stand.clock,
        random: rng.next,
      });
      client.signIn(n.actor.actor_id);
      await syncOnce(client, w.stand.authority);
      return client;
    };
    const wesPhone = await phone(wes, 17812);
    expect(wesPhone.get("team", crewId)?.fields).toMatchObject({
      kind: "washdown",
      name: "Washdown",
    });
    const olgaPhone = await phone(olga, 17813);
    expect(olgaPhone.get("team", crewId)).toBeUndefined();
  });
});

describe("an older build and a crew (contracts §172, Old clients)", () => {
  /** A build of §171/§172 9a: its `team` policy would refuse a payload with a `kind`. */
  function olderTeamRegistry(): PolicyRegistry {
    const policies: EntityPolicy[] = SYNCED_ENTITIES.map((entity) => {
      const policy = schemaPolicy(entity);
      if (entity !== "team") return policy;
      return {
        ...policy,
        validatePayload: (op: Op) => ("kind" in op.payload ? "kind: unknown key" : null),
      };
    });
    return new PolicyRegistry(policies, SCHEMA_VERSION);
  }

  it("its own policy would refuse the kind — a real client store applies the pulled crew all the same, shows a plain team, and its rename clears nothing", async () => {
    const w = await world(17821);
    const { manager, wes } = w;
    const crewId = manager.newId();
    const created = await w.push(
      manager,
      await manager.op("team", crewId, "create", {
        name: "Washdown",
        site_id: SITE_1,
        member_ids: [wes.actor.actor_id],
        kind: "washdown",
      }),
    );
    expect(created.accepted).toBe(true);

    // an older phone of a manager (it can rename) and one of the member operator
    const rng = mulberry32(17822);
    const older = actor("older-manager", "manager", [SITE_1]);
    const client = new ClientNode({
      node_id: ulid(w.stand.clock.now(), rng.next),
      keys: await generateKeyPair(),
      policies: olderTeamRegistry(),
      clock: w.stand.clock,
      random: rng.next,
    });
    const person = {
      ...(await createTestNode({ seed: 17823, actor: older, clock: w.stand.clock })),
      node_id: client.node_id,
      keys: client.keys,
    };
    await enrol(w.stand, person);
    client.signIn(older.actor_id);
    await syncOnce(client, w.stand.authority);

    const op = [...w.stand.authority.store.scan("team")].find((t) => t.entity_id === crewId);
    expect(op?.cls).toBe("editable");
    // its policy would refuse a payload with the kind; the current one takes it
    const pulled = await w.stand.authority.pull(0, { node_id: client.node_id });
    const raw = pulled.ops.find((o) => o.entity === "team" && o.entity_id === crewId) as Op;
    expect(olderTeamRegistry().require("team").validatePayload?.(raw)).toMatch(/kind/);
    expect(schemaPolicy("team").validatePayload?.(raw)).toBeNull();

    // applying a pulled op never asks: the crew is in the replica with its kind and Needs attention is
    // empty — the older build reads a team and has no screen that reads the kind
    expect(client.get("team", crewId)?.fields).toMatchObject({
      name: "Washdown",
      kind: "washdown",
    });
    expect(client.needsAttention).toEqual([]);

    // its edits name only their own fields: a rename is accepted and the mark stays
    await client.localWrite({
      entity: "team",
      entity_id: crewId,
      kind: "update",
      payload: { name: "Rinse crew" },
    });
    w.stand.clock.advance(1000);
    await syncOnce(client, w.stand.authority);
    expect(client.needsAttention).toEqual([]);
    expect(w.stand.authority.store.get("team", crewId)?.fields).toMatchObject({
      name: "Rinse crew",
      kind: "washdown",
    });
  });
});
