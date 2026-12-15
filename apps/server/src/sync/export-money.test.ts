// Money files only for the sites where the caller sees money (contracts §40, §118.5, §122.7, review M1):
// `costs-by-gl`, `labor` and `costs` — the files whose every row is a cost — carry the rows of the sites
// where `seesCosts(actor, site)` holds, and nothing else. «All sites» means only those sites; `?site=`
// naming a site where the right does not hold is `403 forbidden`. The role gate on the person's
// highest role alone let a manager at one site, an operator at another, download the labour and the
// other costs of the work orders they help on at the second.

import { type Actor, ROLES, type Role, roleAt, seesCosts, ulid } from "@lkup/schema";
import { testkit } from "@lkup/sync";
import fc from "fast-check";
import { strFromU8, unzipSync } from "fflate";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildDataset,
  EXPORT_DATASETS,
  ExportView,
  exportSites,
  MONEY_DATASETS,
} from "./export.ts";
import { SYSTEM_ACTOR_ID } from "./policies.ts";
import type { InstanceWrite } from "./runtime.ts";
import {
  createTestServer,
  FIRST_INVITE,
  inviteFor,
  mainSiteId,
  pairClient,
  type TestServer,
} from "./testkit.ts";

const MONEY = ["costs-by-gl", "labor", "costs"] as const;
const T0 = Date.UTC(2026, 9, 2, 17, 0, 0);

describe("which sites a money file may carry (exportSites)", () => {
  it("the money files are exactly the ones whose every row is a cost", () => {
    expect([...MONEY_DATASETS].sort()).toEqual([...MONEY].sort());
    for (const dataset of MONEY) expect(EXPORT_DATASETS).toContain(dataset);
  });

  // ----- a view with one labour entry, one cost and one receipt at each of three sites -----

  const SITES = ["siteA", "siteB", "siteC"] as const;
  const state = (entity: string, id: string, fields: Record<string, unknown>) =>
    ({
      cls: "editable",
      entity,
      entity_id: id,
      fields,
      _clocks: {},
    }) as const;
  const row = (entity: string, id: string, fields: Record<string, unknown>) =>
    ({
      cls: "row",
      entity,
      entity_id: id,
      op_id: id,
      hlc: "0",
      actor_id: "x",
      fields,
      retracted_by: null,
    }) as const;
  const view = new ExportView([
    ...SITES.flatMap((site, i) => [
      state("site", site, {
        name: `Plant ${site}`,
        timezone: "UTC",
        currency: "USD",
      }),
      state("work_order", `wo-${site}`, { site_id: site, number: `WO-${i + 1}`, title: "T" }),
      row("labor_entry", `labor-${site}`, {
        site_id: site,
        work_order_id: `wo-${site}`,
        person_id: "p1",
        minutes: 60,
        rate_at: 10 * (i + 1),
        worked_on: T0,
        at: T0,
      }),
      row("additional_cost", `cost-${site}`, {
        site_id: site,
        work_order_id: `wo-${site}`,
        amount: 100 * (i + 1),
        label: "Crane",
        at: T0,
      }),
      row("inventory_movement", `move-${site}`, {
        site_id: site,
        part_id: "part1",
        storeroom_id: "room1",
        delta: 2,
        reason: "receipt",
        unit_cost_at: 5,
        at: T0,
      }),
    ]),
    state("part", "part1", { site_id: null, code: "P-1", name: "Bearing", unit: "pc" }),
  ]);
  const idsOf = (dataset: (typeof MONEY)[number], siteIds: string[]): string[] => {
    const table = buildDataset(
      view,
      dataset,
      { siteIds, from: null, to: null, deleted: false, moneyAt: () => true },
      T0,
    );
    const idColumn = table.header.indexOf("id");
    return table.records.map((r) => r[idColumn] ?? "").sort();
  };
  /** Ids of the rows a dataset holds at a site (the fixture above has the labour, cost and receipt). */
  const idsAt = (dataset: (typeof MONEY)[number], site: string): string[] =>
    dataset === "labor"
      ? [`labor-${site}`]
      : dataset === "costs"
        ? [`cost-${site}`]
        : [`cost-${site}`, `labor-${site}`, `move-${site}`];

  const actorArb: fc.Arbitrary<Actor> = fc
    .record({
      // a membership at each of the three sites or none; the roles are drawn, mixed
      memberships: fc.array(
        fc.record({
          site: fc.constantFrom(...SITES),
          role: fc.constantFrom<Role>(...ROLES),
        }),
        { maxLength: 6 },
      ),
      lone: fc.constantFrom<Role>(...ROLES),
    })
    .map(({ memberships, lone }): Actor => {
      // one membership per site: the first drawn for it wins
      const byRole = new Map<string, Role>();
      for (const m of memberships) if (!byRole.has(m.site)) byRole.set(m.site, m.role);
      const site_ids = [...byRole.keys()];
      const highest = site_ids.reduce<Role>(
        (top, s) => {
          const r = byRole.get(s) ?? "viewer";
          return ROLES.indexOf(r) > ROLES.indexOf(top) ? r : top;
        },
        site_ids.length === 0 ? lone : "viewer",
      );
      return {
        person_id: "me",
        role: highest,
        site_ids,
        site_roles: Object.fromEntries(byRole),
      };
    });

  /** The oracle, by `roleAt` and not by `seesCosts`: a role that reads like a technician at the site. */
  const seesAt = (actor: Actor, site: string): boolean => {
    const role = roleAt(actor, site);
    return role !== null && role !== "operator";
  };

  it("property: a money file carries every row of the sites where the caller sees money and no row of any other (several sites, mixed roles, none)", () => {
    fc.assert(
      fc.property(actorArb, (actor) => {
        const expectedSites = actor.site_ids.filter((s) => seesAt(actor, s));
        for (const dataset of MONEY) {
          // «All sites»: only the sites with the right
          const all = exportSites(actor, dataset, undefined);
          expect(all.ok, dataset).toBe(true);
          if (!all.ok) continue;
          expect([...all.siteIds].sort(), dataset).toEqual([...expectedSites].sort());
          expect(idsOf(dataset, all.siteIds), dataset).toEqual(
            expectedSites.flatMap((s) => idsAt(dataset, s)).sort(),
          );
          // each site on its own
          for (const site of SITES) {
            const one = exportSites(actor, dataset, site);
            if (!actor.site_ids.includes(site)) {
              expect(one, `${dataset} ${site}`).toEqual({ ok: false, detail: "site" });
            } else if (!seesAt(actor, site)) {
              expect(one, `${dataset} ${site}`).toEqual({ ok: false, detail: "costs" });
            } else {
              expect(one, `${dataset} ${site}`).toEqual({ ok: true, siteIds: [site] });
              expect(idsOf(dataset, [site]), dataset).toEqual(idsAt(dataset, site).sort());
            }
          }
          // the rule is the product's own: seesCosts, with no see_costs switch stored
          for (const site of actor.site_ids)
            expect(seesAt(actor, site)).toBe(seesCosts(actor, site));
        }
      }),
      { numRuns: 300 },
    );
  });

  it("property: every other file keeps all the caller's sites, a site outside them is refused", () => {
    const others = EXPORT_DATASETS.filter((d) => !(MONEY as readonly string[]).includes(d));
    fc.assert(
      fc.property(actorArb, fc.constantFrom(...others), (actor, dataset) => {
        expect(exportSites(actor, dataset, undefined)).toEqual({
          ok: true,
          siteIds: [...actor.site_ids],
        });
        expect(exportSites(actor, dataset, "")).toEqual({ ok: true, siteIds: [...actor.site_ids] });
        for (const site of SITES) {
          expect(exportSites(actor, dataset, site)).toEqual(
            actor.site_ids.includes(site)
              ? { ok: true, siteIds: [site] }
              : { ok: false, detail: "site" },
          );
        }
      }),
      { numRuns: 100 },
    );
  });
});

