// Contracts §119.19–119.21, Settings → Automations over a scripted server: the list (a row per rule,
// the switch, Up / Down, an administrator's organization-wide rule read only to a manager, offline),
// the four presets that fill the form and save nothing, the editor (errors under their fields, the
// server's refusals under theirs, the body that is sent), one rule's page (the rule in words, the
// owner's warning, the run log and its filter, Try on a record, Delete), Spanish, and the line under
// Settings → Categories.

import { testkit } from "@lkup/sync";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { Route } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { activateLocale } from "../i18n.ts";
import { AutomationApi, AutomationApiContext } from "../lib/automations.ts";
import { clearSessionToken } from "../lib/session.ts";
import { AutomationPage } from "../pages/settings/AutomationPage.tsx";
import { AutomationsPage } from "../pages/settings/AutomationsPage.tsx";
import { CategoriesPage } from "../pages/settings/CategoriesPage.tsx";
import {
  type AdminRig,
  createAdminRig,
  type FakeCall,
  type FakeReply,
  fakeFetch,
  SITE_1,
} from "./admin-rig.tsx";

const NOW = Date.now();
const DAY = 86_400_000;

type Json = Record<string, unknown>;

const READER = {
  epoch: "E1",
  seq: 10,
  seq_high: 10,
  lag: 0,
  last_error: null,
  last_error_at: null,
  gap: null,
};

function rule(over: Json = {}): Json {
  return {
    id: "01K00000000000000000000R01",
    name: "Route requests",
    site_id: SITE_1,
    position: 1,
    active: true,
    trigger: { kind: "event", event: "request.created" },
    conditions: {},
    actions: [{ type: "raise_priority", priority: "high" }],
    owner_id: "P1",
    owner_name: "Mia Manager",
    owner_ok: true,
    works_at: null,
    works_everywhere: true,
    active_since: NOW - DAY,
    paused_reason: null,
    paused_at: null,
    failures: 0,
    last_run_at: null,
    last_status: null,
    created_by: "P1",
    created_by_name: "Mia Manager",
    created_at: NOW - DAY,
    updated_at: NOW - DAY,
    watching: 0,
    editable: true,
    ...over,
  };
}

function run(over: Json = {}): Json {
  return {
    id: "RUN1",
    rule_id: "01K00000000000000000000R01",
    rule_name: "Route requests",
    trigger: "request.created",
    entity: "request",
    entity_id: "REQ1",
    record: "REQ-12",
    site_id: SITE_1,
    step: 0,
    minutes: null,
    status: "done",
    plan: [],
    results: [
      {
        type: "raise_priority",
        status: "done",
        reason: null,
        op_ids: [],
        created: null,
        people: [],
      },
    ],
    error: null,
    attempts: 1,
    created_at: NOW - 3600_000,
    finished_at: NOW - 3600_000,
    ...over,
  };
}

interface Script {
  rules?: Json[];
  runs?: Json[];
  next?: string | null;
  respond?: (call: FakeCall) => FakeReply;
}

/** A scripted server for the automation routes. */
function script(state: Script) {
  return (call: FakeCall): FakeReply => {
    const custom = state.respond?.(call);
    if (custom) return custom;
    if (call.path === "/api/automations" && call.method === "GET") {
      return { status: 200, body: { rules: state.rules ?? [], reader: READER } };
    }
    const runs = /^\/api\/automations\/([^/?]+)\/runs/.exec(call.path);
    if (runs && call.method === "GET") {
      const status = new URL(`http://x${call.path}`).searchParams.get("status");
      const list = (state.runs ?? []).filter((r) => !status || r.status === status);
      return { status: 200, body: { runs: list, next: state.next ?? null } };
    }
    const one = /^\/api\/automations\/([^/?]+)$/.exec(call.path);
    if (one && call.method === "GET") {
      const found = (state.rules ?? []).find((r) => r.id === one[1]);
      return found
        ? { status: 200, body: { rule: found } }
        : { status: 404, body: { error: "not_found" } };
    }
    return undefined;
  };
}

async function seed(rig: AdminRig, entity: string, payload: Json): Promise<string> {
  const id = rig.system.newId();
  await testkit.pushAccepted(rig.authority, rig.system, [
    await rig.system.op(entity, id, "create", payload),
  ]);
  rig.clock.advance(1000);
  await rig.loop.syncNow();
  return id;
}

/** The world a rule refers to: a machine, a category, a team, a template, a shift and a technician. */
async function fixtures(rig: AdminRig) {
  const asset = await seed(rig, "asset", { site_id: SITE_1, name: "Press 1", code: "A-1" });
  const category = await seed(rig, "category", { name: "Electrical", applies_to: "work_order" });
  const team = await seed(rig, "team", { site_id: SITE_1, name: "Mechanics", member_ids: [] });
  const template = await seed(rig, "work_order_template", {
    site_id: SITE_1,
    name: "Inspect machine",
    title: "Inspect",
  });
  const shift = await seed(rig, "shift", {
    site_id: SITE_1,
    name: "Day",
    starts: "07:00",
    ends: "15:30",
    days: [1, 2, 3, 4, 5],
  });
  const tom = await seed(rig, "person", { name: "Tom Tech" });
  await seed(rig, "membership", { person_id: tom, site_id: SITE_1, role: "technician" });
  return { asset, category, team, template, shift, tom };
}

