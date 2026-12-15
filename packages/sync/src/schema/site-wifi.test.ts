// Contracts §177: the Wi-Fi names of a site (`site.wifi_ssids`) through the authority and a real
// client store. The administrator and the manager of the site write the list with the site's own
// rule (nothing in the matrix changes), a technician does not, a list the schema refuses is
// refused, every phone of the site holds it, and an older build — whose `site` policy would refuse
// the key — applies the pulled list without a word and renames the site without clearing it (Old
// clients).

import { SCHEMA_VERSION, SYNCED_ENTITIES } from "@lkup/schema";
import { describe, expect, it } from "vitest";
import { ClientNode } from "../client.ts";
import { generateKeyPair } from "../crypto.ts";
import type { Op } from "../op.ts";
import { type EntityPolicy, PolicyRegistry } from "../policy.ts";
import { mulberry32 } from "../prng.ts";
import { actor, createStand, createTestNode, enrol, SITE_1, SITE_2, syncOnce } from "../testkit.ts";
import { ulid } from "../ulid.ts";
import { schemaPolicy } from "./registry.ts";

async function world(seed: number) {
  const stand = await createStand({ seed, systemWrites: true });
  const node = async (
    name: string,
    role: "admin" | "manager" | "technician" | "operator",
    sites: string[],
    offset: number,
  ) => {
    const n = await createTestNode({
      seed: seed + offset,
      actor: actor(`${name}${seed}`, role, sites),
      clock: stand.clock,
    });
    await enrol(stand, n);
    return n;
  };
  const admin = await node("admin", "admin", [SITE_1, SITE_2], 10);
  const manager = await node("manager", "manager", [SITE_1], 20);
  const otherManager = await node("other", "manager", [SITE_2], 30);
  const technician = await node("tech", "technician", [SITE_1], 40);
  const operator = await node("op", "operator", [SITE_1], 50);
  const push = async (who: typeof admin, op: Op) => {
    stand.clock.advance(1000);
    const res = await stand.authority.push([op], { node_id: who.node_id });
    return { accepted: res.accepted.length === 1, reason: res.rejected[0]?.reason ?? null };
  };
  return { stand, admin, manager, otherManager, technician, operator, push };
}