// ----- the review's scenario, over HTTP, for each file -----

const servers: TestServer[] = [];
afterEach(async () => {
  for (const s of servers.splice(0)) {
    await s.runtime.pm.settled();
    s.destroy();
  }
});

const create = (entity: string, payload: Record<string, unknown>, at: number): InstanceWrite => ({
  entity,
  entity_id: ulid(at),
  kind: "create",
  payload: { created_at: at, updated_at: at, ...payload },
});
const append = (entity: string, payload: Record<string, unknown>, at: number): InstanceWrite => ({
  entity,
  entity_id: ulid(at),
  kind: "append",
  payload: { by: SYSTEM_ACTOR_ID, at, ...payload },
});

/**
 * A manager at the main site (A) who is an operator at Plant B and the assignee of a work order there,
 * with a labour entry and a cost on each: A's rate 40.00 (1 h) and cost 777.00, B's rate 95.00 (10 h)
 * and cost 12500.00.
 */
async function scenario() {
  const s = await createTestServer({ clock: new testkit.ManualClock(T0) });
  servers.push(s);
  const admin = await pairClient(s, FIRST_INVITE);
  const mgr = await inviteFor(admin, "Mia Manager", "manager");
  const manager = await pairClient(s, mgr.code, "browser", "manager browser");
  const siteA = mainSiteId(s);
  const org = [...s.runtime.authority.store.scan("org")][0]?.entity_id ?? "";
  const siteB = create(
    "site",
    { org_id: org, name: "Plant B", timezone: "UTC", locale: "en-US", currency: "USD" },
    s.clock.now(),
  );
  const member = create(
    "membership",
    { person_id: mgr.person_id, site_id: siteB.entity_id, role: "operator" },
    s.clock.now() + 1,
  );
  const adminMember = create(
    "membership",
    { person_id: admin.person_id, site_id: siteB.entity_id, role: "admin" },
    s.clock.now() + 2,
  );
  let res = await s.runtime.instanceOps([siteB, member, adminMember]);
  expect(res.rejected).toEqual([]);
  s.clock.advance(1000);
  const woA = create(
    "work_order",
    {
      site_id: siteA,
      title: "Grease line 1",
      type: "corrective",
      status: "open",
      priority: "medium",
    },
    s.clock.now(),
  );
  const woB = create(
    "work_order",
    {
      site_id: siteB.entity_id,
      title: "Help on line 2",
      type: "corrective",
      status: "open",
      priority: "medium",
      assignee_id: mgr.person_id,
    },
    s.clock.now() + 1,
  );
  res = await s.runtime.instanceOps([woA, woB]);
  expect(res.rejected).toEqual([]);
  s.clock.advance(1000);
  const t = s.clock.now();
  const laborA = append(
    "labor_entry",
    {
      site_id: siteA,
      work_order_id: woA.entity_id,
      person_id: admin.person_id,
      minutes: 60,
      rate_at: 40,
      worked_on: t,
    },
    t,
  );
  const costA = append(
    "additional_cost",
    { site_id: siteA, work_order_id: woA.entity_id, amount: 777, label: "Grease gun" },
    t + 1,
  );
  const laborB = append(
    "labor_entry",
    {
      site_id: siteB.entity_id,
      work_order_id: woB.entity_id,
      person_id: admin.person_id,
      minutes: 600,
      rate_at: 95,
      worked_on: t,
    },
    t + 2,
  );
  const costB = append(
    "additional_cost",
    {
      site_id: siteB.entity_id,
      work_order_id: woB.entity_id,
      amount: 12500,
      label: "Contractor invoice",
    },
    t + 3,
  );
  res = await s.runtime.instanceOps([laborA, costA, laborB, costB]);
  expect(res.rejected).toEqual([]);
  s.clock.advance(1000);
  // the rule the section points to: money at A, not at B
  const actor: Actor = {
    person_id: mgr.person_id,
    role: "manager",
    site_ids: [siteA, siteB.entity_id],
    site_roles: { [siteA]: "manager", [siteB.entity_id]: "operator" },
  };
  expect(seesCosts(actor, siteA)).toBe(true);
  expect(seesCosts(actor, siteB.entity_id)).toBe(false);
  const ids = {
    a: { labor: laborA.entity_id, cost: costA.entity_id },
    b: { labor: laborB.entity_id, cost: costB.entity_id },
  };
  return { s, admin, manager, siteA, siteB: siteB.entity_id, ids };
}

