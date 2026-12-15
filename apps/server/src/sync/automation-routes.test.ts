// Contracts §119.18, §119.17: the automation routes over HTTP — who may call them (an operator, a
// technician and a viewer never; a manager only for the sites they lead, never an organization-wide
// rule, never a webhook action), every `invalid` code, the owner is the saver, timers dropped by an
// edit of the trigger, `order`, the run log's paging and a manager's site filter, `Try on a record`,
// the audit and the version, restore and p8 gates. The property over random roles, sites and rule
// scopes is in `automation-routes.property.test.ts`.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { AUTOMATION_MAX, ulid } from "@lkup/schema";
import { afterEach, describe, expect, it } from "vitest";
import { type AutoWorld, autoWorld, MINUTE, phone, resultOf } from "./automation-world.ts";
import { inviteFor, type TestClient } from "./testkit.ts";

const worlds: AutoWorld[] = [];
afterEach(() => {
  for (const w of worlds.splice(0)) w.close();
});

// biome-ignore lint/suspicious/noExplicitAny: a response body is read by path in the assertions
type Json = Record<string, any>;

const call = async (
  c: TestClient,
  method: string,
  path: string,
  body?: unknown,
  headers?: Record<string, string>,
): Promise<{ status: number; body: Json }> => {
  const res = await c.fetch(path, {
    method,
    body: method === "GET" || body === undefined ? undefined : JSON.stringify(body),
    headers,
  });
  const text = await res.text();
  return { status: res.status, body: text === "" ? {} : (JSON.parse(text) as Json) };
};

interface RW extends AutoWorld {
  siteB: string;
  /** A second manager of the main site. */
  manager2: TestClient;
  /** A manager of site B only. */
  managerB: TestClient;
  viewer: TestClient;
  /** Site B's machine, template, team and a technician. */
  b: { asset: string; template: string; team: string; tech: TestClient };
  partCategory: string;
}

