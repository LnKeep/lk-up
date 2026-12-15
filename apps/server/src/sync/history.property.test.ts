// Property test of who may read a history (contracts §117.10, 117.11; CLAUDE.md: the permission
// matrix has property tests with oracles by `roleAt`). A random plant — two sites, four people with
// a random role (or none) at each, work orders with assignees and helpers, requests with
// reporters, assets, parts, vendors, procedures, schedules and purchase orders at both sites and
// some without a site, each with children that carry money, edited, reassigned and deleted at
// random — and for every person and every record:
//   - the route answers 200 exactly when the record is in what pull would send that person
//     (`authority.projectionFor`), and 404 otherwise — an operator never learns of a request
//     that is not theirs;
//   - every line it returns is about a record that is in that projection;
//   - the lines it returns are all the lines about such records (a hidden line never hides another);
//   - a money field is in an answer only when the person's role at the record's site reads like a
//     technician — judged here by `roleAt` over the matrix's actor, not by `historyShowsMoney`.

import { type Actor, type Role, readsLikeTechnician, roleAt, ulid } from "@lkup/schema";
import { entityKey } from "@lkup/sync";
import fc from "fast-check";
import { Hono } from "hono";
import { afterEach, describe, expect, it } from "vitest";
import { HISTORY_ROOTS } from "./change-log.ts";
import {
  HISTORY_MONEY_FIELDS,
  type HistoryAnswer,
  type HistoryLine,
  registerHistoryRoutes,
} from "./history-routes.ts";
import type { SyncRuntime } from "./runtime.ts";
import { matrixActor } from "./session-actor.ts";
import { storeroomIdOf } from "./storerooms.ts";
import { createTestServer, type TestServer } from "./testkit.ts";

const PROPERTY_TIMEOUT_MS = 180_000;

const servers: TestServer[] = [];
afterEach(() => {
  for (const s of servers.splice(0)) s.destroy();
});

const ROLES_AT_SITE = [
  null,
  "viewer",
  "operator",
  "operator",
  "technician",
  "manager",
  "admin",
] as const;
const arbRole = fc.constantFrom(...ROLES_AT_SITE);

const arbRecord = fc.record({
  kind: fc.constantFrom(
    "work_order",
    "work_order",
    "work_order",
    "request",
    "request",
    "asset",
    "part",
    "vendor",
    "procedure",
    "pm_schedule",
    "purchase_order",
  ),
  site: fc.nat(1),
  owner: fc.nat(3),
  helper: fc.nat(3),
  orgWide: fc.boolean(),
});

const arbEdit = fc.record({
  rec: fc.nat(15),
  f: fc.constantFrom("title", "owner", "cost", "delete"),
  v: fc.nat(3),
});

type Rec =
  fc.Arbitrary<{
    kind: string;
    site: number;
    owner: number;
    helper: number;
    orgWide: boolean;
  }> extends fc.Arbitrary<infer T>
    ? T
    : never;

interface Plant {
  s: TestServer;
  sites: string[];
  people: string[];
  /** The role each person has at each site, as the memberships say (null = no membership). */
  roles: Array<Array<Role | null>>;
  records: Array<{ entity: string; id: string; site: string | null }>;
}