function mount(rig: AdminRig, api: AutomationApi, path: string) {
  return render(
    <rig.App
      path={path}
      routes={
        <>
          <Route
            path="/settings/automations"
            element={
              <AutomationApiContext.Provider value={api}>
                <AutomationsPage />
              </AutomationApiContext.Provider>
            }
          />
          <Route
            path="/settings/automations/:id"
            element={
              <AutomationApiContext.Provider value={api}>
                <AutomationPage />
              </AutomationApiContext.Provider>
            }
          />
          <Route path="/settings/categories" element={<CategoriesPage />} />
        </>
      }
    />,
  );
}

/** A rig, an automation client over a scripted fetch, and the calls it recorded. */
async function setup(seedNo: number, state: Script, role: "admin" | "manager" = "manager") {
  const rig = await createAdminRig(seedNo, { role, systemWrites: true });
  const fake = fakeFetch(script(state));
  return { rig, api: new AutomationApi({ fetch: fake.fetch }), calls: fake.calls };
}

function setOnline(value: boolean): void {
  Object.defineProperty(globalThis.navigator, "onLine", { configurable: true, get: () => value });
}

beforeEach(async () => {
  setOnline(true);
  await activateLocale("en");
});
afterEach(() => {
  clearSessionToken();
  setOnline(true);
  vi.restoreAllMocks();
});

describe("the list (contracts §119.19)", () => {
  it("a row per rule: the name, the site, the trigger in words, N actions, the chip, the last run, Watching N", async () => {
    const { rig, api } = await setup(401, {
      rules: [
        rule({
          last_run_at: NOW - 3600_000,
          actions: [
            { type: "raise_priority", priority: "high" },
            { type: "notify", to: [{ role: "site_managers" }], note: null },
          ],
        }),
        rule({
          id: "R2",
          name: "Unassigned",
          position: 2,
          trigger: {
            kind: "wait",
            wait: "work_order.unassigned",
            after_min: 15,
            repeat_min: null,
            repeat_max: 0,
          },
          watching: 3,
        }),
        rule({
          id: "R3",
          name: "Flooded",
          position: 3,
          active: false,
          paused_reason: "flood",
          trigger: { kind: "event", event: "downtime.started" },
        }),
        rule({ id: "R4", name: "Quiet", position: 4, active: false }),
      ],
    });
    mount(rig, api, "/settings/automations");
    const rows = await screen.findAllByTestId("automation-row");
    expect(rows.map((r) => r.textContent)).toEqual([
      "Route requests",
      "Unassigned",
      "Flooded",
      "Quiet",
    ]);
    const row = (n: number) => rows[n]?.closest("tr") as HTMLElement;
    expect(row(0).textContent).toContain("Site 1");
    expect(row(0).textContent).toContain("When a request is created");
    expect(row(0).textContent).toContain("2 actions");
    expect(within(row(0)).getByTestId("automation-chip").textContent).toBe("On");
    expect(row(1).textContent).toContain("When a work order has had no assignee for 15 min");
    expect(row(1).textContent).toContain("1 action");
    expect(within(row(1)).getByTestId("automation-watching").textContent).toBe("Watching 3");
    expect(within(row(2)).getByTestId("automation-chip").textContent).toBe(
      "Switched off: it fired too often",
    );
    expect(within(row(3)).getByTestId("automation-chip").textContent).toBe("Off");
    expect(rows[0]?.getAttribute("href")).toBe("/settings/automations/01K00000000000000000000R01");
    expect(screen.getByTestId("automation-new")).toBeTruthy();
    expect(screen.getByTestId("automation-preset")).toBeTruthy();
  });

  it("an empty list says so; the reader's notice stands above", async () => {
    const { rig, api } = await setup(402, { rules: [] });
    mount(rig, api, "/settings/automations");
    expect(await screen.findByText("No rules yet")).toBeTruthy();
  });

  it("the switch changes the rule and reloads", async () => {
    let active = true;
    const { rig, api, calls } = await setup(403, {
      respond: (call) => {
        if (call.method === "GET" && call.path === "/api/automations") {
          return { status: 200, body: { rules: [rule({ active })], reader: READER } };
        }
        if (call.method === "PATCH") {
          active = (call.body as { active: boolean }).active;
          return { status: 200, body: { rule: rule({ active }) } };
        }
        return undefined;
      },
    });
    mount(rig, api, "/settings/automations");
    const toggle = await screen.findByTestId("automation-switch");
    expect((toggle as HTMLInputElement).checked).toBe(true);
    fireEvent.click(toggle);
    await waitFor(() => expect(screen.getByTestId("automation-chip").textContent).toBe("Off"));
    const patch = calls.find((c) => c.method === "PATCH");
    expect(patch?.path).toBe("/api/automations/01K00000000000000000000R01");
    expect(patch?.body).toEqual({ active: false });
  });

  it("Up and Down send the new order of the rules the person may change; the ends are disabled", async () => {
    const { rig, api, calls } = await setup(404, {
      rules: [
        rule({ id: "A", name: "A", position: 1 }),
        rule({ id: "B", name: "B", position: 2 }),
        rule({ id: "C", name: "C", position: 3 }),
      ],
      respond: (call) =>
        call.method === "POST" && call.path === "/api/automations/order"
          ? {
              status: 200,
              body: {
                rules: (call.body as { ids: string[] }).ids.map((id, i) =>
                  rule({ id, name: id, position: i + 1 }),
                ),
              },
            }
          : undefined,
    });
    mount(rig, api, "/settings/automations");
    await screen.findAllByTestId("automation-row");
    const ups = screen.getAllByTestId("automation-up") as HTMLButtonElement[];
    const downs = screen.getAllByTestId("automation-down") as HTMLButtonElement[];
    expect(ups[0]?.disabled).toBe(true);
    expect(downs[2]?.disabled).toBe(true);
    fireEvent.click(downs[0] as HTMLElement);
    await waitFor(() =>
      expect(calls.find((c) => c.path === "/api/automations/order")?.body).toEqual({
        ids: ["B", "A", "C"],
      }),
    );
    await waitFor(() =>
      expect(screen.getAllByTestId("automation-row").map((r) => r.textContent)).toEqual([
        "B",
        "A",
        "C",
      ]),
    );
  });

  it("a manager sees an administrator's organization-wide rule without controls", async () => {
    const { rig, api } = await setup(405, {
      rules: [
        rule({ id: "ORG", name: "Everywhere", site_id: null, editable: false }),
        rule({ id: "MINE", name: "Mine", position: 2 }),
      ],
    });
    mount(rig, api, "/settings/automations");
    const rows = await screen.findAllByTestId("automation-row");
    const org = rows[0]?.closest("tr") as HTMLElement;
    expect(org.textContent).toContain("All sites");
    expect(within(org).queryByTestId("automation-switch")).toBeNull();
    expect(within(org).queryByTestId("automation-up")).toBeNull();
    expect(within(org).getByTestId("automation-readonly").textContent).toBe(
      "An administrator's rule",
    );
    const mine = rows[1]?.closest("tr") as HTMLElement;
    expect(within(mine).getByTestId("automation-switch")).toBeTruthy();
    // the only rule the person may move cannot move
    expect((within(mine).getByTestId("automation-up") as HTMLButtonElement).disabled).toBe(true);
    expect((within(mine).getByTestId("automation-down") as HTMLButtonElement).disabled).toBe(true);
  });

  it("offline: the note, the buttons disabled, nothing asked of the server", async () => {
    setOnline(false);
    const { rig, api, calls } = await setup(406, { rules: [rule()] });
    mount(rig, api, "/settings/automations");
    expect((await screen.findByTestId("automations-offline")).textContent).toBe(
      "Automations are kept on the server: connect to see or change them.",
    );
    expect((screen.getByTestId("automation-new") as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByTestId("automation-preset") as HTMLButtonElement).disabled).toBe(true);
    expect(calls).toEqual([]);
  });

  it("below manager the screen is for managers and administrators only", async () => {
    const rig = await createAdminRig(407, { role: "technician" });
    const fake = fakeFetch(script({ rules: [rule()] }));
    mount(rig, new AutomationApi({ fetch: fake.fetch }), "/settings/automations");
    expect(await screen.findByText("Managers and admins only")).toBeTruthy();
    expect(fake.calls).toEqual([]);
  });
});