async function site(w: AutoWorld, name: string): Promise<string> {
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

async function person(
  w: AutoWorld,
  name: string,
  role: "manager" | "technician" | "viewer",
  at: string,
) {
  return phone(w.s, (await inviteFor(w.admin, name, role, at)).code);
}

async function world(): Promise<RW> {
  const base = await autoWorld();
  worlds.push(base);
  const siteB = await site(base, "Plant B");
  const manager2 = await person(base, "Max Manager", "manager", base.site);
  const managerB = await person(base, "Bea Manager", "manager", siteB);
  const viewer = await person(base, "Vic Viewer", "viewer", base.site);
  const techB = await person(base, "Tess Tech", "technician", siteB);
  const asset = await base.write("asset", "create", { site_id: siteB, name: "Press B" });
  const template = await base.write("work_order_template", "create", {
    site_id: siteB,
    name: "Inspect B",
    title: "Inspect B",
    type: "inspection",
  });
  const team = await base.write("team", "create", {
    site_id: siteB,
    name: "Crew B",
    member_ids: [techB.person_id],
  });
  const partCategory = await base.write("category", "create", {
    name: "Bearings",
    applies_to: "part",
  });
  await base.s.runtime.followers.runNow();
  return Object.assign(base, {
    siteB,
    manager2,
    managerB,
    viewer,
    b: { asset, template, team, tech: techB },
    partCategory,
  });
}

/** A valid body for a rule of the main site; `over` replaces fields. */
const body = (w: RW, over: Json = {}): Json => ({
  name: "Route requests",
  site_id: w.site,
  active: true,
  trigger: { kind: "event", event: "request.created" },
  conditions: { asset_ids: [w.ids.line] },
  actions: [
    { type: "set_category", category_id: w.ids.category },
    { type: "notify", to: [{ category_responsible: true }], note: "Look at {number}" },
  ],
  ...over,
});

const ruleRow = (w: AutoWorld, id: string) =>
  w.runtime().db.get<Json>("SELECT * FROM automation_rule WHERE id = $id", { id });

const X = "01K00000000000000000000000";
const ROUTES: Array<[string, string]> = [
  ["GET", "/api/automations"],
  ["POST", "/api/automations"],
  ["POST", "/api/automations/order"],
  ["GET", `/api/automations/${X}`],
  ["PATCH", `/api/automations/${X}`],
  ["DELETE", `/api/automations/${X}`],
  ["GET", `/api/automations/${X}/runs`],
  ["POST", `/api/automations/${X}/try`],
];

describe("the gates (119.18)", () => {
  it("an operator, a technician and a viewer are refused on every route; nobody without a session; nothing is made", async () => {
    const w = await world();
    for (const [method, path] of ROUTES) {
      for (const [who, client] of [
        ["operator", w.operator],
        ["technician", w.tech],
        ["viewer", w.viewer],
      ] as const) {
        const res = await call(client, method, path, {});
        expect(res.status, `${method} ${path} as ${who}`).toBe(403);
        expect(res.body).toEqual({ error: "forbidden" });
      }
      const anon = await w.s.app.request(path, {
        method,
        body: method === "GET" ? undefined : "{}",
      });
      expect(anon.status, `${method} ${path} without a session`).toBe(401);
    }
    expect(w.runtime().db.all("SELECT id FROM automation_rule")).toEqual([]);
  });

  it("a person who lost every membership has no role: 403, not a window on the rules", async () => {
    const w = await world();
    const id = w.rule({ actions: [{ type: "raise_priority", priority: "high" }] });
    for (const m of [...w.runtime().authority.store.scan("membership")]) {
      if (m.cls === "editable" && m.fields.person_id === w.manager2.person_id) {
        await w.write("membership", "delete", {}, m.entity_id);
      }
    }
    for (const [method, path] of [
      ["GET", "/api/automations"],
      ["GET", `/api/automations/${id}`],
      ["POST", "/api/automations"],
    ] as const) {
      expect((await call(w.manager2, method, path, body(w))).status, path).toBe(403);
    }
  });

  it("503 while a restore is in progress; the version gate refuses an old client", async () => {
    const w = await world();
    w.runtime().restoring = true;
    expect((await call(w.admin, "GET", "/api/automations")).status).toBe(503);
    expect((await call(w.admin, "POST", "/api/automations", body(w))).status).toBe(503);
    w.runtime().restoring = false;
    expect((await call(w.admin, "GET", "/api/automations")).status).toBe(200);
    const old = await call(w.admin, "GET", "/api/automations", undefined, {
      "X-Lkup-Client": "0.1.0",
    });
    expect(old.status).toBe(426);
  });

  it("every route is in p8's ADMIN_ENDPOINTS", () => {
    const p8 = readFileSync(
      join(import.meta.dirname, "../../../../e2e/tests/pilot/p8-operator-isolation.spec.ts"),
      "utf8",
    );
    expect(ROUTES).toHaveLength(8);
    for (const [method, path] of ROUTES) {
      const target = path.includes(X)
        ? `\`${path.split(X).join(`${String.fromCharCode(36)}{X}`)}\``
        : `"${path}"`;
      const line = `["${method}", ${target}]`;
      expect(p8, line).toContain(line);
    }
  });
});

describe("who writes which rule (119.1, 119.17 c)", () => {
  it("an administrator makes any rule; the owner is the saver; position is the highest + 1", async () => {
    const w = await world();
    const a = await call(
      w.admin,
      "POST",
      "/api/automations",
      body(w, { site_id: null, conditions: {} }),
    );
    expect(a.status).toBe(201);
    expect(a.body.rule).toMatchObject({
      name: "Route requests",
      site_id: null,
      position: 1,
      owner_id: w.admin.person_id,
      owner_name: expect.any(String),
      owner_ok: true,
      editable: true,
      watching: 0,
      active: true,
      created_by: w.admin.person_id,
    });
    const b = await call(
      w.admin,
      "POST",
      "/api/automations",
      body(w, { name: "Second", site_id: w.siteB, conditions: {} }),
    );
    expect(b.status).toBe(201);
    expect(b.body.rule).toMatchObject({ position: 2, site_id: w.siteB });
  });

  it("a manager makes a rule of a site they lead, as its owner; a PATCH by another makes that one the owner", async () => {
    const w = await world();
    const made = await call(w.manager, "POST", "/api/automations", body(w));
    expect(made.status).toBe(201);
    const id = made.body.rule.id as string;
    expect(made.body.rule).toMatchObject({ owner_id: w.manager.person_id, editable: true });
    const patched = await call(w.manager2, "PATCH", `/api/automations/${id}`, { name: "Renamed" });
    expect(patched.status).toBe(200);
    expect(patched.body.rule).toMatchObject({ name: "Renamed", owner_id: w.manager2.person_id });
    const row = ruleRow(w, id);
    expect(row?.created_by).toBe(w.manager.person_id);
    // the admin saves it again: the admin owns it now, and it is no longer a manager's concern only
    const admin = await call(w.admin, "PATCH", `/api/automations/${id}`, { active: false });
    expect(admin.body.rule).toMatchObject({ owner_id: w.admin.person_id, active: false });
  });

  it("switching on clears the pause and the failures, sets active_since and makes the switcher the owner", async () => {
    const w = await world();
    const id = w.rule({
      active: false,
      owner_id: w.manager.person_id,
      actions: [{ type: "raise_priority", priority: "high" }],
    });
    w.runtime().db.run(
      "UPDATE automation_rule SET paused_reason = 'failing', paused_at = 5, failures = 5, active_since = 7 WHERE id = $id",
      { id },
    );
    w.s.clock.advance(5 * MINUTE);
    const res = await call(w.manager2, "PATCH", `/api/automations/${id}`, { active: true });
    expect(res.status).toBe(200);
    const row = ruleRow(w, id);
    expect(row).toMatchObject({
      active: 1,
      paused_reason: null,
      paused_at: null,
      failures: 0,
      owner_id: w.manager2.person_id,
      active_since: w.s.clock.now(),
    });
  });

  it("a manager cannot make an organization-wide rule, nor a rule that posts to a webhook (403); a site they do not lead is not found (404)", async () => {
    const w = await world();
    const org = await call(
      w.manager,
      "POST",
      "/api/automations",
      body(w, { site_id: null, conditions: {} }),
    );
    expect(org.status).toBe(403);
    expect(org.body).toEqual({ error: "forbidden", reason: "org_wide_admin_only" });
    const hook = await webhook(w);
    const withHook = await call(
      w.manager,
      "POST",
      "/api/automations",
      body(w, {
        conditions: {},
        actions: [{ type: "post_webhook", webhook_id: hook }],
      }),
    );
    expect(withHook.status).toBe(403);
    expect(withHook.body).toEqual({ error: "forbidden", reason: "webhook_admin_only" });
    const other = await call(
      w.manager,
      "POST",
      "/api/automations",
      body(w, { site_id: w.siteB, conditions: {} }),
    );
    expect(other.status).toBe(404);
    const unknown = await call(
      w.manager,
      "POST",
      "/api/automations",
      body(w, { site_id: ulid(), conditions: {} }),
    );
    expect(unknown.status).toBe(404);
    // the administrator can do all three
    expect(
      (
        await call(
          w.admin,
          "POST",
          "/api/automations",
          body(w, { conditions: {}, actions: [{ type: "post_webhook", webhook_id: hook }] }),
        )
      ).status,
    ).toBe(201);
    expect(w.runtime().db.all("SELECT id FROM automation_rule")).toHaveLength(1);
  });

  it("a manager cannot change, delete or reorder an administrator's organization-wide rule or one that posts to a webhook (403), though they see it", async () => {
    const w = await world();
    const hook = await webhook(w);
    const org = (
      await call(
        w.admin,
        "POST",
        "/api/automations",
        body(w, { name: "Org", site_id: null, conditions: {} }),
      )
    ).body.rule.id as string;
    const hooked = (
      await call(
        w.admin,
        "POST",
        "/api/automations",
        body(w, {
          name: "Hooked",
          conditions: {},
          actions: [{ type: "post_webhook", webhook_id: hook }],
        }),
      )
    ).body.rule.id as string;
    const own = (
      await call(w.manager, "POST", "/api/automations", body(w, { name: "Own", conditions: {} }))
    ).body.rule.id as string;
    const list = await call(w.manager, "GET", "/api/automations");
    expect(list.status).toBe(200);
    const seen = Object.fromEntries((list.body.rules as Json[]).map((r) => [r.name, r.editable]));
    expect(seen).toEqual({ Org: false, Hooked: false, Own: true });
    for (const id of [org, hooked]) {
      expect((await call(w.manager, "GET", `/api/automations/${id}`)).body.rule.editable).toBe(
        false,
      );
      expect(
        (await call(w.manager, "PATCH", `/api/automations/${id}`, { name: "Hijacked" })).status,
      ).toBe(403);
      expect(
        (await call(w.manager, "PATCH", `/api/automations/${id}`, { active: false })).status,
      ).toBe(403);
      expect((await call(w.manager, "DELETE", `/api/automations/${id}`)).status).toBe(403);
      expect(ruleRow(w, id)).toMatchObject({ active: 1 });
    }
    expect(ruleRow(w, org)?.name).toBe("Org");
    // a PATCH of their own rule that would add a webhook, or move it org-wide, is refused too
    expect(
      (
        await call(w.manager, "PATCH", `/api/automations/${own}`, {
          actions: [{ type: "post_webhook", webhook_id: hook }],
        })
      ).status,
    ).toBe(403);
    expect(
      (await call(w.manager, "PATCH", `/api/automations/${own}`, { site_id: null })).status,
    ).toBe(403);
    expect(
      (await call(w.manager, "PATCH", `/api/automations/${own}`, { site_id: w.siteB })).status,
    ).toBe(404);
    // order: the manager's list is their editable rules only
    const order = await call(w.manager, "POST", "/api/automations/order", { ids: [own] });
    expect(order.status).toBe(200);
    expect(
      (await call(w.manager, "POST", "/api/automations/order", { ids: [own, org] })).status,
    ).toBe(400);
  });

  it("a manager of another site finds nothing of a rule of this site: 404 on every route, and the list leaves it out", async () => {
    const w = await world();
    const id = w.rule({ actions: [{ type: "raise_priority", priority: "high" }] });
    const org = w.rule({
      name: "Org",
      site_id: null,
      owner_id: w.admin.person_id,
      actions: [{ type: "raise_priority", priority: "high" }],
    });
    for (const [method, path] of [
      ["GET", `/api/automations/${id}`],
      ["PATCH", `/api/automations/${id}`],
      ["DELETE", `/api/automations/${id}`],
      ["GET", `/api/automations/${id}/runs`],
      ["POST", `/api/automations/${id}/try`],
    ] as const) {
      const res = await call(w.managerB, method, path, { entity: "request", id: ulid() });
      expect(res.status, `${method} ${path}`).toBe(404);
      expect(res.body).toEqual({ error: "not_found" });
    }
    const list = await call(w.managerB, "GET", "/api/automations");
    expect((list.body.rules as Json[]).map((r) => r.id)).toEqual([org]);
    expect(ruleRow(w, id)).toBeTruthy();
  });

  it("a manager cannot save a rule that assigns or tells people, or names things, across sites they do not manage", async () => {
    const w = await world();
    const create = (over: Json, caller: TestClient = w.manager) =>
      call(caller, "POST", "/api/automations", body(w, { conditions: {}, ...over }));
    // assign / assign_to: a technician of site B is not at this site
    const wo = { kind: "event", event: "work_order.created" };
    let res = await create({
      trigger: wo,
      actions: [{ type: "assign", to: { person_id: w.b.tech.person_id } }],
    });
    expect(res.body.errors).toEqual([{ path: "actions.0.to", code: "person_not_at_site" }]);
    res = await create({
      trigger: { kind: "event", event: "downtime.started" },
      actions: [
        {
          type: "create_work_order",
          template_id: w.ids.template,
          assign_to: { person_id: w.b.tech.person_id },
        },
      ],
    });
    expect(res.body.errors).toEqual([{ path: "actions.0.assign_to", code: "person_not_at_site" }]);
    // a viewer cannot be assigned work here either
    res = await create({
      trigger: wo,
      actions: [{ type: "assign", to: { person_id: w.viewer.person_id } }],
    });
    expect(res.body.errors).toEqual([{ path: "actions.0.to", code: "person_not_at_site" }]);
    // notify: a person, a team or a template of site B
    res = await create({
      actions: [{ type: "notify", to: [{ person_id: w.b.tech.person_id }], note: null }],
    });
    expect(res.body.errors).toEqual([{ path: "actions.0.to.0", code: "person_not_at_site" }]);
    res = await create({ actions: [{ type: "notify", to: [{ team_id: w.b.team }], note: null }] });
    expect(res.body.errors).toEqual([{ path: "actions.0.to.0", code: "team_unknown" }]);
    res = await create({ trigger: wo, actions: [{ type: "set_team", team_id: w.b.team }] });
    expect(res.body.errors).toEqual([{ path: "actions.0.team_id", code: "team_unknown" }]);
    res = await create({
      trigger: { kind: "event", event: "downtime.started" },
      actions: [{ type: "create_work_order", template_id: w.b.template, assign_to: null }],
    });
    expect(res.body.errors).toEqual([
      { path: "actions.0.template_id", code: "template_out_of_scope" },
    ]);
    // conditions: a machine of site B
    res = await create({ conditions: { asset_ids: [w.b.asset] } });
    expect(res.body.errors).toEqual([{ path: "conditions.asset_ids", code: "asset_unknown" }]);
    // the same rule in site B's own scope is fine for its manager
    res = await create(
      {
        site_id: w.siteB,
        trigger: wo,
        actions: [{ type: "assign", to: { person_id: w.b.tech.person_id } }],
      },
      w.managerB,
    );
    expect(res.status).toBe(201);
    // an organization-wide template and team are in scope for a site's rule
    const orgTeam = await w.write("team", "create", {
      name: "All sites",
      member_ids: [w.tech.person_id],
    });
    const orgTemplate = await w.write("work_order_template", "create", {
      name: "Org template",
      title: "Org",
    });
    res = await create({
      name: "Org things",
      trigger: wo,
      actions: [{ type: "set_team", team_id: orgTeam }],
    });
    expect(res.status).toBe(201);
    res = await create({
      name: "Org template rule",
      trigger: { kind: "event", event: "downtime.started" },
      actions: [{ type: "create_work_order", template_id: orgTemplate, assign_to: null }],
    });
    expect(res.status).toBe(201);
  });
});

/** A webhook made through the admin route (a harmless URL; nothing is delivered in these tests). */
async function webhook(w: RW, over: Json = {}): Promise<string> {
  const res = await call(w.admin, "POST", "/api/admin/webhooks", {
    name: `Hook ${ulid().slice(-6)}`,
    url: "https://hooks.example.test/automation",
    kinds: ["work_order.created"],
    ...over,
  });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body.webhook.id as string;
}

describe("every invalid code (119.18)", () => {
  let count = 0;
  const nextName = (): string => {
    count += 1;
    return `Rule ${count}`;
  };
  const errorsOf = async (w: RW, over: Json, caller: TestClient = w.admin) => {
    const res = await call(
      caller,
      "POST",
      "/api/automations",
      body(w, { conditions: {}, name: nextName(), ...over }),
    );
    expect(res.status, JSON.stringify(res.body)).toBe(400);
    expect(res.body.error).toBe("invalid");
    return res.body.errors as Array<{ path: string; code: string }>;
  };
  const wo = { kind: "event", event: "work_order.created" };
  const stop = { kind: "event", event: "downtime.started" };
  const notify = (to: Json[] = [{ role: "site_managers" }], note: string | null = null) => ({
    type: "notify",
    to,
    note,
  });

  it("the name, the site, the trigger and the waits", async () => {
    const w = await world();
    expect(await errorsOf(w, { name: "   " })).toEqual([{ path: "name", code: "name_required" }]);
    expect(await errorsOf(w, { name: "x".repeat(81) })).toEqual([
      { path: "name", code: "name_too_long" },
    ]);
    expect(await errorsOf(w, { site_id: ulid() })).toEqual([
      { path: "site_id", code: "site_unknown" },
    ]);
    expect(await errorsOf(w, { trigger: { kind: "event", event: "request.accepted" } })).toEqual([
      { path: "trigger.event", code: "trigger_unknown" },
    ]);
    expect(await errorsOf(w, { trigger: { kind: "sometimes" } })).toEqual([
      { path: "trigger.kind", code: "trigger_unknown" },
    ]);
    const waiting = (over: Json) => ({
      trigger: {
        kind: "wait",
        wait: "request.new",
        after_min: 30,
        repeat_min: null,
        repeat_max: 0,
        ...over,
      },
    });
    expect(await errorsOf(w, waiting({ after_min: 4 }))).toEqual([
      { path: "trigger.after_min", code: "after_out_of_range" },
    ]);
    expect(await errorsOf(w, waiting({ after_min: 43_201 }))).toEqual([
      { path: "trigger.after_min", code: "after_out_of_range" },
    ]);
    expect(await errorsOf(w, waiting({ repeat_min: 4, repeat_max: 1 }))).toEqual([
      { path: "trigger.repeat_min", code: "repeat_out_of_range" },
    ]);
    expect(await errorsOf(w, waiting({ repeat_min: 5, repeat_max: 0 }))).toEqual([
      { path: "trigger.repeat_max", code: "repeat_out_of_range" },
    ]);
    expect(await errorsOf(w, waiting({ repeat_min: 5, repeat_max: 11 }))).toEqual([
      { path: "trigger.repeat_max", code: "repeat_out_of_range" },
    ]);
    expect(await errorsOf(w, waiting({ repeat_min: null, repeat_max: 2 }))).toEqual([
      { path: "trigger.repeat_max", code: "repeat_out_of_range" },
    ]);
    // a body that is not a rule at all
    const shape = await call(w.admin, "POST", "/api/automations", { name: "x" });
    expect(shape.status).toBe(400);
    expect((shape.body.errors as Json[]).every((e) => typeof e.code === "string")).toBe(true);
  });

  it("the name is unique in the site in any case; another site may reuse it", async () => {
    const w = await world();
    w.rule({ name: "Route Requests", actions: [{ type: "raise_priority", priority: "high" }] });
    expect(await errorsOf(w, { name: "route requests" })).toEqual([
      { path: "name", code: "name_taken" },
    ]);
    expect(await errorsOf(w, { name: "  ROUTE REQUESTS  " })).toEqual([
      { path: "name", code: "name_taken" },
    ]);
    const other = await call(
      w.admin,
      "POST",
      "/api/automations",
      body(w, { name: "route requests", site_id: w.siteB, conditions: {} }),
    );
    expect(other.status).toBe(201);
    // renaming a rule to its own name in another case is not a clash with itself
    const own = other.body.rule.id as string;
    expect(
      (await call(w.admin, "PATCH", `/api/automations/${own}`, { name: "ROUTE requests" })).status,
    ).toBe(200);
  });

  it("the conditions: those a trigger does not allow, too many ids, assets, categories and shifts", async () => {
    const w = await world();
    expect(await errorsOf(w, { conditions: { wo_types: ["corrective"] } })).toEqual([
      { path: "conditions.wo_types", code: "condition_not_for_trigger" },
    ]);
    expect(await errorsOf(w, { conditions: { statuses: ["done"] } })).toEqual([
      { path: "conditions.statuses", code: "condition_not_for_trigger" },
    ]);
    expect(
      await errorsOf(w, {
        conditions: { asset_ids: Array.from({ length: 21 }, () => w.ids.line) },
      }),
    ).toEqual([{ path: "conditions.asset_ids", code: "too_many_ids" }]);
    expect(await errorsOf(w, { conditions: { asset_ids: [ulid()] } })).toEqual([
      { path: "conditions.asset_ids", code: "asset_unknown" },
    ]);
    expect(await errorsOf(w, { conditions: { category_ids: [ulid()] } })).toEqual([
      { path: "conditions.category_ids", code: "category_unknown" },
    ]);
    // a part's category for a request, a work-order category for a part
    expect(await errorsOf(w, { conditions: { category_ids: [w.partCategory] } })).toEqual([
      { path: "conditions.category_ids", code: "category_unknown" },
    ]);
    expect(
      await errorsOf(w, {
        trigger: { kind: "event", event: "part.below_min" },
        conditions: { category_ids: [w.ids.category] },
        actions: [notify()],
      }),
    ).toEqual([{ path: "conditions.category_ids", code: "category_unknown" }]);
    expect(await errorsOf(w, { site_id: null, conditions: { shift_id: w.ids.shift } })).toEqual([
      { path: "conditions.shift_id", code: "shift_needs_site" },
    ]);
    expect(await errorsOf(w, { conditions: { shift_id: ulid() } })).toEqual([
      { path: "conditions.shift_id", code: "shift_unknown" },
    ]);
    expect(await errorsOf(w, { site_id: w.siteB, conditions: { shift_id: w.ids.shift } })).toEqual([
      { path: "conditions.shift_id", code: "shift_unknown" },
    ]);
    // empty lists and a null shift are absent
    const ok = await call(
      w.admin,
      "POST",
      "/api/automations",
      body(w, { conditions: { asset_ids: [], shift_id: null, priorities: [] } }),
    );
    expect(ok.status).toBe(201);
    expect(ok.body.rule.conditions).toEqual({});
  });

  it("the actions: none, too many, not for the trigger, twice, people, teams, templates, due, recipients, the note and the webhook", async () => {
    const w = await world();
    expect(await errorsOf(w, { actions: [] })).toEqual([
      { path: "actions", code: "actions_empty" },
    ]);
    expect(await errorsOf(w, { actions: Array.from({ length: 6 }, () => notify()) })).toEqual([
      { path: "actions", code: "too_many_actions" },
    ]);
    expect(await errorsOf(w, { actions: [{ type: "set_due", minutes: 30 }] })).toEqual([
      { path: "actions.0", code: "action_not_for_trigger" },
    ]);
    expect(await errorsOf(w, { actions: [{ type: "explode" }] })).toEqual([
      { path: "actions.0.type", code: "action_not_for_trigger" },
    ]);
    expect(
      await errorsOf(w, {
        actions: [
          { type: "raise_priority", priority: "high" },
          { type: "raise_priority", priority: "critical" },
        ],
      }),
    ).toEqual([{ path: "actions.1", code: "duplicate_action" }]);
    // notify twice is allowed
    expect(
      (
        await call(
          w.admin,
          "POST",
          "/api/automations",
          body(w, { conditions: {}, actions: [notify(), notify([{ assignee: true }])] }),
        )
      ).status,
    ).toBe(201);
    expect(await errorsOf(w, { trigger: wo, actions: [{ type: "set_due", minutes: 14 }] })).toEqual(
      [{ path: "actions.0.minutes", code: "due_out_of_range" }],
    );
    expect(
      await errorsOf(w, { trigger: wo, actions: [{ type: "set_due", minutes: 43_201 }] }),
    ).toEqual([{ path: "actions.0.minutes", code: "due_out_of_range" }]);
    expect(
      await errorsOf(w, { trigger: wo, actions: [{ type: "assign", to: { person_id: ulid() } }] }),
    ).toEqual([{ path: "actions.0.to", code: "person_not_at_site" }]);
    expect(
      await errorsOf(w, { trigger: wo, actions: [{ type: "set_team", team_id: ulid() }] }),
    ).toEqual([{ path: "actions.0.team_id", code: "team_unknown" }]);
    expect(
      await errorsOf(w, { actions: [{ type: "set_category", category_id: w.partCategory }] }),
    ).toEqual([{ path: "actions.0.category_id", code: "category_unknown" }]);
    expect(
      await errorsOf(w, {
        trigger: stop,
        actions: [{ type: "create_work_order", template_id: ulid(), assign_to: null }],
      }),
    ).toEqual([{ path: "actions.0.template_id", code: "template_out_of_scope" }]);
    expect(await errorsOf(w, { actions: [notify([])] })).toEqual([
      { path: "actions.0.to", code: "recipients_empty" },
    ]);
    expect(
      await errorsOf(w, {
        actions: [notify(Array.from({ length: 11 }, () => ({ role: "site_managers" })))],
      }),
    ).toEqual([{ path: "actions.0.to", code: "too_many_recipients" }]);
    expect(
      await errorsOf(w, { actions: [notify([{ role: "site_managers" }], "x".repeat(201))] }),
    ).toEqual([{ path: "actions.0.note", code: "note_too_long" }]);
    expect(
      await errorsOf(w, { actions: [notify([{ role: "site_managers" }], "Hello {name}")] }),
    ).toEqual([{ path: "actions.0.note", code: "note_placeholder" }]);
    const ok = await call(
      w.admin,
      "POST",
      "/api/automations",
      body(w, {
        conditions: {},
        name: "Notes",
        actions: [
          notify([{ role: "site_managers" }], "{number} {title} {asset} {site} {minutes} {rule}"),
        ],
      }),
    );
    expect(ok.status).toBe(201);
    expect(await errorsOf(w, { actions: [{ type: "post_webhook", webhook_id: ulid() }] })).toEqual([
      { path: "actions.0.webhook_id", code: "webhook_unknown" },
    ]);
    // a webhook of another site could never fire for this rule
    const hookB = await webhook(w, { site_id: w.siteB });
    expect(await errorsOf(w, { actions: [{ type: "post_webhook", webhook_id: hookB }] })).toEqual([
      { path: "actions.0.webhook_id", code: "webhook_unknown" },
    ]);
    const hookAll = await webhook(w);
    expect(
      (
        await call(
          w.admin,
          "POST",
          "/api/automations",
          body(w, {
            name: "Hooked",
            conditions: {},
            actions: [{ type: "post_webhook", webhook_id: hookAll }],
          }),
        )
      ).status,
    ).toBe(201);
  });

  it("the 51st rule of a scope is refused too_many (409) naming the scope, before anything is judged; another scope still has room, and one manager cannot use up the others' share (review I)", async () => {
    const w = await world();
    const fill = (site: string | null) => {
      for (let i = 0; i < AUTOMATION_MAX; i++) {
        w.rule({
          name: `Rule ${i}`,
          site_id: site,
          owner_id: site === null ? w.admin.person_id : w.manager.person_id,
          actions: [{ type: "raise_priority", priority: "high" }],
        });
      }
    };
    fill(w.site);
    // the main site is full: its 51st is refused, whoever asks, and the answer says which scope
    for (const who of [w.admin, w.manager]) {
      const res = await call(
        who,
        "POST",
        "/api/automations",
        body(w, { name: "One more", conditions: {} }),
      );
      expect(res.status).toBe(409);
      expect(res.body).toEqual({
        error: "too_many",
        max: AUTOMATION_MAX,
        scope: "site",
        site_id: w.site,
      });
    }
    expect(w.runtime().db.all("SELECT id FROM automation_rule")).toHaveLength(AUTOMATION_MAX);
    // the other site and the organization still have their own fifty
    const other = await call(
      w.managerB,
      "POST",
      "/api/automations",
      body(w, {
        name: "Mine",
        site_id: w.siteB,
        conditions: {},
        actions: [{ type: "raise_priority", priority: "high" }],
      }),
    );
    expect(other.status).toBe(201);
    const org = await call(
      w.admin,
      "POST",
      "/api/automations",
      body(w, {
        name: "Everywhere",
        site_id: null,
        conditions: {},
        actions: [{ type: "raise_priority", priority: "high" }],
      }),
    );
    expect(org.status).toBe(201);
    // fill the organization-wide share: the 51st there is refused, and names it
    for (let i = 1; i < AUTOMATION_MAX; i++) {
      w.rule({
        name: `Org ${i}`,
        site_id: null,
        owner_id: w.admin.person_id,
        actions: [{ type: "raise_priority", priority: "high" }],
      });
    }
    const full = await call(
      w.admin,
      "POST",
      "/api/automations",
      body(w, {
        name: "Org one more",
        site_id: null,
        conditions: {},
        actions: [{ type: "raise_priority", priority: "high" }],
      }),
    );
    expect(full.status).toBe(409);
    expect(full.body).toEqual({
      error: "too_many",
      max: AUTOMATION_MAX,
      scope: "org",
      site_id: null,
    });
    // moving a rule into a full scope is refused the same way; into one with room it is not
    const id = other.body.rule.id as string;
    const moved = await call(w.admin, "PATCH", `/api/automations/${id}`, { site_id: w.site });
    expect(moved.status).toBe(409);
    expect(moved.body).toMatchObject({ error: "too_many", scope: "site", site_id: w.site });
    expect(ruleRow(w, id)?.site_id).toBe(w.siteB);
    const stays = await call(w.admin, "PATCH", `/api/automations/${id}`, { name: "Renamed" });
    expect(stays.status).toBe(200);
  });
});

describe("what an edit does to a rule's timers (119.1)", () => {
  const waitRule = (w: RW) =>
    w.rule({
      name: "Waits",
      wait: "request.new",
      after_min: 30,
      active_since: 1,
      actions: [{ type: "notify", to: [{ role: "site_managers" }], note: null }],
    });

  async function armed(w: RW): Promise<string> {
    const id = waitRule(w);
    w.s.clock.advance(MINUTE);
    await w.operator.node.localWrite({
      entity: "request",
      kind: "create",
      payload: {
        site_id: w.site,
        title: "Waiting",
        asset_id: w.ids.child,
        reporter_id: w.operator.person_id,
      },
    });
    await w.operator.sync();
    await w.settle();
    expect(w.timers(id)).toHaveLength(1);
    return id;
  }

  it("a change of the trigger, the minutes, the conditions or the site deletes the timers and restarts 'from now on'; a change of name, actions or position keeps them", async () => {
    const w = await world();
    const id = await armed(w);
    const since = ruleRow(w, id)?.active_since as number;
    w.s.clock.advance(MINUTE);
    const keep = await call(w.admin, "PATCH", `/api/automations/${id}`, {
      name: "Waits, renamed",
      actions: [{ type: "notify", to: [{ role: "site_managers" }], note: "now what" }],
    });
    expect(keep.status).toBe(200);
    expect(w.timers(id)).toHaveLength(1);
    expect(ruleRow(w, id)?.active_since).toBe(since);
    expect(keep.body.rule.watching).toBe(1);
    // the same trigger and conditions said again change nothing
    w.s.clock.advance(MINUTE);
    const same = await call(w.admin, "PATCH", `/api/automations/${id}`, {
      trigger: {
        kind: "wait",
        wait: "request.new",
        after_min: 30,
        repeat_min: null,
        repeat_max: 0,
      },
      conditions: { asset_ids: [] },
    });
    expect(same.status).toBe(200);
    expect(w.timers(id)).toHaveLength(1);
    expect(ruleRow(w, id)?.active_since).toBe(since);
    // each in a world of its own: the timers go and active_since moves to now
    for (const change of [
      {
        trigger: {
          kind: "wait",
          wait: "request.new",
          after_min: 45,
          repeat_min: null,
          repeat_max: 0,
        },
      },
      {
        trigger: {
          kind: "wait",
          wait: "work_order.on_hold",
          after_min: 30,
          repeat_min: null,
          repeat_max: 0,
        },
        actions: [{ type: "notify", to: [{ role: "site_managers" }], note: null }],
      },
      { conditions: { priorities: ["high"] } },
      { site_id: "SITE_B" },
    ] as Json[]) {
      const w2 = await world();
      const id2 = await armed(w2);
      w2.s.clock.advance(MINUTE);
      const patch = change.site_id === "SITE_B" ? { site_id: w2.siteB } : change;
      const res = await call(w2.admin, "PATCH", `/api/automations/${id2}`, patch);
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(w2.timers(id2)).toEqual([]);
      expect(ruleRow(w2, id2)?.active_since).toBe(w2.s.clock.now());
    }
  });

  it("switching off deletes the timers; switching on starts again", async () => {
    const w = await world();
    const id = await armed(w);
    const off = await call(w.admin, "PATCH", `/api/automations/${id}`, { active: false });
    expect(off.status).toBe(200);
    expect(w.timers(id)).toEqual([]);
    expect(off.body.rule).toMatchObject({ active: false, watching: 0 });
    w.s.clock.advance(MINUTE);
    const on = await call(w.manager, "PATCH", `/api/automations/${id}`, { active: true });
    expect(on.body.rule).toMatchObject({ active: true, owner_id: w.manager.person_id });
    expect(ruleRow(w, id)?.active_since).toBe(w.s.clock.now());
  });

  it("deleting a rule deletes its runs and timers; the audit names it", async () => {
    const w = await world();
    const id = await armed(w);
    w.runtime().db.run(
      `INSERT INTO automation_run (id, rule_id, rule_name, trigger, source, step, entity, entity_id, plan, status, created_at)
       VALUES ($id, $rule, 'Waits', 'request.new', 'src', 0, 'request', $rec, '[]', 'done', 1)`,
      { id: ulid(), rule: id, rec: ulid() },
    );
    const res = await call(w.manager, "DELETE", `/api/automations/${id}`);
    expect(res.status).toBe(204);
    expect(ruleRow(w, id)).toBeUndefined();
    expect(w.timers(id)).toEqual([]);
    expect(w.runs(id)).toEqual([]);
    const audit = w
      .runtime()
      .listAudit()
      .find((e) => e.what === "automation_deleted");
    expect(audit?.who).toBe(w.manager.person_id);
    expect(audit?.detail).toEqual({ rule_id: id, name: "Waits" });
    expect((await call(w.manager, "DELETE", `/api/automations/${id}`)).status).toBe(404);
  });
});

describe("order, the audit and the list (119.18, 119.17 e)", () => {
  it("order gives the caller's rules the positions they held, in the new order; the others keep theirs", async () => {
    const w = await world();
    const mk = (name: string, site: string | null, owner: TestClient, position: number) =>
      w.rule({
        name,
        site_id: site,
        owner_id: owner.person_id,
        position,
        actions: [{ type: "raise_priority", priority: "high" }],
      });
    const a = mk("A", w.site, w.manager, 1);
    const orgRule = mk("Org", null, w.admin, 2);
    const b = mk("B", w.site, w.manager, 3);
    const c = mk("C", w.site, w.manager, 4);
    const res = await call(w.manager, "POST", "/api/automations/order", { ids: [c, a, b] });
    expect(res.status).toBe(200);
    const positions = Object.fromEntries(
      (res.body.rules as Json[]).map((r) => [r.name, r.position]),
    );
    // the manager's positions were 1, 3, 4; the org-wide rule keeps 2
    expect(positions).toEqual({ C: 1, A: 3, B: 4, Org: 2 });
    expect((res.body.rules as Json[]).map((r) => r.name)).toEqual(["C", "Org", "A", "B"]);
    // ids must be exactly the caller's editable rules
    for (const bad of [[a, b], [a, b, c, a], [a, b, c, orgRule], [a, b, "nope"], "a"]) {
      const refused = await call(w.manager, "POST", "/api/automations/order", { ids: bad });
      expect(refused.status, JSON.stringify(bad)).toBe(400);
      expect(refused.body.errors).toEqual([{ path: "ids", code: "shape" }]);
    }
    const audit = w
      .runtime()
      .listAudit()
      .filter((e) => e.what === "automation_reordered");
    expect(audit).toHaveLength(1);
    expect(audit[0]?.detail).toEqual({ n: 3 });
    // an administrator reorders all four
    const all = await call(w.admin, "POST", "/api/automations/order", { ids: [orgRule, a, b, c] });
    expect((all.body.rules as Json[]).map((r) => r.name)).toEqual(["Org", "A", "B", "C"]);
  });

  it("the audit: created (the trigger, conditions and actions as saved), updated (what changed, before → after, and a change of owner; switching on and off too), deleted — with the person, the device and no secrets", async () => {
    const w = await world();
    const made = await call(w.manager, "POST", "/api/automations", body(w, { conditions: {} }));
    const id = made.body.rule.id as string;
    const saved = ruleRow(w, id) as Json;
    await call(w.manager, "PATCH", `/api/automations/${id}`, { name: "New name", active: false });
    await call(w.manager, "PATCH", `/api/automations/${id}`, {
      conditions: { priorities: ["high"] },
    });
    await call(w.manager, "PATCH", `/api/automations/${id}`, { active: true });
    // an administrator changes the actions of the manager's rule: it is theirs from now on
    await call(w.admin, "PATCH", `/api/automations/${id}`, {
      actions: [{ type: "raise_priority", priority: "critical" }],
    });
    await call(w.admin, "DELETE", `/api/automations/${id}`);
    const lines = w
      .runtime()
      .listAudit()
      .filter((e) => e.what.startsWith("automation_"))
      .reverse();
    expect(lines.map((e) => e.what)).toEqual([
      "automation_created",
      "automation_updated",
      "automation_updated",
      "automation_updated",
      "automation_updated",
      "automation_deleted",
    ]);
    expect(
      lines.slice(0, 4).every((e) => e.who === w.manager.person_id || e.who === w.admin.person_id),
    ).toBe(true);
    // what the rule was made to do, as saved: ids and the rule's own words, nothing else
    expect(lines[0]?.detail).toEqual({
      rule_id: id,
      name: "Route requests",
      site_id: w.site,
      trigger: { kind: "event", event: "request.created" },
      conditions: JSON.parse(saved.conditions),
      actions: JSON.parse(saved.actions),
    });
    expect((lines[0]?.detail as Json | undefined)?.actions).toEqual([
      { type: "set_category", category_id: w.ids.category },
      { type: "notify", to: [{ category_responsible: true }], note: "Look at {number}" },
    ]);
    const [rename, conditions, on, actions] = lines.slice(1, 5).map((e) => e.detail as Json);
    expect(rename).toEqual({
      rule_id: id,
      name: "New name",
      fields: ["name", "active"],
      changes: { name: ["Route requests", "New name"], active: [true, false] },
    });
    expect(conditions).toMatchObject({
      fields: ["conditions"],
      changes: { conditions: [{}, { priorities: ["high"] }] },
    });
    expect(on).toMatchObject({ fields: ["active"], changes: { active: [false, true] } });
    expect(on).not.toHaveProperty("owner"); // the same person saved it
    // the administrator became the owner by saving it: from → to
    expect(actions).toMatchObject({
      fields: ["actions"],
      changes: {
        actions: [JSON.parse(saved.actions), [{ type: "raise_priority", priority: "critical" }]],
      },
      owner: [w.manager.person_id, w.admin.person_id],
    });
    expect(lines[5]?.who).toBe(w.admin.person_id);
  });

  it("switching on a rule that switched itself off says so in the audit: the pause cleared", async () => {
    const w = await world();
    const id = w.rule({
      name: "Paused one",
      active: false,
      actions: [{ type: "raise_priority", priority: "high" }],
    });
    w.runtime().db.run(
      "UPDATE automation_rule SET paused_reason = 'flood', paused_at = 5, failures = 2 WHERE id = $id",
      { id },
    );
    await call(w.manager, "PATCH", `/api/automations/${id}`, { active: true });
    const line = w
      .runtime()
      .listAudit()
      .find((e) => e.what === "automation_updated");
    expect(line?.detail).toMatchObject({
      fields: ["active", "paused_reason"],
      changes: { active: [false, true], paused_reason: ["flood", null] },
    });
  });

  it("the list: the reader's status, the owner's name, owner_ok false once the owner lost the site, watching", async () => {
    const w = await world();
    const id = w.rule({
      owner_id: w.manager2.person_id,
      actions: [{ type: "raise_priority", priority: "high" }],
    });
    let list = await call(w.admin, "GET", "/api/automations");
    expect(list.body.reader).toMatchObject({ lag: 0, last_error: null });
    expect(list.body.rules[0]).toMatchObject({ id, owner_name: "Max Manager", owner_ok: true });
    for (const m of [...w.runtime().authority.store.scan("membership")]) {
      if (m.cls === "editable" && m.fields.person_id === w.manager2.person_id) {
        await w.write("membership", "update", { role: "technician" }, m.entity_id);
      }
    }
    list = await call(w.admin, "GET", "/api/automations");
    expect(list.body.rules[0]).toMatchObject({ id, owner_ok: false });
  });
});

describe("the run log (119.15, 119.18)", () => {
  function insertRun(w: RW, ruleId: string, n: number, over: Json = {}): string {
    const id = ulid(w.s.clock.now() + n);
    w.runtime().db.run(
      `INSERT INTO automation_run (id, rule_id, rule_name, trigger, source, step, entity, entity_id, site_id, plan, results, status, created_at, finished_at)
       VALUES ($id, $rule, 'R', 'request.created', $src, 0, 'request', $rec, $site, '[]', '[]', $status, $at, $at)`,
      {
        id,
        rule: ruleId,
        src: `src-${n}`,
        rec: ulid(),
        site: w.site,
        status: "done",
        at: 1000 + n,
        ...over,
      },
    );
    return id;
  }

  it("newest first, 50 a page, `before` continues, `status` filters, a limit above 200 is refused", async () => {
    const w = await world();
    const id = w.rule({ actions: [{ type: "raise_priority", priority: "high" }] });
    for (let n = 0; n < 120; n++) insertRun(w, id, n, n % 3 === 0 ? { status: "failed" } : {});
    const first = await call(w.manager, "GET", `/api/automations/${id}/runs`);
    expect(first.status).toBe(200);
    expect(first.body.runs).toHaveLength(50);
    expect(first.body.runs[0].created_at).toBe(1119);
    expect(first.body.next).toBeTruthy();
    const second = await call(
      w.manager,
      "GET",
      `/api/automations/${id}/runs?before=${first.body.next}`,
    );
    expect(second.body.runs).toHaveLength(50);
    expect(second.body.runs[0].created_at).toBe(1069);
    const third = await call(
      w.manager,
      "GET",
      `/api/automations/${id}/runs?before=${second.body.next}`,
    );
    expect(third.body.runs).toHaveLength(20);
    expect(third.body.next).toBeNull();
    const seen = new Set(
      [...first.body.runs, ...second.body.runs, ...third.body.runs].map((r: Json) => r.id),
    );
    expect(seen.size).toBe(120);
    const failed = await call(
      w.manager,
      "GET",
      `/api/automations/${id}/runs?status=failed&limit=200`,
    );
    expect(failed.body.runs).toHaveLength(40);
    expect(failed.body.runs.every((r: Json) => r.status === "failed")).toBe(true);
    expect((await call(w.manager, "GET", `/api/automations/${id}/runs?limit=201`)).status).toBe(
      400,
    );
    expect((await call(w.manager, "GET", `/api/automations/${id}/runs?limit=0`)).status).toBe(400);
    expect((await call(w.manager, "GET", `/api/automations/${id}/runs?status=bogus`)).status).toBe(
      400,
    );
    expect((await call(w.manager, "GET", `/api/automations/${id}/runs?before=abc`)).status).toBe(
      400,
    );
  });

  it("a manager reads the runs of the sites they lead only, on an organization-wide rule; an administrator reads all", async () => {
    const w = await world();
    const id = w.rule({
      site_id: null,
      owner_id: w.admin.person_id,
      actions: [{ type: "raise_priority", priority: "high" }],
    });
    const mine = insertRun(w, id, 1, { site: w.site });
    const theirs = insertRun(w, id, 2, { site: w.siteB });
    const elsewhere = insertRun(w, id, 3, { site: null });
    const ids = async (c: TestClient) =>
      ((await call(c, "GET", `/api/automations/${id}/runs`)).body.runs as Json[])
        .map((r) => r.id)
        .sort();
    expect(await ids(w.manager)).toEqual([mine]);
    expect(await ids(w.managerB)).toEqual([theirs]);
    expect(await ids(w.admin)).toEqual([mine, theirs, elsewhere].sort());
  });

  it("a run says the record's number, what the plan was and what each action did", async () => {
    const w = await world();
    const id = w.rule({
      actions: [
        { type: "set_category", category_id: w.ids.category },
        { type: "notify", to: [{ category_responsible: true }], note: null },
      ],
      conditions: { asset_ids: [w.ids.line] },
    });
    w.s.clock.advance(1000);
    await w.operator.node.localWrite({
      entity: "request",
      kind: "create",
      payload: {
        site_id: w.site,
        title: "Sparks",
        asset_id: w.ids.child,
        reporter_id: w.operator.person_id,
      },
    });
    await w.operator.sync();
    await w.settle();
    const res = await call(w.manager, "GET", `/api/automations/${id}/runs`);
    const [run] = res.body.runs as Json[];
    expect(run).toMatchObject({ status: "done", entity: "request", rule_name: "Rule" });
    expect(run?.record).toMatch(/^REQ-/);
    expect(run?.plan.map((a: Json) => a.type)).toEqual(["set_category", "notify"]);
    expect(run?.results.map((r: Json) => [r.type, r.status])).toEqual([
      ["set_category", "done"],
      ["notify", "done"],
    ]);
    expect(resultOf(w.runs(id)[0] as never)).toEqual([
      ["set_category", "done", null],
      ["notify", "done", null],
    ]);
  });
});

describe("where an organization-wide rule works (119.4, 119.18; review D)", () => {
  it("the rule says the sites where its owner has a role; Try on a record at any other site says owner_scope; a membership added makes it work there too", async () => {
    const w = await world();
    const org = await call(w.admin, "POST", "/api/automations", {
      ...body(w, { site_id: null, conditions: {} }),
      name: "Everywhere",
      actions: [{ type: "set_category", category_id: w.ids.category }],
    });
    expect(org.status).toBe(201);
    const id = org.body.rule.id as string;
    // the administrator is a member of the main site only
    const mainName =
      w.state("site", w.site)?.cls === "editable"
        ? (w.state("site", w.site)?.fields.name as string)
        : "";
    expect(org.body.rule.works_at).toEqual([{ id: w.site, name: mainName }]);
    expect(org.body.rule.works_everywhere).toBe(false);
    // a rule of one site names no list
    const one = await call(w.admin, "POST", "/api/automations", body(w, { name: "One site" }));
    expect(one.body.rule).toMatchObject({ works_at: null, works_everywhere: true });

    const there = await w.write("request", "create", {
      site_id: w.siteB,
      title: "B",
      status: "new",
    });
    const here = await w.write("request", "create", { site_id: w.site, title: "A", status: "new" });
    await w.settle();
    // (the administrator reads no record of the second site, so its own manager tries there)
    const tryOn = (rec: string, by: TestClient = w.admin) =>
      call(by, "POST", `/api/automations/${id}/try`, { entity: "request", id: rec });
    expect((await tryOn(there, w.managerB)).body).toMatchObject({
      matches: false,
      why: "owner_scope",
      actions: [],
    });
    expect((await tryOn(here)).body).toMatchObject({ matches: true, why: null });

    // the administrator joins the second site: the rule works there, and the list has no note to make
    await w.write("membership", "create", {
      person_id: w.admin.person_id,
      site_id: w.siteB,
      role: "admin",
    });
    await w.settle();
    const after = await call(w.admin, "GET", `/api/automations/${id}`);
    expect(after.body.rule.works_everywhere).toBe(true);
    expect((after.body.rule.works_at as Json[]).map((s) => s.id).sort()).toEqual(
      [w.site, w.siteB].sort(),
    );
    expect((await tryOn(there, w.managerB)).body).toMatchObject({ matches: true });
  });
});

describe("Try on a record (119.18)", () => {
  async function request(w: RW, over: Json = {}): Promise<string> {
    w.s.clock.advance(1000);
    const op = await w.operator.node.localWrite({
      entity: "request",
      kind: "create",
      payload: {
        site_id: w.site,
        title: "Sparks",
        asset_id: w.ids.child,
        reporter_id: w.operator.person_id,
        ...over,
      },
    });
    await w.operator.sync();
    return op.entity_id;
  }
  const tryOn = (c: TestClient, id: string, entity: string, rec: string) =>
    call(c, "POST", `/api/automations/${id}/try`, { entity, id: rec });

  it("an event rule: matches with the actions each as 'do' or 'skip' with the reason, a later action sees an earlier fill, nothing is written", async () => {
    const w = await world();
    const id = w.rule({
      conditions: { asset_ids: [w.ids.line] },
      actions: [
        { type: "set_category", category_id: w.ids.category },
        { type: "raise_priority", priority: "high" },
        { type: "notify", to: [{ category_responsible: true }], note: "See {number}" },
      ],
    });
    const rec = await request(w);
    const seq = w.runtime().authority.seq_high;
    const res = await tryOn(w.manager, id, "request", rec);
    expect(res.status).toBe(200);
    expect(res.body.matches).toBe(true);
    expect(res.body.why).toBeNull();
    expect(res.body.actions.map((a: Json) => [a.type, a.would, a.reason])).toEqual([
      ["set_category", "do", null],
      ["raise_priority", "do", null],
      ["notify", "do", null],
    ]);
    expect(res.body.actions[0].detail).toEqual({ category_id: w.ids.category });
    // Tom is the category's responsible person: told only because the category set one action ago is seen
    expect(res.body.actions[2].detail.people).toEqual([{ id: w.tech.person_id, name: "Tom Tech" }]);
    expect(res.body.actions[2].detail.note).toMatch(/^See REQ-/);
    expect(w.runtime().authority.seq_high).toBe(seq);
    expect(
      w.state("request", rec)?.cls === "editable" && w.state("request", rec)?.fields.category_id,
    ).toBeFalsy();
    expect(w.runs(id)).toEqual([]);
    // run it once the filing is processed: the real run did what the try said
    await w.settle();
    const done = w.runs(id)[0];
    expect(resultOf(done as never).map(([t, s]) => [t, s])).toEqual([
      ["set_category", "done"],
      ["raise_priority", "done"],
      ["notify", "done"],
    ]);
  });

  it("a record that fails a condition says which; one already filled says 'already_set'; a wrong record kind is refused", async () => {
    const w = await world();
    const other = await w.write("asset", "create", { site_id: w.site, name: "Furnace" });
    const id = w.rule({
      conditions: { asset_ids: [w.ids.line], priorities: ["high"] },
      actions: [{ type: "set_category", category_id: w.ids.category }],
    });
    const away = await request(w, { asset_id: other });
    let res = await tryOn(w.manager, id, "request", away);
    expect(res.body).toMatchObject({ matches: false, why: "asset_ids", actions: [] });
    const low = await request(w);
    res = await tryOn(w.manager, id, "request", low);
    expect(res.body).toMatchObject({ matches: false, why: "priorities" });
    const set = await request(w, { priority: "high", category_id: w.ids.category });
    res = await tryOn(w.manager, id, "request", set);
    expect(res.body.matches).toBe(true);
    expect(res.body.actions).toEqual([
      { type: "set_category", would: "skip", reason: "already_set", detail: null },
    ]);
    expect((await tryOn(w.manager, id, "work_order", set)).status).toBe(400);
    expect((await call(w.manager, "POST", `/api/automations/${id}/try`, {})).status).toBe(400);
  });

  it("a wait rule: in or out of the state, 'from now on', when it would fire", async () => {
    const w = await world();
    const id = w.rule({
      wait: "request.new",
      after_min: 30,
      active_since: w.s.clock.now() + 10 * MINUTE,
      actions: [{ type: "notify", to: [{ role: "site_managers" }], note: null }],
    });
    const early = await request(w);
    let res = await tryOn(w.manager, id, "request", early);
    expect(res.body).toMatchObject({
      matches: false,
      why: "before_rule",
      wait: { in_state: true, from_now_on: false, fires_at: null },
    });
    w.s.clock.advance(15 * MINUTE);
    const late = await request(w);
    res = await tryOn(w.manager, id, "request", late);
    expect(res.body.matches).toBe(true);
    expect(res.body.wait.in_state).toBe(true);
    expect(res.body.wait.fires_at).toBeGreaterThanOrEqual(w.s.clock.now() + 29 * MINUTE);
    expect(res.body.wait.fires_at).toBeLessThanOrEqual(w.s.clock.now() + 31 * MINUTE);
    expect(res.body.actions[0]).toMatchObject({ type: "notify", would: "do" });
    // a request already accepted is out of the state
    await w.write("request", "update", { status: "rejected", reject_reason: "duplicate" }, late);
    res = await tryOn(w.manager, id, "request", late);
    expect(res.body).toMatchObject({
      matches: false,
      why: "not_in_state",
      wait: { in_state: false },
    });
  });

  it("a record the caller cannot read is not found; so is one that does not exist", async () => {
    const w = await world();
    const id = w.rule({ actions: [{ type: "raise_priority", priority: "high" }] });
    const elsewhere = await w.write("request", "create", { site_id: w.siteB, title: "Over there" });
    expect((await tryOn(w.manager, id, "request", elsewhere)).status).toBe(404);
    expect((await tryOn(w.manager, id, "request", ulid())).status).toBe(404);
  });
});