async function build(
  roles: Array<readonly [Role | null, Role | null]>,
  recs: readonly Rec[],
  edits: ReadonlyArray<{ rec: number; f: string; v: number }>,
): Promise<Plant> {
  const s = await createTestServer();
  servers.push(s);
  const rt = s.runtime;
  const now = () => s.clock.now();
  const write = async (
    entity: string,
    entity_id: string,
    kind: "create" | "update" | "append" | "delete",
    payload: Record<string, unknown>,
  ): Promise<boolean> => {
    s.clock.advance(1);
    const res = await rt.instanceOps([{ entity, entity_id, kind, payload }]);
    return res.rejected.length === 0;
  };
  const stamps = () => ({ created_at: now(), updated_at: now() });
  const by = () => ({ by: ulid(), at: now() });

  const main = rt.defaultSiteId() as string;
  const org = [...rt.authority.store.scan("org")][0]?.entity_id ?? "";
  const second = ulid(now());
  expect(
    await write("site", second, "create", {
      org_id: org,
      name: "Plant B",
      timezone: "UTC",
      locale: "en-US",
      currency: "USD",
      ...stamps(),
    }),
  ).toBe(true);
  await rt.storerooms.runNow();
  const sites = [main, second];

  const people: string[] = [];
  const roleTable: Array<Array<Role | null>> = [];
  for (let i = 0; i < roles.length; i++) {
    const id = ulid(now() + i);
    people.push(id);
    expect(await write("person", id, "create", { name: `P${i}`, ...stamps() })).toBe(true);
    const mine = roles[i] ?? [null, null];
    roleTable.push([mine[0], mine[1]]);
    for (let k = 0; k < 2; k++) {
      const role = mine[k];
      if (!role) continue;
      expect(
        await write("membership", ulid(now() + 10 * i + k), "create", {
          person_id: id,
          site_id: sites[k] as string,
          role,
          ...stamps(),
        }),
      ).toBe(true);
    }
  }
  const memberAt = (person: number, site: number) =>
    roleTable[person % people.length]?.[site] ?? null;
  const personAt = (person: number, site: number): string | null =>
    memberAt(person, site) ? (people[person % people.length] ?? null) : null;

  // Per site: a part, a vendor and the storeroom the children hang on.
  const part: string[] = [];
  const vendor: string[] = [];
  for (let k = 0; k < 2; k++) {
    part[k] = ulid(now() + 100 + k);
    vendor[k] = ulid(now() + 200 + k);
    await write("part", part[k] as string, "create", {
      site_id: sites[k],
      name: `Stock part ${k}`,
      unit: "pc",
      unit_cost: 5,
      ...stamps(),
    });
    await write("vendor", vendor[k] as string, "create", {
      site_id: sites[k],
      name: `Stock vendor ${k}`,
      ...stamps(),
    });
  }

  const records: Plant["records"] = [];
  let n = 0;
  for (const r of recs) {
    n += 1;
    const id = ulid(now() + 1000 + n);
    const site = sites[r.site] as string;
    const siteOrNull = r.orgWide && ["part", "vendor", "procedure"].includes(r.kind) ? null : site;
    const owner = personAt(r.owner, r.site);
    const helper = personAt(r.helper, r.site);
    let ok = false;
    switch (r.kind) {
      case "work_order":
        ok = await write("work_order", id, "create", {
          site_id: site,
          title: `Job ${n}`,
          type: "corrective",
          status: "open",
          priority: "medium",
          assignee_id: owner,
          helper_ids: helper && helper !== owner ? [helper] : null,
          ...stamps(),
        });
        if (ok) {
          await write("labor_entry", ulid(now() + 5000 + n), "append", {
            site_id: site,
            work_order_id: id,
            person_id: owner ?? (people[0] as string),
            minutes: 30,
            rate_at: 25 + n,
            worked_on: now(),
            ...by(),
          });
          await write("additional_cost", ulid(now() + 6000 + n), "append", {
            site_id: site,
            work_order_id: id,
            amount: 100 + n,
            label: "Parts run",
            ...by(),
          });
          await write("comment", ulid(now() + 7000 + n), "append", {
            entity: "work_order",
            entity_id: id,
            body: `Note ${n}`,
            ...by(),
          });
          await write("inventory_movement", ulid(now() + 8000 + n), "append", {
            site_id: site,
            part_id: part[r.site] as string,
            storeroom_id: storeroomIdOf(site),
            delta: -1,
            reason: "consumption",
            work_order_id: id,
            unit_cost_at: 5,
            ...by(),
          });
          await write("part_reservation", ulid(now() + 9000 + n), "create", {
            site_id: site,
            work_order_id: id,
            part_id: part[r.site] as string,
            storeroom_id: storeroomIdOf(site),
            qty: 1,
            ...stamps(),
          });
        }
        break;
      case "request":
        ok = await write("request", id, "create", {
          site_id: site,
          title: `Report ${n}`,
          status: "new",
          priority: "medium",
          reporter_id: owner,
          ...stamps(),
        });
        break;
      case "asset":
        ok = await write("asset", id, "create", {
          site_id: site,
          name: `Machine ${n}`,
          purchase_cost: 1000 + n,
          ...stamps(),
        });
        if (ok) {
          await write("comment", ulid(now() + 7000 + n), "append", {
            entity: "asset",
            entity_id: id,
            body: `Asset note ${n}`,
            ...by(),
          });
        }
        break;
      case "part":
        ok = await write("part", id, "create", {
          site_id: siteOrNull,
          name: `Part ${n}`,
          unit: "pc",
          unit_cost: 2 + n,
          ...stamps(),
        });
        if (ok && siteOrNull !== null) {
          await write("vendor_part", ulid(now() + 5500 + n), "create", {
            site_id: site,
            part_id: id,
            vendor_id: vendor[r.site] as string,
            unit_price: 3 + n,
            ...stamps(),
          });
        }
        break;
      case "vendor":
        ok = await write("vendor", id, "create", {
          site_id: siteOrNull,
          name: `Vendor ${n}`,
          ...stamps(),
        });
        break;
      case "procedure":
        ok = await write("procedure", id, "create", {
          site_id: siteOrNull,
          title: `Procedure ${n}`,
          checklist: {
            version: 1,
            items: [{ id: "g", label: "Guard intact?", kind: "pass_fail" }],
          },
          ...stamps(),
        });
        break;
      case "pm_schedule":
        ok = await write("pm_schedule", id, "create", {
          site_id: site,
          title: `Schedule ${n}`,
          interval_count: 1,
          interval_unit: "week",
          start_at: now(),
          ...stamps(),
        });
        break;
      case "purchase_order":
        ok = await write("purchase_order", id, "create", {
          site_id: site,
          vendor_id: vendor[r.site] as string,
          note: `Order ${n}`,
          ...stamps(),
        });
        if (ok) {
          await write("purchase_order_line", ulid(now() + 5600 + n), "create", {
            site_id: site,
            purchase_order_id: id,
            part_id: part[r.site] as string,
            storeroom_id: storeroomIdOf(site),
            qty: 2,
            unit_price: 9,
            ...stamps(),
          });
        }
        break;
    }
    if (ok) records.push({ entity: r.kind, id, site: siteOrNull });
  }

  // Edits: a rename, a new owner (changes who reads it now), a new cost, a delete.
  for (const e of edits) {
    const rec = records[e.rec % Math.max(1, records.length)];
    if (!rec) continue;
    const site = Math.max(0, sites.indexOf(rec.site ?? ""));
    if (e.f === "delete") {
      await write(rec.entity, rec.id, "delete", { deleted_at: now() });
    } else if (e.f === "title") {
      const field = ["asset", "part", "vendor"].includes(rec.entity) ? "name" : "title";
      await write(rec.entity, rec.id, "update", { [field]: `Renamed ${e.v}`, updated_at: now() });
    } else if (e.f === "owner") {
      const owner = personAt(e.v, site);
      if (rec.entity === "work_order") {
        await write(rec.entity, rec.id, "update", { assignee_id: owner, updated_at: now() });
      } else if (rec.entity === "request") {
        await write(rec.entity, rec.id, "update", { reporter_id: owner, updated_at: now() });
      }
    } else if (e.f === "cost") {
      const field =
        rec.entity === "asset" ? "purchase_cost" : rec.entity === "part" ? "unit_cost" : null;
      if (field)
        await write(rec.entity, rec.id, "update", { [field]: 50 + e.v, updated_at: now() });
    }
  }
  return { s, sites, people, roles: roleTable, records };
}