describe("the presets fill the form and save nothing (contracts §119.20)", () => {
  it("Route requests, Line is down, Request waits and High priority unassigned", async () => {
    const { rig, api, calls } = await setup(410, { rules: [] });
    await fixtures(rig);
    mount(rig, api, "/settings/automations");
    await screen.findByText("No rules yet");
    const open = async (id: string) => {
      fireEvent.click(screen.getByTestId("automation-preset"));
      fireEvent.click(await screen.findByTestId(`automation-preset-${id}`));
      return await screen.findByTestId("automation-form");
    };
    const cancel = () =>
      fireEvent.click(within(screen.getByTestId("automation-form")).getByText("Cancel"));

    let form = await open("route");
    expect((screen.getByTestId("automation-name") as HTMLInputElement).value).toBe(
      "Route requests",
    );
    expect((screen.getByTestId("automation-trigger") as HTMLSelectElement).value).toBe(
      "event:request.created",
    );
    expect(within(form).getByTestId("automation-condition-asset_ids")).toBeTruthy();
    expect(
      within(form)
        .getAllByTestId("automation-action-type")
        .map((s) => (s as HTMLSelectElement).value),
    ).toEqual(["set_category", "notify"]);
    expect(within(form).getByTestId("automation-recipients").textContent).toContain(
      "The category's responsible person",
    );
    cancel();

    form = await open("line_down");
    expect((screen.getByTestId("automation-trigger") as HTMLSelectElement).value).toBe(
      "event:downtime.started",
    );
    expect(
      within(form)
        .getAllByTestId("automation-action-type")
        .map((s) => (s as HTMLSelectElement).value),
    ).toEqual(["create_work_order", "notify"]);
    expect(within(form).getByTestId("automation-recipients").textContent).toContain(
      "The site's managers",
    );
    cancel();

    form = await open("request_waits");
    expect((screen.getByTestId("automation-trigger") as HTMLSelectElement).value).toBe(
      "wait:request.new",
    );
    expect((screen.getByTestId("automation-after") as HTMLInputElement).value).toBe("30");
    expect((screen.getByTestId("automation-repeat") as HTMLInputElement).value).toBe("30");
    expect((screen.getByTestId("automation-times") as HTMLInputElement).value).toBe("2");
    expect(within(form).getByText("Watches what starts waiting from now on.")).toBeTruthy();
    cancel();

    form = await open("high_unassigned");
    expect((screen.getByTestId("automation-trigger") as HTMLSelectElement).value).toBe(
      "wait:work_order.unassigned",
    );
    expect((screen.getByTestId("automation-after") as HTMLInputElement).value).toBe("15");
    expect((screen.getByTestId("automation-repeat") as HTMLInputElement).value).toBe("30");
    expect((screen.getByTestId("automation-times") as HTMLInputElement).value).toBe("3");
    const priorities = within(form).getByTestId("automation-priorities");
    expect(
      [...priorities.querySelectorAll<HTMLInputElement>("input:checked")].map(
        (i) => i.dataset.value,
      ),
    ).toEqual(["high", "critical"]);
    cancel();

    // nothing was saved
    expect(calls.filter((c) => c.method !== "GET")).toEqual([]);
  });
});