describe("the manager at A, operator at B, over HTTP (review M1)", () => {
  for (const dataset of MONEY) {
    it(`${dataset}: B is refused, A answers with A's rows, «All sites» holds A's rows only`, async () => {
      const { manager, siteA, siteB, ids } = await scenario();
      // the rows of each site that this file holds (the ids are ULIDs: they cannot match by chance)
      const rowsAt = (site: { labor: string; cost: string }) =>
        dataset === "labor"
          ? [site.labor]
          : dataset === "costs"
            ? [site.cost]
            : [site.labor, site.cost];
      for (const format of ["csv", "json", "xlsx"]) {
        const refused = await manager.fetch(`/api/export/${dataset}.${format}?site=${siteB}`);
        expect(refused.status, `${dataset}.${format} ?site=B`).toBe(403);
        expect(await refused.json()).toMatchObject({ error: "forbidden" });
      }
      const read = async (res: Response, format: string): Promise<string> => {
        if (format === "xlsx") {
          const files = unzipSync(new Uint8Array(await res.arrayBuffer()));
          return Object.values(files)
            .map((f) => strFromU8(f))
            .join("\n");
        }
        return res.text();
      };
      for (const query of [`?site=${siteA}`, ""]) {
        for (const format of ["csv", "json", "xlsx"]) {
          const res = await manager.fetch(`/api/export/${dataset}.${format}${query}`);
          expect(res.status, `${dataset}.${format}${query}`).toBe(200);
          const body = await read(res, format);
          for (const id of rowsAt(ids.a)) {
            expect(body, `${dataset}.${format}${query} holds A's ${id}`).toContain(id);
          }
          for (const id of [ids.b.labor, ids.b.cost]) {
            expect(body, `${dataset}.${format}${query} must not hold B's ${id}`).not.toContain(id);
          }
        }
      }
    });
  }

  it("the other files are unchanged: the manager still exports Plant B's work orders, parts and the rest", async () => {
    const { manager, siteB } = await scenario();
    for (const dataset of ["work-orders", "assets", "parts", "movements", "requests"]) {
      const res = await manager.fetch(`/api/export/${dataset}.csv?site=${siteB}`);
      expect(res.status, dataset).toBe(200);
    }
    const wo = await (await manager.fetch(`/api/export/work-orders.csv?site=${siteB}`)).text();
    expect(wo).toContain("Help on line 2");
  });

  it("an admin, who is admin at every site, gets every site's money", async () => {
    const { admin, siteB } = await scenario();
    const res = await admin.fetch(`/api/export/costs-by-gl.csv?site=${siteB}`);
    expect(res.status).toBe(200);
    const body = await res.text();
    expect(body).toContain("12500.00");
    expect(body).toContain("950.00");
  });
});
