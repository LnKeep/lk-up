// Contracts §119.1, §119.17 c, §119.18: who may write which rule, as a property. Random people with
// a random role (or none) at each of three sites, random rule scopes (a site, or the whole
// organization) with and without a webhook action: every route answers exactly what the formula
// of the section says, the oracle built from `roleAt(actor, site)` over the memberships the run
// generated (never from the server's own registry):
//
//   gate     the person's highest role is manager or admin, else 403
//   write    an administrator any rule; a manager only a rule of a site where roleAt is manager or
//            above, never an organization-wide one, never one that posts to a webhook
//   see      an administrator all; a manager the rules of the sites they lead and the
//            organization-wide ones (read only); a rule of another site does not exist (404)
//
// A person who lost every membership has no role (403). Every run is a real server (a few runs, as
// the engine's own properties); a fixed set of people in front of the random ones keeps every
// outcome reached on every run.

import { type Actor, ROLES, type Role, roleAt, roleAtLeast, ulid } from "@lkup/schema";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { type AutoWorld, autoWorld, phone } from "./automation-world.ts";
import { inviteFor, type TestClient } from "./testkit.ts";

// biome-ignore lint/suspicious/noExplicitAny: a response body is read by path in the assertions
type Json = Record<string, any>;

const call = async (
  c: TestClient,
  method: string,
  path: string,
  body?: unknown,
): Promise<{ status: number; body: Json }> => {
  const res = await c.fetch(path, {
    method,
    body: method === "GET" || body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, body: text === "" ? {} : (JSON.parse(text) as Json) };
};

/** A person of a run: the role at each of the three sites (null = no membership there). */
type Roles = readonly [Role | null, Role | null, Role | null];

/** The actor the matrix would build for these memberships — the oracle's own, not the server's. */
function actorOf(personId: string, roles: Roles, sites: readonly string[]): Actor | null {
  const held = roles.flatMap((role, i) => (role === null ? [] : [{ role, site: sites[i] ?? "" }]));
  if (held.length === 0) return null;
  const highest = held.reduce<Role>(
    (best, m) => (ROLES.indexOf(m.role) > ROLES.indexOf(best) ? m.role : best),
    "viewer",
  );
  return {
    person_id: personId,
    role: highest,
    site_ids: held.map((m) => m.site),
    site_roles: Object.fromEntries(held.map((m) => [m.site, m.role])),
  };
}

interface Oracle {
  /** Highest role is manager or admin. */
  gate: boolean;
  admin: boolean;
  leads(site: string | null): boolean;
}

function oracleOf(actor: Actor | null): Oracle {
  return {
    gate: actor !== null && roleAtLeast(actor.role, "manager"),
    admin: actor?.role === "admin",
    leads: (site) => actor !== null && site !== null && roleAtLeast(roleAt(actor, site), "manager"),
  };
}

/** What `POST /api/automations` must answer for a valid body of this scope. */
function expectedPost(o: Oracle, site: string | null, hook: boolean): number {
  if (!o.gate) return 403;
  if (o.admin) return 201;
  if (site === null) return 403;
  if (!o.leads(site)) return 404;
  return hook ? 403 : 201;
}

/** Whether a rule of this scope exists for the person: 200 on a read, else 404. */
function sees(o: Oracle, site: string | null): boolean {
  return o.admin || site === null || o.leads(site);
}

function editable(o: Oracle, site: string | null, hook: boolean): boolean {
  return o.admin || (site !== null && o.leads(site) && !hook);
}

/** What a PATCH / DELETE of an existing rule must answer. */
function expectedWrite(o: Oracle, site: string | null, hook: boolean, ok: number): number {
  if (!o.gate) return 403;
  if (!sees(o, site)) return 404;
  return editable(o, site, hook) ? ok : 403;
}

const roleArb = fc.constantFrom<Role | null>(
  null,
  null,
  "viewer",
  "operator",
  "technician",
  "manager",
  "manager",
  "admin",
);
const peopleArb = fc.array(fc.tuple(roleArb, roleArb, roleArb), { minLength: 2, maxLength: 5 });
const rulesArb = fc.array(
  fc.record({
    site: fc.constantFrom<0 | 1 | 2 | null>(null, 0, 1, 2),
    hook: fc.boolean(),
  }),
  { minLength: 3, maxLength: 5 },
);

/** In front of the random people, so every outcome is reached on every run. */
const FIXED: Roles[] = [
  ["admin", null, null], // an administrator of the first site only
  ["manager", null, null], // a manager of the first site
  [null, "manager", "viewer"], // a manager of the second, a viewer of the third
  ["technician", "manager", null], // a technician here, a manager there
  ["operator", null, null], // never past the gate
  [null, null, null], // lost every membership
];

async function makeSite(w: AutoWorld, name: string): Promise<string> {
  const org = [...w.runtime().authority.store.scan("org")][0]?.entity_id ?? "";
  const id = ulid(w.s.clock.now());
  const res = await w.runtime().instanceOps([
    {
      entity: "site",
      entity_id: id,
      kind: "create",
      payload: {
        org_id: org,
        name,
        timezone: "UTC",
        locale: "en-US",
        currency: "USD",
        created_at: w.s.clock.now(),
        updated_at: w.s.clock.now(),
      },
    },
  ]);
  expect(res.rejected).toEqual([]);
  return id;
}

/** A person with a session and exactly these memberships (the invite's own is replaced). */
async function makePerson(
  w: AutoWorld,
  name: string,
  roles: Roles,
  sites: readonly string[],
): Promise<TestClient> {
  const invite = await inviteFor(w.admin, name, "operator", w.site);
  const client = await phone(w.s, invite.code);
  // The invite made one membership (here, as an operator): it becomes the first site's, or goes.
  const first = [...w.runtime().authority.store.scan("membership")].find(
    (m) => m.cls === "editable" && m.fields.person_id === client.person_id,
  );
  if (!first) throw new Error("no membership");
  const [atFirst] = roles;
  if (atFirst === null || atFirst === undefined) {
    await w.write("membership", "delete", {}, first.entity_id);
  } else {
    await w.write("membership", "update", { role: atFirst }, first.entity_id);
  }
  for (const [i, role] of roles.entries()) {
    if (i === 0 || role === null) continue;
    await w.write("membership", "create", {
      person_id: client.person_id,
      site_id: sites[i],
      role,
    });
  }
  return client;
}

const reached = new Map<string, number>();
const reach = (key: string): void => {
  reached.set(key, (reached.get(key) ?? 0) + 1);
};

describe("who writes which rule: the section's formula over random roles, sites and scopes (119.1, 119.17 c)", () => {
  it("every route answers exactly what roleAt says, for people with a role at some sites, none at others, and none at all", async () => {
    await fc.assert(
      fc.asyncProperty(peopleArb, rulesArb, async (random, ruleSpecs) => {
        const w = await autoWorld();
        try {
          const sites = [w.site, await makeSite(w, "Plant 2"), await makeSite(w, "Plant 3")];
          const hook = (
            await call(w.admin, "POST", "/api/admin/webhooks", {
              name: "Hook",
              url: "https://hooks.example.test/automation",
              kinds: ["work_order.created"],
            })
          ).body.webhook.id as string;
          const people: Array<{ client: TestClient; oracle: Oracle }> = [];
          for (const [i, roles] of [...FIXED, ...random].entries()) {
            const client = await makePerson(w, `Person ${i}`, roles, sites);
            people.push({ client, oracle: oracleOf(actorOf(client.person_id, roles, sites)) });
          }
          let counter = 0;
          const name = () => {
            counter += 1;
            return `Rule ${counter}`;
          };
          const validBody = (site: string | null, withHook: boolean): Json => ({
            name: name(),
            site_id: site,
            active: true,
            trigger: { kind: "event", event: "request.created" },
            conditions: {},
            actions: [
              { type: "raise_priority", priority: "high" },
              ...(withHook ? [{ type: "post_webhook", webhook_id: hook }] : []),
            ],
          });
          const insert = (site: string | null, withHook: boolean): string =>
            w.rule({
              name: name(),
              site_id: site,
              owner_id: w.admin.person_id,
              actions: [
                { type: "raise_priority", priority: "high" },
                ...(withHook ? [{ type: "post_webhook" as const, webhook_id: hook }] : []),
              ],
            });

          // create: every scope, with and without a webhook, for every person
          for (const { client, oracle } of people) {
            for (const site of [null, ...sites]) {
              for (const withHook of [false, true]) {
                const count = () => w.runtime().db.all("SELECT id FROM automation_rule").length;
                const rulesBefore = count();
                const res = await call(
                  client,
                  "POST",
                  "/api/automations",
                  validBody(site, withHook),
                );
                const want = expectedPost(oracle, site, withHook);
                expect(res.status, `POST site=${site} hook=${withHook}`).toBe(want);
                reach(`POST ${want}`);
                if (res.status === 201) {
                  expect(res.body.rule.owner_id).toBe(client.person_id);
                  w.svc().deleteRule(res.body.rule.id);
                } else {
                  // a refused call makes nothing
                  expect(count()).toBe(rulesBefore);
                }
              }
            }
          }
          expect(w.runtime().db.all("SELECT id FROM automation_rule")).toEqual([]);

          // read, change, delete, list, runs, order: the rules of the generated scopes
          const specs = ruleSpecs.map((s) => ({
            site: s.site === null ? null : (sites[s.site] ?? null),
            hook: s.hook,
          }));
          const ids = specs.map((s) => insert(s.site, s.hook));
          for (const { client, oracle } of people) {
            const list = await call(client, "GET", "/api/automations");
            if (!oracle.gate) {
              expect(list.status).toBe(403);
            } else {
              expect(list.status).toBe(200);
              const seen = (list.body.rules as Json[]).map((r) => r.id).sort();
              expect(seen).toEqual(
                ids.filter((_, i) => sees(oracle, specs[i]?.site ?? null)).sort(),
              );
              for (const r of list.body.rules as Json[]) {
                const at = ids.indexOf(r.id);
                expect(r.editable, `editable ${r.id}`).toBe(
                  editable(oracle, specs[at]?.site ?? null, specs[at]?.hook ?? false),
                );
              }
            }
            for (const [i, id] of ids.entries()) {
              const { site, hook: withHook } = specs[i] ?? { site: null, hook: false };
              const get = await call(client, "GET", `/api/automations/${id}`);
              const wantGet = !oracle.gate ? 403 : sees(oracle, site) ? 200 : 404;
              expect(get.status, `GET site=${site}`).toBe(wantGet);
              if (get.status === 200) {
                expect(get.body.rule.editable).toBe(editable(oracle, site, withHook));
              }
              const runs = await call(client, "GET", `/api/automations/${id}/runs`);
              expect(runs.status, `runs site=${site}`).toBe(wantGet);
              const patch = await call(client, "PATCH", `/api/automations/${id}`, { name: name() });
              const wantPatch = expectedWrite(oracle, site, withHook, 200);
              expect(patch.status, `PATCH site=${site} hook=${withHook}`).toBe(wantPatch);
              reach(`PATCH ${wantPatch}`);
              if (patch.status === 200) expect(patch.body.rule.owner_id).toBe(client.person_id);
              // moving a rule to another scope is judged as making one there
              for (const target of [null, ...sites]) {
                if (!oracle.gate || !sees(oracle, site) || !editable(oracle, site, withHook))
                  continue;
                const move = await call(client, "PATCH", `/api/automations/${id}`, {
                  site_id: target,
                });
                const wantMove = oracle.admin
                  ? 200
                  : target === null
                    ? 403
                    : oracle.leads(target)
                      ? 200
                      : 404;
                expect(move.status, `move ${site} → ${target}`).toBe(wantMove);
                // back to where it was, as the administrator
                await call(w.admin, "PATCH", `/api/automations/${id}`, { site_id: site });
              }
              // delete a copy of the rule (the same scope), so the next person finds the original
              const copy = insert(site, withHook);
              const del = await call(client, "DELETE", `/api/automations/${copy}`);
              const wantDel = expectedWrite(oracle, site, withHook, 204);
              expect(del.status, `DELETE site=${site} hook=${withHook}`).toBe(wantDel);
              reach(`DELETE ${wantDel}`);
              if (del.status !== 204) w.svc().deleteRule(copy);
            }
            // order: exactly the caller's editable rules, else 400; the others' positions never move
            if (oracle.gate) {
              const before = new Map(
                w
                  .runtime()
                  .db.all<{ id: string; position: number }>(
                    "SELECT id, position FROM automation_rule",
                  )
                  .map((r) => [r.id, r.position]),
              );
              const mine = ids.filter((_, i) =>
                editable(oracle, specs[i]?.site ?? null, specs[i]?.hook ?? false),
              );
              const order = await call(client, "POST", "/api/automations/order", {
                ids: [...mine].reverse(),
              });
              expect(order.status, "order").toBe(200);
              const after = new Map(
                w
                  .runtime()
                  .db.all<{ id: string; position: number }>(
                    "SELECT id, position FROM automation_rule",
                  )
                  .map((r) => [r.id, r.position]),
              );
              for (const id of before.keys()) {
                if (!mine.includes(id))
                  expect(after.get(id), "an other's position").toBe(before.get(id));
              }
              expect(mine.map((id) => before.get(id)).sort((a, b) => (a ?? 0) - (b ?? 0))).toEqual(
                mine.map((id) => after.get(id)).sort((a, b) => (a ?? 0) - (b ?? 0)),
              );
              const foreign = ids.find(
                (_, i) => !editable(oracle, specs[i]?.site ?? null, specs[i]?.hook ?? false),
              );
              if (foreign !== undefined) {
                const bad = await call(client, "POST", "/api/automations/order", {
                  ids: [...mine, foreign],
                });
                expect(bad.status, "order with a rule that is not theirs").toBe(400);
              }
            }
          }
        } finally {
          w.close();
        }
      }),
      { numRuns: 8 },
    );
    // every outcome was reached, so the oracle was not vacuous
    for (const key of [
      "POST 201",
      "POST 403",
      "POST 404",
      "PATCH 200",
      "PATCH 403",
      "PATCH 404",
      "DELETE 204",
      "DELETE 403",
      "DELETE 404",
    ]) {
      expect(reached.get(key) ?? 0, key).toBeGreaterThan(0);
    }
  }, 240_000);
});