describe("the editor (contracts §119.20)", () => {
  it("errors stand under their fields before anything is sent", async () => {
    const { rig, api, calls } = await setup(420, { rules: [] });
    await fixtures(rig);
    mount(rig, api, "/settings/automations");
    await screen.findByText("No rules yet");
    fireEvent.click(screen.getByTestId("automation-preset"));
    fireEvent.click(await screen.findByTestId("automation-preset-route"));
    const form = await screen.findByTestId("automation-form");
    fireEvent.change(screen.getByTestId("automation-name"), { target: { value: "" } });
    fireEvent.click(screen.getByTestId("automation-save"));
    expect(await within(form).findByText("Enter a name.")).toBeTruthy();
    expect(within(form).getByText("Choose at least one, or remove this condition.")).toBeTruthy();
    expect(within(form).getByText("Choose a category from the list.")).toBeTruthy();
    expect(calls.filter((c) => c.method === "POST")).toEqual([]);
  });

  it("a good rule is sent as the section's body; the list reloads", async () => {
    let made = false;
    const { rig, api, calls } = await setup(421, {
      respond: (call) => {
        if (call.method === "POST" && call.path === "/api/automations") {
          made = true;
          return { status: 201, body: { rule: rule({ name: "Routing" }) } };
        }
        if (call.method === "GET" && call.path === "/api/automations") {
          return {
            status: 200,
            body: { rules: made ? [rule({ name: "Routing" })] : [], reader: READER },
          };
        }
        return undefined;
      },
    });
    const f = await fixtures(rig);
    mount(rig, api, "/settings/automations");
    await screen.findByText("No rules yet");
    fireEvent.click(screen.getByTestId("automation-preset"));
    fireEvent.click(await screen.findByTestId("automation-preset-route"));
    const form = await screen.findByTestId("automation-form");
    fireEvent.change(screen.getByTestId("automation-name"), { target: { value: " Routing " } });
    fireEvent.change(screen.getByTestId("automation-site"), { target: { value: SITE_1 } });
    fireEvent.change(within(form).getByTestId("automation-asset-add"), {
      target: { value: f.asset },
    });
    expect(within(form).getByTestId("automation-assets").textContent).toContain("A-1 Press 1");
    fireEvent.change(within(form).getByTestId("automation-set-category"), {
      target: { value: f.category },
    });
    fireEvent.change(within(form).getByTestId("automation-note"), {
      target: { value: "Look at {number}" },
    });
    fireEvent.click(screen.getByTestId("automation-save"));
    await waitFor(() => expect(made).toBe(true));
    const post = calls.find((c) => c.method === "POST")?.body;
    expect(post).toEqual({
      name: "Routing",
      site_id: SITE_1,
      active: true,
      trigger: { kind: "event", event: "request.created" },
      conditions: { asset_ids: [f.asset] },
      actions: [
        { type: "set_category", category_id: f.category },
        { type: "notify", to: [{ category_responsible: true }], note: "Look at {number}" },
      ],
    });
    await waitFor(() => expect(screen.queryByTestId("automation-form")).toBeNull());
    expect((await screen.findAllByTestId("automation-row")).map((r) => r.textContent)).toEqual([
      "Routing",
    ]);
  });

  it("the server's refusals stand under their fields, in words", async () => {
    const { rig, api } = await setup(422, {
      rules: [],
      respond: (call) =>
        call.method === "POST" && call.path === "/api/automations"
          ? {
              status: 400,
              body: {
                error: "invalid",
                errors: [
                  { path: "name", code: "name_taken" },
                  { path: "actions.0.to", code: "person_not_at_site" },
                  { path: "conditions.shift_id", code: "shift_unknown" },
                  { path: "trigger.after_min", code: "after_out_of_range" },
                  { path: "actions.1.note", code: "note_placeholder" },
                ],
              },
            }
          : undefined,
    });
    const f = await fixtures(rig);
    mount(rig, api, "/settings/automations");
    await screen.findByText("No rules yet");
    fireEvent.click(screen.getByTestId("automation-new"));
    const form = await screen.findByTestId("automation-form");
    fireEvent.change(screen.getByTestId("automation-trigger"), {
      target: { value: "wait:work_order.unassigned" },
    });
    fireEvent.change(screen.getByTestId("automation-name"), { target: { value: "Escalate" } });
    fireEvent.click(screen.getByTestId("automation-action-add"));
    fireEvent.change(within(form).getByTestId("automation-assign-person"), {
      target: { value: f.tom },
    });
    fireEvent.click(screen.getByTestId("automation-save"));
    expect(
      await within(form).findByText("Another rule of this site already has that name."),
    ).toBeTruthy();
    expect(within(form).getByText("Choose a person who works at this site.")).toBeTruthy();
    expect(within(form).getByText("Enter a time between 5 and 43200 minutes.")).toBeTruthy();
    expect(within(form).getByText("Choose a shift of this site.")).toBeTruthy();
  });

  it("a full scope is refused in words that name the scope (review I)", async () => {
    let scope = "site";
    const { rig, api } = await setup(424, {
      rules: [],
      respond: (call) =>
        call.method === "POST" && call.path === "/api/automations"
          ? {
              status: 409,
              body: { error: "too_many", max: 50, scope, site_id: scope === "org" ? null : SITE_1 },
            }
          : undefined,
    });
    const f = await fixtures(rig);
    mount(rig, api, "/settings/automations");
    await screen.findByText("No rules yet");
    fireEvent.click(screen.getByTestId("automation-new"));
    const form = await screen.findByTestId("automation-form");
    fireEvent.change(screen.getByTestId("automation-trigger"), {
      target: { value: "wait:work_order.unassigned" },
    });
    fireEvent.change(screen.getByTestId("automation-name"), { target: { value: "Escalate" } });
    fireEvent.click(screen.getByTestId("automation-action-add"));
    fireEvent.change(within(form).getByTestId("automation-assign-person"), {
      target: { value: f.tom },
    });
    fireEvent.click(screen.getByTestId("automation-save"));
    expect(
      await within(form).findByText("There are already 50 rules for this site. Delete one first."),
    ).toBeTruthy();
    scope = "org";
    fireEvent.click(screen.getByTestId("automation-save"));
    expect(
      await within(form).findByText("There are already 50 rules for all sites. Delete one first."),
    ).toBeTruthy();
  });

  it("only what the trigger allows is offered; changing it drops what no longer fits; a manager cannot choose all sites", async () => {
    const { rig, api } = await setup(423, { rules: [] });
    await fixtures(rig);
    mount(rig, api, "/settings/automations");
    await screen.findByText("No rules yet");
    fireEvent.click(screen.getByTestId("automation-new"));
    const form = await screen.findByTestId("automation-form");
    const site = screen.getByTestId("automation-site") as HTMLSelectElement;
    expect([...site.options].map((o) => o.textContent)).toEqual(["Site 1", "Site 2"]);
    const adds = (testId: string) =>
      [...(within(form).getByTestId(testId) as HTMLSelectElement).options]
        .map((o) => o.value)
        .filter(Boolean);
    // a request: no "type", no "status"
    expect(adds("automation-condition-add")).toEqual([
      "asset_ids",
      "category_ids",
      "priorities",
      "shift_id",
    ]);
    fireEvent.change(within(form).getByTestId("automation-condition-add"), {
      target: { value: "priorities" },
    });
    fireEvent.click(screen.getByTestId("automation-action-add"));
    const types = () =>
      [
        ...(within(form).getAllByTestId("automation-action-type")[0] as HTMLSelectElement).options,
      ].map((o) => o.value);
    expect(types()).toEqual(["raise_priority", "set_category", "notify"]);
    // a downtime: reasons, not priorities; and create_work_order
    fireEvent.change(screen.getByTestId("automation-trigger"), {
      target: { value: "event:downtime.started" },
    });
    expect(within(form).queryByTestId("automation-condition-priorities")).toBeNull();
    expect(adds("automation-condition-add")).toEqual(["asset_ids", "downtime_reasons", "shift_id"]);
    expect(within(form).queryAllByTestId("automation-action")).toHaveLength(0);
    fireEvent.click(screen.getByTestId("automation-action-add"));
    expect(types()).toEqual(["create_work_order", "notify"]);
  });
});

