// Pilot scenario 13 (contracts §49; plan 5.9): every role on every screen. The routes come from
// `apps/web/src/router.tsx` itself (the file is parsed, so a new route is covered the day it is
// added, and a new `:id` family fails here until it gets a record); the four roles of the schema
// each sign in through the real `/sign-in` and visit every route in the app — in-app navigation,
// as a person taps links, not one reload per screen; the four browsers run side by side over one
// world — with the records the `:id` routes need made through a manager's node of this run.
// Within 10 s each screen must show its heading, or its honest empty state ("Managers and admins
// only", "Asset not found", …): never a lingering "Opening the local database…" or "Waiting for
// the first sync…", never an empty main, no console error, and the operator never sees another
// person's request. The spec prints a table per role and the matrix role × route.

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { ROLES, storeroomIdBelow } from "@lkup/schema";
import { type Browser, expect, type Page, test } from "@playwright/test";
import { waitForRecord } from "../sync/browser.ts";
import { grantRestricted, seedRestricted } from "../sync/restricted.ts";
import { now, request, workOrder } from "../sync/world.ts";
import {
  asset,
  browserFor,
  createPerson,
  nodeFor,
  type Pilot,
  pinManual,
  statesOf,
  usePilot,
} from "./pilot.ts";

const pilot = usePilot("P13");

type Role = (typeof ROLES)[number];

/** The app's router: the source of truth for the screens (contracts §49). */
const ROUTER_FILE = resolve(import.meta.dirname, "../../../apps/web/src/router.tsx");

/** How long a screen may take to show its heading or its empty state (contracts §49). */
const SCREEN_TIMEOUT = 10_000;
/** Notes that must never be the final state of a screen. */
const LINGERING = ["Opening the local database", "Waiting for the first sync"];
/** Routes that send a signed-in person elsewhere on purpose. */
const REDIRECTS: Record<string, string> = { "/setup": "/", "/sign-in": "/" };
/**
 * Routes outside the signed-in app, checked by their own spec: the contractor's page answers a
 * token (contracts §99.5) — an unknown one is a 404 the browser logs, which is the page's point.
 */
const OWN_SPEC: Record<string, string> = {
  "/c/:token": "contractor-link.spec.ts",
  // Contracts §107.4: the requester's survey link, a token page like the contractor's.
  "/s/:token": "request-survey.spec.ts",
};
const DAY = 86_400_000;

// ----- the routes of router.tsx -----

/**
 * Every path of `router.tsx`: `path: "…"` entries (children of `/` are relative), the index
 * route as `/`, and `*` as a concrete unknown address. Each route object of the file has one
 * `element` and either a `path` or `index: true`, so the counts must agree — a route written in
 * a way this parser misses fails the spec rather than slipping through.
 */
function routerPatterns(): string[] {
  const src = readFileSync(ROUTER_FILE, "utf8");
  const declared = [...src.matchAll(/\bpath: "([^"]+)"/g)].map((m) => m[1] as string);
  const indexes = (src.match(/\bindex: true\b/g) ?? []).length;
  const elements = (src.match(/\belement:/g) ?? []).length;
  expect(
    elements,
    "router.tsx: every route has one `element` and a `path` or `index: true` — the parser missed some",
  ).toBe(declared.length + indexes);
  const out = new Set<string>();
  if (indexes > 0) out.add("/");
  for (const p of declared) out.add(p.startsWith("/") ? p : `/${p}`);
  expect(out.size, "router.tsx lists fewer routes than the app is known to have").toBeGreaterThan(
    50,
  );
  return [...out].filter((p) => !(p in OWN_SPEC));
}

type RecordKey =
  | "asset"
  | "location"
  | "component"
  | "document"
  | "restricted_document"
  | "work_order"
  | "request"
  | "pm_schedule"
  | "meter"
  | "part"
  | "procedure"
  | "vendor"
  | "purchase_order"
  | "saved_report"
  | "dashboard"
  | "stock_count"
  | "webhook"
  | "custom_role"
  | "automation"
  | "inspection"
  | "person";