/** The route over the real authority and change log, with a session for any person by id. */
function routeFor(s: TestServer, actors: ReadonlyMap<string, Actor>): Hono {
  const rt = s.runtime;
  const stub = {
    restoring: false,
    authenticate: async (token: string) => {
      const a = actors.get(token);
      if (!a) return { error: "unauthorized" as const };
      return {
        session_id: "s",
        person_id: a.person_id,
        node_id: "n",
        role: a.role,
        site_ids: a.site_ids,
        site_roles: a.site_roles ?? {},
      };
    },
    get authority() {
      return rt.authority;
    },
    get changeLog() {
      return rt.changeLog;
    },
  } as unknown as SyncRuntime;
  const app = new Hono();
  registerHistoryRoutes(app, stub);
  return app;
}

/** Whether `actor` reads money at the record's site, by the role there (the oracle). */
function mayReadMoney(actor: Actor, site: string | null): boolean {
  if (site !== null) return readsLikeTechnician(roleAt(actor, site));
  if (actor.site_ids.length === 0) return readsLikeTechnician(actor.role);
  return actor.site_ids.some((id) => readsLikeTechnician(roleAt(actor, id)));
}

async function pages(
  app: Hono,
  token: string,
  entity: string,
  id: string,
  limit: number,
): Promise<{ status: number; lines: HistoryLine[] }> {
  const lines: HistoryLine[] = [];
  let before: number | null = null;
  for (let i = 0; i < 400; i++) {
    const res = await app.request(
      `/api/history/${entity}/${id}?limit=${limit}${before === null ? "" : `&before=${before}`}`,
      { headers: { Authorization: `Bearer ${token}` } },
    );
    if (res.status !== 200) {
      await res.text();
      return { status: res.status, lines: [] };
    }
    const body = (await res.json()) as HistoryAnswer;
    lines.push(...body.lines);
    if (body.next === null) return { status: 200, lines };
    before = body.next;
  }
  throw new Error("the history does not end");
}