describe("the modules that are off (contracts §119.2)", () => {
  it("parts, teams and shifts off: the stock and purchase order triggers, the team action and recipients and the shift condition are not offered", async () => {
    const { rig, api } = await setup(424, { rules: [] });
    await fixtures(rig);
    const org = [...rig.authority.store.scan("org")][0];
    await testkit.pushAccepted(rig.authority, rig.system, [
      await rig.system.op("org", org?.entity_id ?? "", "update", {
        settings: { modules: { parts: false, teams: false, shifts: false } },
      }),
    ]);
    rig.clock.advance(1000);
    await rig.loop.syncNow();
    mount(rig, api, "/settings/automations");
    await screen.findByText("No rules yet");
    fireEvent.click(screen.getByTestId("automation-new"));
    const form = await screen.findByTestId("automation-form");
    const trigger = within(form).getByTestId("automation-trigger") as HTMLSelectElement;
    const values = [...trigger.options].map((o) => o.value);
    expect(values).toContain("event:request.created");
    expect(values).not.toContain("event:part.below_min");
    expect(values).not.toContain("wait:purchase_order.submitted");
    fireEvent.change(trigger, { target: { value: "wait:work_order.unassigned" } });
    const conditions = [
      ...(within(form).getByTestId("automation-condition-add") as HTMLSelectElement).options,
    ].map((o) => o.value);
    expect(conditions).not.toContain("shift_id");
    fireEvent.click(within(form).getByTestId("automation-action-add"));
    fireEvent.click(within(form).getByTestId("automation-action-add"));
    const types = [
      ...(within(form).getAllByTestId("automation-action-type")[0] as HTMLSelectElement).options,
    ].map((o) => o.value);
    expect(types).not.toContain("set_team");
  });
});