/** The record each `:id` family opens; a family missing here fails the spec (see `concrete`). */
const RECORD_OF: ReadonlyArray<[prefix: string, key: RecordKey]> = [
  ["settings/people", "person"],
  ["assets", "asset"],
  ["locations", "location"],
  ["components", "component"],
  ["documents/restricted", "restricted_document"],
  ["documents", "document"],
  ["work-orders", "work_order"],
  ["requests", "request"],
  ["pm", "pm_schedule"],
  ["meters", "meter"],
  ["parts", "part"],
  ["procedures", "procedure"],
  // Contracts §104.7: a count (before `parts`: the longer prefix is matched as its own family).
  ["parts/counts", "stock_count"],
  // Contracts §84.1: the vendor page.
  ["settings/vendors", "vendor"],
  // Contracts §103: a purchase order of the site (operators get the technicians-only state).
  ["purchase-orders", "purchase_order"],
  // Contracts §87: a person's certificates (the manager's own).
  ["certificates", "person"],
  // Contracts §91.2: a saved report and a dashboard (the manager's, shared with every manager).
  ["reports/saved", "saved_report"],
  ["reports/dashboards", "dashboard"],
  // Contracts §116.14: one webhook's page (admins; the other roles get the admins-only state).
  ["settings/webhooks", "webhook"],
  // Contracts §118.9: one custom role's page (administrators; the other roles get the admins-only
  // state). `settings/roles/new` has no `:id`, so it is visited as it stands.
  ["settings/roles", "custom_role"],
  // Contracts §119.19: one automation rule's page (managers and administrators; the other roles get
  // the managers-only state).
  ["settings/automations", "automation"],
  // Contracts §170: one check of a machine (every role at the site reads it).
  ["inspections", "inspection"],
];

/** The address to visit for a route pattern. */
function concrete(pattern: string, ids: Record<RecordKey, string>): string {
  if (pattern === "/*") return "/no-such-page";
  if (!pattern.includes(":")) return pattern;
  const family = RECORD_OF.find(([prefix]) => pattern.startsWith(`/${prefix}/:`));
  if (!family) {
    throw new Error(`p13: no record for the route ${pattern} — add its family to RECORD_OF`);
  }
  return pattern.replace(/:[a-z_]+/g, ids[family[1]]);
}

// ----- the world of this run -----

interface World {
  people: Record<Role, string>;
  ids: Record<RecordKey, string>;
  /** The manager's request: the operator must never see it (contracts §22, §34 scenario 8). */
  managerRequestTitle: string;
  /** The operator's own request: the one request page they do get. */
  operatorRequest: { id: string; title: string };
}