describe("who may read a history (contracts §117.10, 117.11)", () => {
  it(
    "200 exactly for the records pull would send, only lines about such records, all of them, and money only where the role at the site reads it",
    async () => {
      const seen = { ok: 0, notFound: 0, money: 0, hiddenMoney: 0, lines: 0 };
      await fc.assert(
        fc.asyncProperty(
          fc.array(fc.tuple(arbRole, arbRole), { minLength: 4, maxLength: 4 }),
          fc.array(arbRecord, { minLength: 6, maxLength: 16 }),
          fc.array(arbEdit, { maxLength: 10 }),
          fc.integer({ min: 1, max: 6 }),
          async (roles, recs, edits, limit) => {
            const plant = await build(roles, recs, edits);
            const { s } = plant;
            const rt = s.runtime;
            const authority = rt.authority;
            const actors = new Map<string, Actor>();
            const synced = new Map<string, ReturnType<typeof authority.getActor>>();
            for (const person of plant.people) {
              const a = authority.getActor(person);
              if (!a) continue;
              synced.set(person, a);
              actors.set(person, matrixActor(a));
            }
            const app = routeFor(s, actors);
            const table = rt.db.all<{
              id: number;
              entity: string;
              entity_id: string;
              root_entity: string;
              root_id: string;
              root2_entity: string | null;
              root2_id: string | null;
              kind: string;
              fields: string | null;
            }>("SELECT * FROM change_log ORDER BY id");

            const targets: Array<{ entity: string; id: string; site: string | null }> = [
              ...plant.records.map((r) => ({
                ...r,
                site:
                  (authority.store.get(r.entity, r.id)?.fields.site_id as string | null) ?? null,
              })),
              ...HISTORY_ROOTS.map((entity) => ({ entity, id: ulid(), site: null })),
            ];
            for (const [person, ctx] of synced) {
              if (!ctx) continue;
              const actor = actors.get(person) as Actor;
              const projection = new Set(
                authority.projectionFor(ctx).map((st) => entityKey(st.entity, st.entity_id)),
              );
              for (const t of targets) {
                const res = await pages(app, person, t.entity, t.id, limit);
                const readable = projection.has(entityKey(t.entity, t.id));
                expect(res.status, `${t.entity} ${t.id} for ${person}`).toBe(readable ? 200 : 404);
                if (!readable) {
                  seen.notFound += 1;
                  expect(res.lines).toEqual([]);
                  continue;
                }
                seen.ok += 1;
                const site = t.site;
                // Only lines about records the person reads right now.
                for (const line of res.lines) {
                  seen.lines += 1;
                  expect(projection.has(entityKey(line.entity, line.entity_id))).toBe(true);
                  for (const f of line.fields) {
                    if (HISTORY_MONEY_FIELDS[line.entity]?.includes(f.field)) {
                      seen.money += 1;
                      expect(mayReadMoney(actor, site), `${line.entity}.${f.field}`).toBe(true);
                    }
                  }
                }
                // And all of them: the lines about readable records, minus updates that only moved
                // money the person does not read.
                const expected = table
                  .filter(
                    (row) =>
                      (row.root_entity === t.entity && row.root_id === t.id) ||
                      (row.root2_entity === t.entity && row.root2_id === t.id),
                  )
                  .filter((row) => projection.has(entityKey(row.entity, row.entity_id)))
                  .filter((row) => {
                    if (row.kind !== "update" || mayReadMoney(actor, site)) return true;
                    const names = Object.keys(JSON.parse(row.fields ?? "{}"));
                    const hidden = HISTORY_MONEY_FIELDS[row.entity] ?? [];
                    const left = names.filter((name) => !hidden.includes(name));
                    if (left.length < names.length) seen.hiddenMoney += 1;
                    return left.length > 0;
                  })
                  .map((row) => row.id)
                  .sort((a, b) => b - a);
                expect(res.lines.map((l) => l.id)).toEqual(expected);
              }
            }
          },
        ),
        { numRuns: 12 },
      );
      // The generator reached the cases: readable and unreadable records, lines, money.
      expect(seen.ok).toBeGreaterThan(0);
      expect(seen.notFound).toBeGreaterThan(0);
      expect(seen.lines).toBeGreaterThan(0);
      expect(seen.money).toBeGreaterThan(0);
    },
    PROPERTY_TIMEOUT_MS,
  );
});