describe("where an organization-wide rule works (contracts §119.4; review D)", () => {
  const ID = "01K00000000000000000000R01";
  const orgRule = (over: Json = {}) =>
    rule({
      id: ID,
      name: "Everywhere",
      site_id: null,
      works_at: [{ id: SITE_1, name: "Site 1" }],
      works_everywhere: false,
      ...over,
    });

  it("the list says quietly when an organization-wide rule's owner is not at every site, and nothing otherwise", async () => {
    const { rig, api } = await setup(405, {
      rules: [
        orgRule(),
        orgRule({ id: "ALL", name: "All of them", position: 2, works_everywhere: true }),
        rule({ id: "ONE", name: "One site", position: 3 }),
      ],
    });
    mount(rig, api, "/settings/automations");
    const rows = await screen.findAllByTestId("automation-row");
    const row = (n: number) => rows[n]?.closest("tr") as HTMLElement;
    expect(within(row(0)).getByTestId("automation-scope-note").textContent).toBe(
      "Only where Mia Manager has a role",
    );
    expect(within(row(1)).queryByTestId("automation-scope-note")).toBeNull();
    expect(within(row(2)).queryByTestId("automation-scope-note")).toBeNull();
  });

  it("a rule's page names the sites where it works; a rule of one site has no such line; Spanish", async () => {
    const { rig, api } = await setup(406, {
      rules: [
        orgRule({
          works_at: [
            { id: SITE_1, name: "Site 1" },
            { id: "S2", name: "Plant 2" },
          ],
        }),
      ],
    });
    mount(rig, api, `/settings/automations/${ID}`);
    const line = await screen.findByTestId("automation-works-at");
    expect(line.textContent).toBe("Site 1, Plant 2 — the sites where Mia Manager has a role");
    await act(async () => {
      await activateLocale("es");
    });
    await waitFor(() =>
      expect(screen.getByTestId("automation-works-at").textContent).toBe(
        "Site 1, Plant 2 — los sitios donde Mia Manager tiene un rol",
      ),
    );
  });

  it("a rule of one site has no «Works at» line", async () => {
    const { rig, api } = await setup(407, { rules: [rule({ id: ID })] });
    mount(rig, api, `/settings/automations/${ID}`);
    await screen.findByTestId("automation-facts");
    expect(screen.queryByTestId("automation-works-at")).toBeNull();
  });

  it("Try on a record that is at a site outside the owner's says so", async () => {
    const { rig, api } = await setup(408, {
      rules: [orgRule()],
      respond: (call) =>
        call.method === "POST" && call.path.endsWith("/try")
          ? { status: 200, body: { matches: false, why: "owner_scope", actions: [], wait: null } }
          : undefined,
    });
    const f = await fixtures(rig);
    const req = await seed(rig, "request", {
      site_id: SITE_1,
      title: "Sparks",
      status: "new",
      priority: "low",
      reporter_id: f.tom,
    });
    const number = String(rig.authority.store.get("request", req)?.fields.number);
    mount(rig, api, `/settings/automations/${ID}`);
    fireEvent.change(await screen.findByTestId("automation-try-input"), {
      target: { value: number },
    });
    fireEvent.click(screen.getByTestId("automation-try"));
    await waitFor(() =>
      expect(screen.getByTestId("automation-try-result").textContent).toContain(
        "The rule's owner has no role at this record's site, so the rule does not work there.",
      ),
    );
  });
});