/** The four people through the admin API and the records through the manager's node. */
async function buildWorld(p: Pilot): Promise<World> {
  const people = {
    operator: await createPerson(p, `Operator ${p.tag}`, "operator"),
    technician: await createPerson(p, `Technician ${p.tag}`, "technician"),
    manager: await createPerson(p, `Manager ${p.tag}`, "manager"),
    admin: await createPerson(p, `Admin ${p.tag}`, "admin"),
    // Contracts §68.1: every screen for a viewer too.
    viewer: await createPerson(p, `Viewer ${p.tag}`, "viewer"),
  };
  const manager = await nodeFor(p, people.manager, `Manager ${p.tag} phone`);
  const t = now();
  const stamp = { created_at: t, updated_at: t, site_id: p.site_id };
  const location = await manager.write({
    entity: "location",
    kind: "create",
    payload: { ...stamp, name: `Hall ${p.tag}`, code: `${p.tag}-H` },
  });
  const machine = await manager.write({
    entity: "asset",
    kind: "create",
    payload: asset(p.site_id, `Filler ${p.tag}`, `${p.tag}-F`, {
      kind: "machine",
      location_id: location.entity_id,
    }),
  });
  const wo = await manager.write({
    entity: "work_order",
    kind: "create",
    payload: workOrder({
      site_id: p.site_id,
      title: `Check the filler ${p.tag}`,
      assignee_id: people.technician,
      asset_id: machine.entity_id,
    }),
  });
  const managerRequestTitle = `Filler leaks ${p.tag}`;
  const req = await manager.write({
    entity: "request",
    kind: "create",
    payload: request(manager, p.site_id, managerRequestTitle, { asset_id: machine.entity_id }),
  });
  // Due in two months with a three-day lead: the generator has nothing to write for it.
  const schedule = await manager.write({
    entity: "pm_schedule",
    kind: "create",
    payload: {
      ...stamp,
      asset_id: machine.entity_id,
      title: `Monthly filler check ${p.tag}`,
      priority: "medium",
      interval_count: 1,
      interval_unit: "month",
      mode: "fixed",
      start_at: t + 60 * DAY,
      lead_days: 3,
      active: true,
    },
  });
  const part = await manager.write({
    entity: "part",
    kind: "create",
    payload: { ...stamp, code: `${p.tag}-BRG`, name: `Bearing ${p.tag}`, unit: "pc" },
  });
  const component = await manager.write({
    entity: "component_instance",
    kind: "create",
    payload: { ...stamp, serial: `${p.tag}-M1`, name: `Motor ${p.tag}`, status: "spare" },
  });
  const meter = await manager.write({
    entity: "meter",
    kind: "create",
    payload: {
      ...stamp,
      asset_id: machine.entity_id,
      name: `Run hours ${p.tag}`,
      unit: "h",
      kind: "counter",
    },
  });
  // Contracts §53: an org-wide procedure of the library (operators never receive it).
  const procedure = await manager.write({
    entity: "procedure",
    kind: "create",
    payload: {
      created_at: t,
      updated_at: t,
      site_id: null,
      title: `Guard check ${p.tag}`,
      checklist: {
        version: 1,
        items: [{ id: "guard", label: "Guard intact?", kind: "pass_fail" }],
      },
    },
  });
  // Contracts §84.1: an org-wide vendor (operators never receive it, like the procedure).
  const vendor = await manager.write({
    entity: "vendor",
    kind: "create",
    payload: { created_at: t, updated_at: t, site_id: null, name: `Acme ${p.tag}` },
  });
  // Contracts §103: a draft purchase order of the site to that vendor.
  const order = await manager.write({
    entity: "purchase_order",
    kind: "create",
    payload: { ...stamp, vendor_id: vendor.entity_id, status: "draft" },
  });
  // Contracts §91.2: the manager's report over all their sites and a dashboard showing it, both
  // shared with every manager (an admin reads them too; the other roles get the managers-only
  // state).
  const report = await manager.write({
    entity: "saved_report",
    kind: "create",
    payload: {
      created_at: t,
      updated_at: t,
      person_id: people.manager,
      site_id: null,
      shared: true,
      name: `Open work ${p.tag}`,
      spec: {
        v: 1,
        dataset: "work_orders",
        query: "status=open,in_progress,on_hold",
        period: { kind: "all" },
        group: ["asset"],
        metric: { op: "count" },
        chart: "bar",
      },
    },
  });
  const board = await manager.write({
    entity: "dashboard",
    kind: "create",
    payload: {
      created_at: t,
      updated_at: t,
      person_id: people.manager,
      site_id: null,
      shared: true,
      name: `Board ${p.tag}`,
      items: [{ kind: "report", report_id: report.entity_id }],
      period: "month",
    },
  });
  // Contracts §104: a count in a storeroom of its own (one open count per storeroom: a retry of
  // this world never meets the first run's).
  const defaultRoom = (await statesOf(manager))
    .filter(
      (r) =>
        r.entity === "storeroom" && r.fields.site_id === p.site_id && r.fields.deleted_at == null,
    )
    .map((r) => r.entity_id)
    .sort()
    .pop();
  if (!defaultRoom) throw new Error("the pilot site has no storeroom (contracts §35 decision 3)");
  const crib = await manager.write({
    entity: "storeroom",
    entity_id: storeroomIdBelow(defaultRoom),
    kind: "create",
    payload: { ...stamp, name: `Crib ${p.tag}`, code: `${p.tag}-CRIB` },
  });
  const count = await manager.write({
    entity: "stock_count",
    kind: "create",
    payload: {
      ...stamp,
      storeroom_id: crib.entity_id,
      status: "open",
      blind: false,
      started_by: people.manager,
    },
  });
  // Contracts §170: a check of the machine, appended by the manager as themselves — the page every
  // role visits at /inspections/:id.
  const check = await manager.write({
    entity: "inspection",
    kind: "append",
    payload: {
      site_id: p.site_id,
      asset_id: machine.entity_id,
      title: `Guard check ${p.tag}`,
      version: 1,
      answers: [{ item_id: "guard", label: "Guard intact?", kind: "pass_fail", pass: true }],
    },
  });
  const pushed = await manager.syncOnce();
  expect(pushed.push?.rejected ?? [], "the world's ops were refused").toEqual([]);
  const manual = await pinManual(manager, p.site_id, machine.entity_id, `Filler manual ${p.tag}`);
  // Contracts §50: a restricted drawing the technician and the manager are granted (a refused
  // request would log a console error); the operator's page never asks for it.
  const restricted = await seedRestricted(
    p.stand,
    p.admin.token,
    p.site_id,
    `Filler wiring ${p.tag}`,
  );
  await grantRestricted(p.stand, p.admin.token, restricted.id, people.technician);
  await grantRestricted(p.stand, p.admin.token, restricted.id, people.manager);
  // Contracts §116.13: a webhook for its page — paused at once, so the pilot server posts nothing
  // (events that arrive meanwhile are kept, not sent) and no «paused after failures» notice appears.
  const hook = await p.stand.call<{ webhook: { id: string } }>("POST", "/api/admin/webhooks", {
    token: p.admin.token,
    body: {
      name: `Every screen ${p.tag}`,
      url: "http://127.0.0.1:9/p13",
      kinds: ["asset.created"],
      site_id: null,
      format: "json",
      locale: null,
    },
  });
  expect(hook.status, "the webhook of p13 was not made").toBe(201);
  const webhookId = hook.body?.webhook.id ?? "";
  const paused = await p.stand.call("POST", `/api/admin/webhooks/${webhookId}/pause`, {
    token: p.admin.token,
  });
  expect(paused.status, "the webhook of p13 was not paused").toBe(200);
  // Contracts §119.18: an automation rule for its page — made through the administrator's route
  // and switched off at once, so it never runs (no event of the spec makes a run, no notice appears).
  const rule = await p.stand.call<{ rule: { id: string } }>("POST", "/api/automations", {
    token: p.admin.token,
    body: {
      name: `Every screen ${p.tag}`,
      site_id: p.site_id,
      active: false,
      trigger: { kind: "event", event: "request.created" },
      conditions: {},
      actions: [{ type: "raise_priority", priority: "high" }],
    },
  });
  expect(rule.status, "the automation rule of p13 was not made").toBe(201);
  const automationId = rule.body?.rule.id ?? "";
  // Contracts §118.1: a custom role for its page — a synced row (org-wide, in every replica), made
  // through an administrator's node: Technician with nothing taken away, so no one's rights change.
  const adminNode = await nodeFor(p, people.admin, `Admin ${p.tag} phone`);
  const customRole = await adminNode.write({
    entity: "custom_role",
    kind: "create",
    payload: {
      created_at: t,
      updated_at: t,
      name: `Every screen ${p.tag}`,
      base_role: "technician",
      switches: [],
    },
  });
  const roleMade = await adminNode.syncOnce();
  expect(roleMade.push?.rejected ?? [], "the custom role of p13 was refused").toEqual([]);

  const operator = await nodeFor(p, people.operator, `Operator ${p.tag} phone`);
  const ownTitle = `Cups stuck ${p.tag}`;
  const own = await operator.write({
    entity: "request",
    kind: "create",
    payload: request(operator, p.site_id, ownTitle, { asset_id: machine.entity_id }),
  });
  const reported = await operator.syncOnce();
  expect(reported.push?.rejected ?? [], "the operator's request was refused").toEqual([]);

  return {
    people,
    ids: {
      asset: machine.entity_id,
      location: location.entity_id,
      component: component.entity_id,
      document: manual.document_id,
      restricted_document: restricted.id,
      work_order: wo.entity_id,
      request: req.entity_id,
      pm_schedule: schedule.entity_id,
      meter: meter.entity_id,
      part: part.entity_id,
      procedure: procedure.entity_id,
      vendor: vendor.entity_id,
      purchase_order: order.entity_id,
      saved_report: report.entity_id,
      dashboard: board.entity_id,
      stock_count: count.entity_id,
      webhook: webhookId,
      custom_role: customRole.entity_id,
      automation: automationId,
      inspection: check.entity_id,
      person: people.manager,
    },
    managerRequestTitle,
    operatorRequest: { id: own.entity_id, title: ownTitle },
  };
}

