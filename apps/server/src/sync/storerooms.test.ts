// Contracts §35, decision 3: the one storeroom of every site is the server's own instance-signed
// write — at start for every site without one, after an accepted `site` create, idempotent across
// restarts and runs; its id and op id are derived from the site id.

import { defaultStoreroomOf, storeroomIdBelow } from "@lkup/schema";
import { testkit } from "@lkup/sync";
import { afterEach, describe, expect, it } from "vitest";
import { SYSTEM_ACTOR_ID } from "./policies.ts";
import { planStorerooms, storeroomCreateOpId, storeroomIdOf } from "./storerooms.ts";
import { createTestServer, mainSiteId, type TestServer } from "./testkit.ts";

const T0 = Date.UTC(2026, 8, 27, 17, 0, 0);

const servers: TestServer[] = [];
afterEach(async () => {
  for (const s of servers.splice(0)) {
    await s.runtime.storerooms.settled();
    await s.runtime.pm.settled();
    s.destroy();
  }
});

async function server(): Promise<TestServer> {
  const s = await createTestServer({ clock: new testkit.ManualClock(T0) });
  servers.push(s);
  return s;
}

function storerooms(s: TestServer): Array<Record<string, unknown>> {
  return [...s.runtime.authority.store.scan("storeroom")].map((r) => ({
    ...r.fields,
    id: r.entity_id,
  }));
}

describe("the storeroom of every site (contracts §35)", () => {
  it("exists after the first run: one per site, instance-signed, with the derived id and defaults", async () => {
    const s = await server();
    const site = mainSiteId(s);
    const rooms = storerooms(s);
    expect(rooms).toHaveLength(1);
    expect(rooms[0]).toMatchObject({
      id: storeroomIdOf(site),
      site_id: site,
      name: "Storeroom",
      code: "MAIN",
      created_at: T0,
    });
    const entry = s.runtime.authority.log.find((e) => e.op.entity === "storeroom");
    expect(entry?.op).toMatchObject({
      kind: "create",
      actor_id: SYSTEM_ACTOR_ID,
      op_id: storeroomCreateOpId(site),
      node_id: s.runtime.nodeId,
    });
    expect(entry?.op.result.status).toBe("accepted");
    expect(s.logs).toContain("storerooms: 1 created");
    // the projection has it too
    expect(s.runtime.db.get<{ n: number }>("SELECT count(*) AS n FROM storeroom")?.n).toBe(1);
  });

  it("is idempotent: a restart and a second run create nothing and refuse nothing", async () => {
    const s = await server();
    const before = storerooms(s);
    const report = await s.runtime.storerooms.runNow();
    expect(report).toEqual({ created: 0, refused: [] });
    const reopened = await s.reopen();
    servers.push(reopened);
    await reopened.runtime.storerooms.settled();
    expect(storerooms(reopened)).toEqual(before);
    expect(reopened.runtime.authority.log.filter((e) => e.op.entity === "storeroom")).toHaveLength(
      1,
    );
    // the shared log has the first start's line and nothing new
    expect(reopened.logs.filter((l) => l.startsWith("storeroom"))).toEqual([
      "storerooms: 1 created",
    ]);
  });

  it("follows a site create: the new site gets its own storeroom on the next tick", async () => {
    const s = await server();
    const org = [...s.runtime.authority.store.scan("org")][0]?.entity_id;
    const at = s.clock.now();
    const siteId = testkit.SITE_2;
    const res = await s.runtime.instanceOps([
      {
        entity: "site",
        entity_id: siteId,
        kind: "create",
        payload: {
          org_id: org,
          name: "Chicago",
          timezone: "America/Chicago",
          locale: "en-US",
          currency: "USD",
          created_at: at,
          updated_at: at,
        },
      },
    ]);
    expect(res.rejected).toEqual([]);
    await s.runtime.storerooms.settled();
    const rooms = storerooms(s);
    expect(rooms).toHaveLength(2);
    expect(rooms.find((r) => r.site_id === siteId)).toMatchObject({
      id: storeroomIdOf(siteId),
      name: "Storeroom",
      code: "MAIN",
    });
    // a second attempt for the same site is the same op id: answered without logging
    const again = await s.runtime.storerooms.runNow();
    expect(again).toEqual({ created: 0, refused: [] });
    expect(s.runtime.authority.log.filter((e) => e.op.entity === "storeroom")).toHaveLength(2);
  });

  it("plans one create per live site without a storeroom, none for sites that have one", async () => {
    const s = await server();
    const site = mainSiteId(s);
    expect(planStorerooms(s.runtime.authority.store, T0)).toEqual([]);
    const state = {
      scan: (entity: string) =>
        entity === "storeroom" ? [] : [...s.runtime.authority.store.scan(entity)],
    };
    const plan = planStorerooms(state, T0 + 5);
    expect(plan).toEqual([
      {
        entity: "storeroom",
        entity_id: storeroomIdOf(site),
        kind: "create",
        op_id: storeroomCreateOpId(site),
        payload: {
          site_id: site,
          name: "Storeroom",
          code: "MAIN",
          created_at: T0 + 5,
          updated_at: T0 + 5,
        },
      },
    ]);
    // the derivation is a function of the site id alone
    expect(storeroomIdOf(site)).toBe(storeroomIdOf(site));
    expect(storeroomIdOf(site)).not.toBe(storeroomIdOf(testkit.SITE_2));
    expect(storeroomIdOf(site).slice(0, 10)).toBe(site.slice(0, 10));
  });

  it("contracts §100.1: a site with several storerooms is left alone; the server's stays the default", async () => {
    const s = await server();
    const site = mainSiteId(s);
    const crib = storeroomIdBelow(storeroomIdOf(site));
    const res = await s.runtime.instanceOps([
      {
        entity: "storeroom",
        entity_id: crib,
        kind: "create",
        payload: { site_id: site, name: "Crib", code: "CRIB", created_at: T0, updated_at: T0 },
      },
    ]);
    expect(res.rejected).toEqual([]);
    expect(planStorerooms(s.runtime.authority.store, T0 + 1)).toEqual([]);
    expect(await s.runtime.storerooms.runNow()).toEqual({ created: 0, refused: [] });
    const live = storerooms(s).filter((r) => r.site_id === site);
    expect(live).toHaveLength(2);
    expect(defaultStoreroomOf(live as Array<{ id: string; site_id: string }>, site)?.id).toBe(
      storeroomIdOf(site),
    );
  });
});