describe("one rule's page (contracts §119.19)", () => {
  const ID = "01K00000000000000000000R01";

  it("the rule in words, the owner, the run log with its filter and Load more", async () => {
    const f0 = await setup(430, {
      rules: [
        rule({
          trigger: {
            kind: "wait",
            wait: "request.new",
            after_min: 30,
            repeat_min: 30,
            repeat_max: 2,
          },
          conditions: { priorities: ["high", "critical"] },
          actions: [
            { type: "raise_priority", priority: "critical" },
            { type: "notify", to: [{ role: "site_managers" }], note: "Look at {number}" },
          ],
          watching: 2,
          last_run_at: NOW - 3600_000,
        }),
      ],
      runs: [
        run(),
        run({
          id: "RUN2",
          status: "failed",
          results: [
            {
              type: "raise_priority",
              status: "failed",
              reason: "owner_not_allowed: role_switch_off: x",
              op_ids: [],
              created: null,
              people: [],
            },
          ],
        }),
        run({
          id: "RUN3",
          status: "skipped",
          error: "owner_gone",
          results: [],
        }),
      ],
      next: "1000.RUN3",
    });
    const { rig, api, calls } = f0;
    mount(rig, api, `/settings/automations/${ID}`);
    const facts = await screen.findByTestId("automation-facts");
    expect(screen.getByTestId("automation-trigger-text").textContent).toBe(
      "When a request has been new for 30 min Repeats every 30 min, up to 2 times.",
    );
    expect(facts.textContent).toContain("Priority: High, Critical");
    const actions = screen.getByTestId("automation-actions").textContent;
    expect(actions).toContain("Raise the priority to Critical");
    expect(actions).toContain("Notify The site's managers: “Look at {number}”");
    expect(screen.getByTestId("automation-owner").textContent).toBe("Mia Manager");
    expect(screen.getByTestId("automation-watching").textContent).toBe("Watching 2");
    expect(screen.queryByTestId("automation-owner-warning")).toBeNull();

    const log = await screen.findByTestId("automation-log");
    const runs = within(log).getAllByTestId("automation-run");
    expect(runs).toHaveLength(3);
    expect(
      within(runs[0] as HTMLElement)
        .getByTestId("automation-run-record")
        .getAttribute("href"),
    ).toBe("/requests/REQ1");
    expect(runs[0]?.textContent).toContain("Done");
    expect(runs[1]?.textContent).toContain("Failed");
    expect(runs[1]?.textContent).toContain(
      "its owner may not make this change (role_switch_off: x)",
    );
    expect(runs[2]?.textContent).toContain("Skipped");
    expect(runs[2]?.textContent).toContain("its owner can no longer make these changes");

    // the filter asks the server; Load more continues
    fireEvent.click(screen.getByTestId("automation-filter-failed"));
    await waitFor(() => expect(calls.some((c) => c.path.includes("status=failed"))).toBe(true));
    await waitFor(() => expect(screen.getAllByTestId("automation-run")).toHaveLength(1));
    fireEvent.click(screen.getByTestId("automation-filter-all"));
    await waitFor(() => expect(screen.getAllByTestId("automation-run")).toHaveLength(3));
    fireEvent.click(await screen.findByTestId("automation-load-more"));
    await waitFor(() => expect(calls.some((c) => c.path.includes("before=1000.RUN3"))).toBe(true));
  });

  it("a warning when the owner can no longer make these changes; Edit, Switch and Delete only when editable", async () => {
    const { rig, api } = await setup(431, {
      rules: [rule({ owner_ok: false, owner_name: "Mia Manager" })],
    });
    mount(rig, api, `/settings/automations/${ID}`);
    const warning = await screen.findByTestId("automation-owner-warning");
    expect(warning.textContent).toContain(
      "Mia Manager can no longer make the changes this rule makes",
    );
    expect(screen.getByTestId("automation-edit")).toBeTruthy();
    expect(screen.getByTestId("automation-toggle").textContent).toBe("Switch off");
    expect(screen.getByTestId("automation-delete")).toBeTruthy();

    const other = await setup(432, { rules: [rule({ editable: false, site_id: null })] });
    mount(other.rig, other.api, `/settings/automations/${ID}`);
    expect((await screen.findAllByTestId("automation-readonly")).length).toBeGreaterThan(0);
    expect(screen.queryAllByTestId("automation-edit")).toHaveLength(1);
  });

  it("Delete asks first, then deletes and says so", async () => {
    let deleted = false;
    const { rig, api, calls } = await setup(433, {
      rules: [rule()],
      respond: (call) => {
        if (call.method === "DELETE") {
          deleted = true;
          return { status: 204 };
        }
        return undefined;
      },
    });
    mount(rig, api, `/settings/automations/${ID}`);
    fireEvent.click(await screen.findByTestId("automation-delete"));
    const dialog = await screen.findByTestId("automation-delete-dialog");
    expect(dialog.textContent).toContain("Delete Route requests?");
    expect(deleted).toBe(false);
    fireEvent.click(within(dialog).getByTestId("automation-delete-confirm"));
    expect(await screen.findByText("Rule deleted")).toBeTruthy();
    expect(calls.find((c) => c.method === "DELETE")?.path).toBe(`/api/automations/${ID}`);
  });

  it("a rule that is not there says so", async () => {
    const { rig, api } = await setup(434, { rules: [] });
    mount(rig, api, `/settings/automations/${ID}`);
    expect(await screen.findByText("Rule not found")).toBeTruthy();
  });
});

describe("the words of a skipped run (contracts §119.11; reviews A, G)", () => {
  const ID = "01K00000000000000000000R01";

  it("a run whose record no longer matches the rule says so", async () => {
    const { rig, api } = await setup(409, {
      rules: [rule()],
      runs: [run({ id: "RUN9", status: "skipped", error: "no_longer_matches", results: [] })],
    });
    mount(rig, api, `/settings/automations/${ID}`);
    const log = await screen.findByTestId("automation-log");
    const lines = within(log).getAllByTestId("automation-run");
    expect(lines[0]?.textContent).toContain("Skipped");
    expect(lines[0]?.textContent).toContain("the record no longer matches the rule");
  });

  it("a run cut by the cap says it was over the limit and is not tried again (review A)", async () => {
    const { rig, api } = await setup(410, {
      rules: [rule()],
      runs: [run({ id: "RUN8", status: "skipped", error: "rate_limited", results: [] })],
    });
    mount(rig, api, `/settings/automations/${ID}`);
    const log = await screen.findByTestId("automation-log");
    const text = within(log).getAllByTestId("automation-run")[0]?.textContent ?? "";
    expect(text).toContain("Skipped");
    expect(text).toContain(
      "over the limit of 60 runs a minute, so it was skipped and is not tried again",
    );
    expect(text).not.toContain("it fired too often");
  });
});