// ----- one screen -----

interface Row {
  /** The route as router.tsx writes it (`/assets/:id`). */
  route: string;
  /** The address visited. */
  path: string;
  /**
   * The heading's text, `empty: <title>` for an empty state without a heading, both when the
   * page shows both (`Asset · empty: Asset not found`), or `FAIL: <why>`.
   */
  state: string;
  ms: number;
  /** Where the app ended up (a redirect shows here). */
  landed: string;
  /** The main landmark's text, for the checks that read it. */
  main: string;
}

/** What the page reports once the screen has settled (one evaluation, serialised). */
interface Seen {
  heading: string | null;
  empty: string | null;
  main: string;
  landed: string;
}

/** The main landmark's text (the report layout has its own `main`). */
function mainText(page: Page): Promise<string> {
  return page.evaluate(() =>
    ((document.querySelector("main") ?? document.body) as HTMLElement).innerText
      .replace(/\s+/g, " ")
      .trim(),
  );
}

/**
 * Navigates in the app (a history push the router picks up) and waits for a heading or an empty
 * state that was not on the page before: the ones there are marked stale first, so the previous
 * screen's heading never passes for the next one. A screen the page is already on (the first,
 * `/`) is read as it stands. Two round trips per screen: the push, then one in-page wait that
 * also carries back the main text and the address landed on.
 */