describe("a site's Wi-Fi names (contracts §177)", () => {
  it("the administrator and the site's manager write the list and clear it; a bad list is refused; a technician, an operator and another site's manager cannot", async () => {
    const w = await world(17901);
    const { admin, manager, otherManager, technician, operator, push } = w;
    const site = () => w.stand.authority.store.get("site", SITE_1)?.fields;

    expect(site()?.wifi_ssids ?? null).toBeNull();
    const set = async (who: typeof admin, names: unknown) =>
      push(who, await who.op("site", SITE_1, "update", { wifi_ssids: names }));

    expect((await set(admin, ["Plant", "Plant guest"])).accepted).toBe(true);
    expect(site()?.wifi_ssids).toEqual(["Plant", "Plant guest"]);
    // the manager of the site (§68.2) edits it too
    expect((await set(manager, ["Plant", "Office"])).accepted).toBe(true);
    expect(site()?.wifi_ssids).toEqual(["Plant", "Office"]);
    expect((await set(manager, null)).accepted).toBe(true);
    expect(site()?.wifi_ssids).toBeNull();

    // the schema's verdicts reach the authority: eleven names, a long one, a repeat, an empty one
    const eleven = Array.from({ length: 11 }, (_, i) => `N${i}`);
    for (const bad of [eleven, ["x".repeat(33)], ["A", "A"], [""], "Plant", [3]]) {
      expect((await set(admin, bad)).accepted, JSON.stringify(bad)).toBe(false);
    }
    expect(site()?.wifi_ssids ?? null).toBeNull();

    // the site's own rule: below manager never, another site's manager never
    expect(await set(technician, ["Plant"])).toMatchObject({
      accepted: false,
      reason: "technician may not update site",
    });
    expect((await set(operator, ["Plant"])).accepted).toBe(false);
    expect((await set(otherManager, ["Plant"])).accepted).toBe(false);
    // and a site create with names, by the administrator only
    const created = ulid(w.stand.clock.now(), mulberry32(17902).next);
    const make = async (who: typeof admin) =>
      push(
        who,
        await who.op("site", created, "create", {
          org_id: w.stand.authority.store.get("site", SITE_1)?.fields.org_id,
          name: "Annex",
          timezone: "UTC",
          locale: "en-US",
          currency: "USD",
          wifi_ssids: ["Annex"],
        }),
      );
    expect((await make(manager)).accepted).toBe(false);
    expect((await make(admin)).accepted).toBe(true);
    expect(w.stand.authority.store.get("site", created)?.fields.wifi_ssids).toEqual(["Annex"]);
  });

  it("the technician's phone and the operator's hold the list with the site; another site's technician's does not", async () => {
    const w = await world(17911);
    const { admin, technician, operator } = w;
    await w.push(
      admin,
      await admin.op("site", SITE_1, "update", { wifi_ssids: ["Plant", "Plant guest"] }),
    );
    const outsider = await createTestNode({
      seed: 17919,
      actor: actor("outsider17911", "technician", [SITE_2]),
      clock: w.stand.clock,
    });
    await enrol(w.stand, outsider);
    const phone = async (n: typeof technician, seed: number) => {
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
    for (const [who, seed] of [
      [technician, 17912],
      [operator, 17913],
    ] as const) {
      const client = await phone(who, seed);
      expect(client.get("site", SITE_1)?.fields.wifi_ssids).toEqual(["Plant", "Plant guest"]);
    }
    const away = await phone(outsider, 17914);
    expect(away.get("site", SITE_1)).toBeUndefined();
    expect(away.get("site", SITE_2)?.fields.wifi_ssids ?? null).toBeNull();
  });
});

describe("an older build and a site's Wi-Fi names (contracts §177, Old clients)", () => {
  /** A build before §177: its `site` policy would refuse a payload with `wifi_ssids`. */
  function olderSiteRegistry(): PolicyRegistry {
    const policies: EntityPolicy[] = SYNCED_ENTITIES.map((entity) => {
      const policy = schemaPolicy(entity);
      if (entity !== "site") return policy;
      return {
        ...policy,
        validatePayload: (op: Op) =>
          "wifi_ssids" in op.payload ? "wifi_ssids: unknown key" : null,
      };
    });
    return new PolicyRegistry(policies, SCHEMA_VERSION);
  }

  it("its own policy would refuse the list — a real client store applies the pulled site all the same, and its rename of the site clears nothing", async () => {
    const w = await world(17921);
    const { admin } = w;
    const created = await w.push(
      admin,
      await admin.op("site", SITE_1, "update", { wifi_ssids: ["Plant", "Plant guest"] }),
    );
    expect(created.accepted).toBe(true);

    // an older phone of a manager of the site (it can rename the site)
    const rng = mulberry32(17922);
    const older = actor("older-manager", "manager", [SITE_1]);
    const client = new ClientNode({
      node_id: ulid(w.stand.clock.now(), rng.next),
      keys: await generateKeyPair(),
      policies: olderSiteRegistry(),
      clock: w.stand.clock,
      random: rng.next,
    });
    const person = {
      ...(await createTestNode({ seed: 17923, actor: older, clock: w.stand.clock })),
      node_id: client.node_id,
      keys: client.keys,
    };
    await enrol(w.stand, person);
    client.signIn(older.actor_id);
    await syncOnce(client, w.stand.authority);

    // its policy would refuse a payload with the list; the current one takes it
    const pulled = await w.stand.authority.pull(0, { node_id: client.node_id });
    const raw = pulled.ops.find(
      (o) => o.entity === "site" && o.entity_id === SITE_1 && "wifi_ssids" in o.payload,
    ) as Op;
    expect(olderSiteRegistry().require("site").validatePayload?.(raw)).toMatch(/wifi_ssids/);
    expect(schemaPolicy("site").validatePayload?.(raw)).toBeNull();

    // applying a pulled op never asks: the list is in the replica and Needs attention is empty — the
    // older build reads a site and has no screen that reads the list
    expect(client.get("site", SITE_1)?.fields.wifi_ssids).toEqual(["Plant", "Plant guest"]);
    expect(client.needsAttention).toEqual([]);

    // its edits name only their own fields: a rename is accepted and the list stays
    await client.localWrite({
      entity: "site",
      entity_id: SITE_1,
      kind: "update",
      payload: { name: "North plant" },
    });
    w.stand.clock.advance(1000);
    await syncOnce(client, w.stand.authority);
    expect(client.needsAttention).toEqual([]);
    expect(w.stand.authority.store.get("site", SITE_1)?.fields).toMatchObject({
      name: "North plant",
      wifi_ssids: ["Plant", "Plant guest"],
    });
  });
});