describe("Try on a record (contracts §119.18)", () => {
  const ID = "01K00000000000000000000R01";

  it("a number resolved in the replica; what each action would do, or why the rule does not match", async () => {
    let answer: Json = {
      matches: true,
      why: null,
      actions: [],
      wait: null,
    };
    const { rig, api, calls } = await setup(440, {
      rules: [rule()],
      respond: (call) =>
        call.method === "POST" && call.path.endsWith("/try")
          ? { status: 200, body: answer }
          : undefined,
    });
    const f = await fixtures(rig);
    const req = await seed(rig, "request", {
      site_id: SITE_1,
      title: "Sparks",
      status: "new",
      priority: "low",
      reporter_id: f.tom,
    });
    // the server numbers the request as it accepts it; the device knows it after the next sync
    const number = String(rig.authority.store.get("request", req)?.fields.number);
    expect(number).toMatch(/^REQ-/);
    mount(rig, api, `/settings/automations/${ID}`);
    const input = await screen.findByTestId("automation-try-input");
    // a number the device does not know is not sent
    fireEvent.change(input, { target: { value: "REQ-99" } });
    fireEvent.click(screen.getByTestId("automation-try"));
    expect((await screen.findByTestId("automation-try-problem")).textContent).toContain(
      "No Request with that number",
    );
    expect(calls.some((c) => c.path.endsWith("/try"))).toBe(false);

    answer = {
      matches: true,
      why: null,
      wait: null,
      actions: [
        { type: "set_category", would: "do", reason: null, detail: { category_id: f.category } },
        { type: "raise_priority", would: "do", reason: null, detail: { priority: "high" } },
        {
          type: "notify",
          would: "do",
          reason: null,
          detail: { people: [{ id: f.tom, name: "Tom Tech" }], cut: false, note: null },
        },
        { type: "set_team", would: "skip", reason: "already_set", detail: null },
      ],
    };
    fireEvent.change(input, { target: { value: ` ${number.toLowerCase()} ` } });
    fireEvent.click(screen.getByTestId("automation-try"));
    const result = await screen.findByTestId("automation-try-result");
    expect(calls.find((c) => c.path.endsWith("/try"))?.body).toEqual({
      entity: "request",
      id: req,
    });
    expect(result.textContent).toContain("The rule matches this record.");
    const lines = within(screen.getByTestId("automation-try-actions")).getAllByRole("listitem");
    expect(lines.map((l) => l.textContent)).toEqual([
      "Would set the category Electrical",
      "Would raise the priority to High",
      "Would tell Tom Tech",
      "Would skip: already set",
    ]);

    answer = { matches: false, why: "priorities", actions: [], wait: null };
    fireEvent.click(screen.getByTestId("automation-try"));
    await waitFor(() =>
      expect(screen.getByTestId("automation-try-result").textContent).toContain("does not match"),
    );
    expect(screen.getByTestId("automation-try-result").textContent).toContain(
      "The condition “Priority” does not hold for this record.",
    );

    answer = {
      matches: true,
      why: null,
      actions: [],
      wait: { in_state: true, from_now_on: true, fires_at: NOW + 1800_000 },
    };
    fireEvent.click(screen.getByTestId("automation-try"));
    expect((await screen.findByTestId("automation-try-fires")).textContent).toContain(
      "It would first fire at",
    );
  });
});

describe("Spanish and the Categories line (contracts §119.19, §119.21)", () => {
  it("the page, the chip and the sentences follow the language", async () => {
    await activateLocale("es");
    const { rig, api } = await setup(450, {
      rules: [
        rule({
          watching: 1,
          trigger: {
            kind: "wait",
            wait: "request.new",
            after_min: 30,
            repeat_min: null,
            repeat_max: 0,
          },
        }),
      ],
    });
    mount(rig, api, "/settings/automations");
    expect(await screen.findAllByText("Automatizaciones")).not.toHaveLength(0);
    const row = (await screen.findByTestId("automation-row")).closest("tr") as HTMLElement;
    expect(row.textContent).toContain("Cuando una solicitud lleva 30 min nueva");
    expect(within(row).getByTestId("automation-watching").textContent).toBe("Vigilando 1");
    expect(within(row).getByTestId("automation-chip").textContent).toBe("Activa");
    expect(screen.getByTestId("automation-preset").textContent).toBe("Desde un modelo");
  });

  it("Settings → Categories points routing by asset or site to Automations", async () => {
    const { rig, api } = await setup(451, { rules: [] });
    mount(rig, api, "/settings/categories");
    const hint = await screen.findByTestId("category-automations-hint");
    expect(hint.textContent).toBe("To route by asset or site, use Automations.");
    expect(within(hint).getByRole("link").getAttribute("href")).toBe("/settings/automations");
    await act(async () => {
      await activateLocale("es");
    });
    await waitFor(() =>
      expect(screen.getByTestId("category-automations-hint").textContent).toBe(
        "Para enrutar por activo o sitio, use Automatizaciones.",
      ),
    );
  });
});