async function visit(page: Page, route: string, path: string): Promise<Row> {
  const t0 = Date.now();
  await page.evaluate((path) => {
    if (location.pathname === path) return;
    for (const el of document.querySelectorAll("h1, .ui-empty__title")) {
      el.setAttribute("data-p13-stale", "");
    }
    history.pushState(null, "", path);
    dispatchEvent(new PopStateEvent("popstate"));
  }, path);
  let seen: Seen | null = null;
  try {
    const handle = await page.waitForFunction(
      ({ expected, lingering }) => {
        if (expected && location.pathname !== expected) return null;
        const fresh = document.querySelector(
          "h1:not([data-p13-stale]), .ui-empty__title:not([data-p13-stale])",
        );
        if (!fresh) return null;
        const main = ((document.querySelector("main") ?? document.body) as HTMLElement).innerText
          .replace(/\s+/g, " ")
          .trim();
        // A note that is still on its way out is not the final state yet.
        if (main === "" || lingering.some((note) => main.includes(note))) return null;
        const text = (el: Element | null) =>
          el ? (el.textContent ?? "").replace(/\s+/g, " ").trim() : null;
        const empty = document.querySelector(".ui-empty__title:not([data-p13-stale])");
        return JSON.stringify({
          heading: fresh.tagName === "H1" ? text(fresh) : null,
          empty: text(empty),
          main,
          landed: location.pathname,
        });
      },
      { expected: REDIRECTS[route] ?? null, lingering: LINGERING },
      { timeout: SCREEN_TIMEOUT, polling: "raf" },
    );
    const json = await handle.jsonValue();
    if (json) seen = JSON.parse(json) as Seen;
  } catch {
    // Timed out: say what the screen shows instead.
  }
  if (!seen) {
    const main = await mainText(page).catch(() => "");
    const lingering = LINGERING.find((note) => main.includes(note));
    const why = lingering
      ? `lingering "${lingering}…"`
      : main === ""
        ? "empty main"
        : "no heading or empty state";
    return {
      route,
      path,
      state: `FAIL: ${why} after ${SCREEN_TIMEOUT / 1000} s (main: "${main.slice(0, 80)}")`,
      ms: Date.now() - t0,
      landed: new URL(page.url()).pathname,
      main,
    };
  }
  const state =
    seen.heading && seen.empty
      ? `${seen.heading} · empty: ${seen.empty}`
      : (seen.heading ?? `empty: ${seen.empty ?? ""}`);
  return { route, path, state, ms: Date.now() - t0, landed: seen.landed, main: seen.main };
}

/** After a failed screen the app may be blank: a reload brings the shell back. */
async function recover(page: Page): Promise<void> {
  await page.goto("/").catch(() => {});
  await page
    .getByRole("heading", { level: 1 })
    .first()
    .waitFor({ timeout: 30_000 })
    .catch(() => {});
}

// ----- one role -----

interface RoleRun {
  role: Role;
  rows: Row[];
  errors: string[];
  ms: number;
}

/** Signs the role in, visits every screen, closes the profile; never throws (the rows say). */
async function runRole(
  browser: Browser,
  p: Pilot,
  w: World,
  role: Role,
  patterns: string[],
): Promise<RoleRun> {
  const t0 = Date.now();
  const rows: Row[] = [];
  const errors: string[] = [];
  let current = "/sign-in";
  const screens: Array<[route: string, path: string]> = patterns.map((pattern) => [
    pattern,
    concrete(pattern, w.ids),
  ]);
  if (role === "operator") {
    screens.push(["/requests/:id (own)", `/requests/${w.operatorRequest.id}`]);
  }
  try {
    const person = await browserFor(browser, p, w.people[role]);
    const { page } = person;
    page.on("console", (m) => {
      if (m.type() === "error") errors.push(`${current}: ${m.text()}`);
    });
    page.on("pageerror", (e) => errors.push(`${current}: ${e.message}`));
    try {
      // Synced: the run's records reached this person's replica (everyone may see an asset).
      current = "/";
      await waitForRecord(page, "asset", w.ids.asset);
      for (const [route, path] of screens) {
        current = path;
        const row = await visit(page, route, path);
        if (role === "operator" && row.main.includes(w.managerRequestTitle)) {
          row.state = `FAIL: shows another person's request after "${row.state}"`;
        }
        rows.push(row);
        if (row.state.startsWith("FAIL")) await recover(page);
      }
    } finally {
      await person.context.close();
    }
  } catch (e) {
    rows.push({
      route: current,
      path: current,
      state: `FAIL: ${e instanceof Error ? e.message : String(e)}`.slice(0, 200),
      ms: Date.now() - t0,
      landed: current,
      main: "",
    });
  }
  return { role, rows, errors, ms: Date.now() - t0 };
}

// ----- the tables -----

function printRole(run: RoleRun): void {
  const width = Math.max(...run.rows.map((r) => r.route.length));
  const lines = [
    `[p13] ${run.role}: ${run.rows.length} screens, ${run.ms} ms with the sign-in and the first sync`,
    `  ${"route".padEnd(width)}  ${"ms".padStart(5)}  state`,
  ];
  for (const r of run.rows) {
    const redirect = r.landed !== r.path ? `  → ${r.landed}` : "";
    lines.push(`  ${r.route.padEnd(width)}  ${String(r.ms).padStart(5)}  ${r.state}${redirect}`);
  }
  for (const e of run.errors) lines.push(`  console: ${e}`);
  console.log(lines.join("\n"));
}

function printMatrix(runs: RoleRun[]): void {
  const routes = [...new Set(runs.flatMap((run) => run.rows.map((r) => r.route)))];
  const width = Math.max(...routes.map((r) => r.length));
  const cell = (s: string | undefined) => (s ?? "").slice(0, 28).padEnd(28);
  const lines = [
    `[p13] role × route: ${routes.length} routes`,
    `  ${"route".padEnd(width)}  ${runs.map((run) => cell(run.role)).join("  ")}`,
  ];
  for (const route of routes) {
    lines.push(
      `  ${route.padEnd(width)}  ${runs
        .map((run) => cell(run.rows.find((r) => r.route === route)?.state))
        .join("  ")}`,
    );
  }
  console.log(lines.join("\n"));
}

// ----- the scenario -----

test.describe("contracts §49 — every role, every screen", () => {
  test("operator, technician, manager and admin: every route of router.tsx shows its heading or its empty state within 10 s, with no console error and no request of another person", async ({
    browser,
  }) => {
    // Four browsers side by side; on a loaded Mac the whole pass can take a while.
    test.setTimeout(180_000);
    const p = pilot();
    const t0 = Date.now();
    const w = await buildWorld(p);
    const built = Date.now() - t0;
    const patterns = routerPatterns();
    const runs = await Promise.all(ROLES.map((role) => runRole(browser, p, w, role, patterns)));
    const total = Date.now() - t0;

    for (const run of runs) printRole(run);
    printMatrix(runs);
    console.log(
      `[p13] ${patterns.length} routes × ${ROLES.length} roles: ${total} ms (the world ${built} ms; ${runs
        .map((run) => `${run.role} ${run.ms} ms`)
        .join(", ")})`,
    );
    test.info().annotations.push({
      type: "p13",
      description: `${patterns.length} routes × ${ROLES.length} roles in ${total} ms`,
    });

    // The states the contract names: a heading, or the honest empty state — for every role.
    const failed = runs.flatMap((run) =>
      run.rows
        .filter((r) => r.state.startsWith("FAIL"))
        .map((r) => `${run.role} ${r.route}: ${r.state}`),
    );
    expect(failed).toEqual([]);
    expect(
      runs.flatMap((run) => run.errors.map((e) => `${run.role} ${e}`)),
      "console errors while visiting the screens",
    ).toEqual([]);
    for (const run of runs) {
      expect(run.rows.length, `${run.role} visited every route`).toBeGreaterThanOrEqual(
        patterns.length,
      );
    }
    // The operator sees no page with another person's request, only their own.
    for (const run of runs) {
      const state = run.rows.find((r) => r.route === "/requests/:id")?.state;
      if (run.role === "operator") {
        expect(state).toContain("Request not found");
        expect(run.rows.find((r) => r.route === "/requests/:id (own)")?.state).toBe(
          w.operatorRequest.title,
        );
      } else {
        expect(state, `${run.role} opens the manager's request`).toBe(w.managerRequestTitle);
      }
    }
  });
});
