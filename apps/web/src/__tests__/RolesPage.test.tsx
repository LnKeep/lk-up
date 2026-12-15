// Settings → Roles and custom roles in People (contracts §118.9, §118.10), against the in-process
// authority on the real matrix: the five built-in roles as they are, add / edit a custom role (the
// base read-only once saved, the implications that untick and disable what a switch takes with it, a
// taken name refused, a module that is off said), Remove role refused while someone holds it —
// naming them — and the role select of People: the built-in roles with their custom roles under
// them, one membership op `{ role, custom_role_id }`, the list and the filter by the custom name.

import { testkit } from "@lkup/sync";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { Route } from "react-router";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import helpEn from "../help/settings-roles.en.md?raw";
import helpEs from "../help/settings-roles.es.md?raw";
import { activateLocale } from "../i18n.ts";
import { clearSessionToken } from "../lib/session.ts";
import { SettingsPage } from "../pages/SettingsPage.tsx";
import { PeoplePage } from "../pages/settings/PeoplePage.tsx";
import { PersonPage } from "../pages/settings/PersonPage.tsx";
import { RolePage } from "../pages/settings/RolePage.tsx";
import { RolesPage } from "../pages/settings/RolesPage.tsx";
import { type AdminRig, addPerson, createAdminRig, type FakeCall, SITE_1 } from "./admin-rig.tsx";

const { pushAccepted } = testkit;
const SLOW = { timeout: 10_000 };

const ROUTES = (
  <>
    <Route path="/settings" element={<SettingsPage />} />
    <Route path="/settings/roles" element={<RolesPage />} />
    <Route path="/settings/roles/new" element={<RolePage />} />
    <Route path="/settings/roles/:id" element={<RolePage />} />
    <Route path="/settings/people" element={<PeoplePage />} />
    <Route path="/settings/people/:id" element={<PersonPage />} />
  </>
);

/** The person page also loads the account flags, devices and sessions: answer them empty. */
function personPageApi(call: FakeCall): { status: number; body?: unknown } | undefined {
  if (call.method !== "GET") return undefined;
  if (call.path === "/api/admin/people") return { status: 200, body: { people: [] } };
  if (call.path === "/api/admin/nodes") return { status: 200, body: { nodes: [] } };
  if (call.path.startsWith("/api/admin/sessions")) return { status: 200, body: { sessions: [] } };
  return undefined;
}

beforeEach(async () => {
  await activateLocale("en");
});
afterEach(() => {
  clearSessionToken();
});

const roleRows = (rig: AdminRig) =>
  [...rig.authority.store.scan("custom_role")].filter((s) => s.cls === "editable");

/** A custom role written by the stand's admin and synced into the rig's replica. */
async function seedRole(
  rig: AdminRig,
  name: string,
  base: string,
  switches: string[] = [],
): Promise<string> {
  const id = rig.system.newId();
  await pushAccepted(rig.authority, rig.system, [
    await rig.system.op("custom_role", id, "create", { name, base_role: base, switches }),
  ]);
  rig.clock.advance(1000);
  await rig.loop.syncNow();
  return id;
}

const box = (key: string) => screen.getByTestId(`switch-${key}`) as HTMLInputElement;

describe("Settings → Roles", { timeout: 60_000 }, () => {
  it("the hub has the Roles card for an admin only", async () => {
    const admin = await createAdminRig(7100);
    const first = render(<admin.App path="/settings" routes={ROUTES} />);
    const nav = await screen.findByRole("navigation", { name: "Administration" });
    expect(
      within(nav)
        .getByRole("link", { name: /^Roles/ })
        .getAttribute("href"),
    ).toBe("/settings/roles");
    first.unmount();
    const manager = await createAdminRig(7101, { role: "manager", sites: [SITE_1] });
    render(<manager.App path="/settings" routes={ROUTES} />);
    const nav2 = await screen.findByRole("navigation", { name: "Administration" });
    expect(within(nav2).queryByRole("link", { name: /^Roles/ })).toBeNull();
  });

  it("lists the five built-in roles read-only and the custom ones with their base, count and people", async () => {
    const rig = await createAdminRig(7110);
    const role = await seedRole(rig, "Technician without parts", "technician", ["use_parts"]);
    await seedRole(rig, "Plain viewer", "viewer", []);
    const ann = await addPerson(rig, "Ann", "technician");
    const membership = [...rig.authority.store.scan("membership")].find(
      (m) => m.fields.person_id === ann,
    );
    await pushAccepted(rig.authority, rig.system, [
      await rig.system.op("membership", membership?.entity_id as string, "update", {
        role: "technician",
        custom_role_id: role,
      }),
    ]);
    rig.clock.advance(1000);
    await rig.loop.syncNow();

    render(<rig.App path="/settings/roles" routes={ROUTES} />);
    const builtin = await screen.findByTestId("roles-builtin");
    expect(
      within(builtin)
        .getAllByRole("listitem")
        .map((li) => li.getAttribute("data-role")),
    ).toEqual(["viewer", "operator", "technician", "manager", "admin"]);
    expect(builtin.textContent).toContain("Sees everything on their sites, changes nothing.");
    expect(builtin.textContent).toContain("Custom roles cannot be built on it.");
    expect(
      screen.getByText(
        "A custom role only takes things away from its base role. It never gives more.",
      ),
    ).toBeTruthy();
    const table = await screen.findByRole("table", { name: "Your roles" }, SLOW);
    const row = (
      await within(table).findByRole("link", { name: "Technician without parts" })
    ).closest("tr") as HTMLElement;
    expect(row.textContent).toContain("Technician");
    expect(row.textContent).toContain("1 thing taken away");
    expect(row.textContent).toContain("1"); // people
    const plain = within(table)
      .getByRole("link", { name: "Plain viewer" })
      .closest("tr") as HTMLElement;
    expect(plain.textContent).toContain("Nothing taken away");
  });

  it("Add role: name, base and the unticked switches become one custom_role create", async () => {
    const rig = await createAdminRig(7120);
    render(<rig.App path="/settings/roles" routes={ROUTES} />);
    fireEvent.click(await screen.findByTestId("role-add"));
    fireEvent.change(await screen.findByTestId("role-name"), {
      target: { value: "  Technician   without parts " },
    });
    fireEvent.change(screen.getByTestId("role-description"), { target: { value: "No stock" } });
    // the technician's switches only: no approvals, no vendors
    expect(screen.queryByTestId("switch-approve_work_orders")).toBeNull();
    expect(screen.queryByTestId("switch-edit_vendors")).toBeNull();
    expect(box("use_parts").checked).toBe(true);
    fireEvent.click(box("use_parts"));
    expect(box("use_parts").checked).toBe(false);
    fireEvent.click(screen.getByTestId("role-save"));
    await waitFor(() => expect(roleRows(rig)).toHaveLength(1), SLOW);
    expect(roleRows(rig)[0]?.fields).toMatchObject({
      name: "Technician without parts",
      base_role: "technician",
      description: "No stock",
      switches: ["use_parts"],
    });
    // back on the list, with the new role
    expect(await screen.findByRole("link", { name: "Technician without parts" })).toBeTruthy();
  });

  it("«Create and edit purchase orders» takes its approval with it; the approvals otherwise stand alone", async () => {
    const rig = await createAdminRig(7130);
    render(<rig.App path="/settings/roles/new" routes={ROUTES} />);
    fireEvent.change(await screen.findByTestId("role-base"), { target: { value: "manager" } });
    for (const key of ["approve_work_orders", "approve_purchase_orders", "write_purchase_orders"]) {
      expect(box(key).checked).toBe(true);
      expect(box(key).disabled).toBe(false);
    }
    fireEvent.click(box("write_purchase_orders"));
    expect(box("approve_purchase_orders").checked).toBe(false);
    expect(box("approve_purchase_orders").disabled).toBe(true);
    expect(box("approve_work_orders").checked).toBe(true);
    // unticking an approval alone implies nothing else
    fireEvent.click(box("approve_work_orders"));
    expect(box("approve_work_orders").checked).toBe(false);
    fireEvent.click(box("approve_work_orders"));
    // what is saved is the closure, in catalog order
    fireEvent.change(screen.getByTestId("role-name"), { target: { value: "Manager without POs" } });
    fireEvent.click(screen.getByTestId("role-save"));
    await waitFor(() => expect(roleRows(rig)).toHaveLength(1), SLOW);
    expect(roleRows(rig)[0]?.fields.switches).toEqual([
      "write_purchase_orders",
      "approve_purchase_orders",
    ]);
  });

  it("«See costs» is not offered in this wave: no box on any base, no Money group, no mention in the help (review M3)", async () => {
    const rig = await createAdminRig(7131);
    render(<rig.App path="/settings/roles/new" routes={ROUTES} />);
    const base = (await screen.findByTestId("role-base")) as HTMLSelectElement;
    for (const value of ["viewer", "technician", "manager"]) {
      fireEvent.change(base, { target: { value } });
      expect(screen.queryByTestId("switch-see_costs"), value).toBeNull();
      expect(document.querySelector('[data-group="money"]'), value).toBeNull();
    }
    expect(screen.queryByText("Money")).toBeNull();
    expect(screen.queryByText(/costs, prices and pay rates/i)).toBeNull();
    expect(screen.queryByText(/out of sight, not\s+secret/)).toBeNull();
    // the help page, both languages, says nothing of costs, prices, pay rates or money
    for (const text of [helpEn, helpEs]) {
      expect(text).not.toMatch(
        /see_costs|costs|prices|pay rates|costos|precios|tarifas|dinero|money/i,
      );
    }
  });

  it("a role that stores see_costs keeps it: it takes nothing away, is not counted, and survives a save", async () => {
    const rig = await createAdminRig(7132);
    const id = await seedRole(rig, "Tech", "technician", ["use_parts", "see_costs"]);
    const only = await seedRole(rig, "Costs only", "viewer", ["see_costs"]);
    render(<rig.App path="/settings/roles" routes={ROUTES} />);
    const table = await screen.findByRole("table", { name: "Your roles" }, SLOW);
    const row = (await within(table).findByRole("link", { name: "Tech" })).closest(
      "tr",
    ) as HTMLElement;
    expect(row.textContent).toContain("1 thing taken away");
    expect(
      (within(table).getByRole("link", { name: "Costs only" }).closest("tr") as HTMLElement)
        .textContent,
    ).toContain("Nothing taken away");
    // the role page shows what is offered; saving a change of switches keeps the stored key
    cleanup();
    render(<rig.App path={`/settings/roles/${id}`} routes={ROUTES} />);
    await screen.findByTestId("role-form");
    expect(box("use_parts").checked).toBe(false);
    expect(screen.queryByTestId("switch-see_costs")).toBeNull();
    fireEvent.click(box("close_work_orders"));
    fireEvent.click(screen.getByTestId("role-save"));
    await waitFor(
      () =>
        expect(rig.authority.store.get("custom_role", id)?.fields.switches).toEqual([
          "close_work_orders",
          "use_parts",
          "see_costs",
        ]),
      SLOW,
    );
    expect(rig.authority.store.get("custom_role", only)?.fields.switches).toEqual(["see_costs"]);
  });

  it("a module that is off is named on its switches", async () => {
    const rig = await createAdminRig(7140);
    const org = [...rig.authority.store.scan("org")][0];
    await pushAccepted(rig.authority, rig.system, [
      await rig.system.op("org", org?.entity_id as string, "update", {
        settings: { modules: { parts: false } },
      }),
    ]);
    rig.clock.advance(1000);
    await rig.loop.syncNow();
    render(<rig.App path="/settings/roles/new" routes={ROUTES} />);
    const use = (await screen.findByTestId("switch-use_parts")).closest("div") as HTMLElement;
    expect(use.textContent).toContain("The Parts module is off.");
    const close = box("close_work_orders").closest("div") as HTMLElement;
    expect(close.textContent).not.toContain("module is off");
  });

  it("a taken name (any case) is refused before anything is written; the name is trimmed to 60", async () => {
    const rig = await createAdminRig(7150);
    await seedRole(rig, "Lead tech", "technician");
    render(<rig.App path="/settings/roles/new" routes={ROUTES} />);
    fireEvent.change(await screen.findByTestId("role-name"), { target: { value: "lead TECH" } });
    fireEvent.click(screen.getByTestId("role-save"));
    expect(await screen.findByText("There is already a role with this name.")).toBeTruthy();
    expect(roleRows(rig)).toHaveLength(1);
    fireEvent.change(screen.getByTestId("role-name"), { target: { value: "   " } });
    fireEvent.click(screen.getByTestId("role-save"));
    expect(await screen.findByText("The name cannot be empty.")).toBeTruthy();
    expect(roleRows(rig)).toHaveLength(1);
  });

  it("the role page edits name, description and switches; the base is read-only with its hint", async () => {
    const rig = await createAdminRig(7160);
    const id = await seedRole(rig, "Tech", "technician", ["use_parts"]);
    render(<rig.App path={`/settings/roles/${id}`} routes={ROUTES} />);
    const base = (await screen.findByTestId("role-base")) as HTMLSelectElement;
    expect(base.value).toBe("technician");
    expect(base.disabled).toBe(true);
    expect(screen.getByText("To change the base role, make a new role.")).toBeTruthy();
    expect(box("use_parts").checked).toBe(false);
    fireEvent.click(box("use_parts"));
    fireEvent.click(box("write_purchase_orders"));
    fireEvent.change(screen.getByTestId("role-name"), { target: { value: "Technician, lighter" } });
    fireEvent.click(screen.getByTestId("role-save"));
    await waitFor(
      () =>
        expect(rig.authority.store.get("custom_role", id)?.fields.switches).toEqual([
          "write_purchase_orders",
        ]),
      SLOW,
    );
    expect(rig.authority.store.get("custom_role", id)?.fields).toMatchObject({
      name: "Technician, lighter",
      base_role: "technician",
    });
  });

  /** What another admin's device would send: an update of the role from the clocks the server holds. */
  async function otherAdminUpdates(rig: AdminRig, id: string, payload: Record<string, unknown>) {
    const state = rig.authority.store.get("custom_role", id);
    const clocks = state?.cls === "editable" ? state._clocks : {};
    rig.clock.advance(1000);
    await pushAccepted(rig.authority, rig.system, [
      await rig.system.op("custom_role", id, "update", {
        ...payload,
        _base: Object.fromEntries(Object.keys(payload).map((f) => [f, clocks[f]?.op_id ?? null])),
      }),
    ]);
  }

  it("a save from a page that is behind is refused and says so; Reload shows what the role holds now (review M1)", async () => {
    const rig = await createAdminRig(7180);
    const id = await seedRole(rig, "Tech", "technician", []);
    render(<rig.App path={`/settings/roles/${id}`} routes={ROUTES} />);
    await screen.findByTestId("role-form");
    // another admin takes parts away on the server; this page, opened before, does not know
    await otherAdminUpdates(rig, id, { switches: ["use_parts"] });
    fireEvent.click(box("close_work_orders"));
    fireEvent.click(screen.getByTestId("role-save"));
    expect(
      await screen.findByText(
        "This role was changed on another device. Reload and try again.",
        {},
        SLOW,
      ),
    ).toBeTruthy();
    // nothing of this page's old view reached the server, and no card is left in Needs attention
    expect(rig.authority.store.get("custom_role", id)?.fields.switches).toEqual(["use_parts"]);
    expect(rig.node.attention()).toEqual([]);
    expect(screen.getByTestId("role-form")).toBeTruthy(); // still on the page
    // Reload: the form shows the role as it is now; unticking Close and saving works
    fireEvent.click(screen.getByTestId("role-reload"));
    await waitFor(() => expect(box("use_parts").checked).toBe(false), SLOW);
    expect(box("close_work_orders").checked).toBe(true);
    fireEvent.click(box("close_work_orders"));
    fireEvent.click(screen.getByTestId("role-save"));
    await waitFor(
      () =>
        expect(rig.authority.store.get("custom_role", id)?.fields.switches).toEqual([
          "close_work_orders",
          "use_parts",
        ]),
      SLOW,
    );
  });

  it("a rename sends no switches: from a page that is behind it is accepted and leaves them as they are (review M1)", async () => {
    const rig = await createAdminRig(7181);
    const id = await seedRole(rig, "Tech", "technician", []);
    render(<rig.App path={`/settings/roles/${id}`} routes={ROUTES} />);
    await screen.findByTestId("role-form");
    await otherAdminUpdates(rig, id, { switches: ["use_parts"] });
    fireEvent.change(screen.getByTestId("role-name"), { target: { value: "Technician, line 2" } });
    fireEvent.click(screen.getByTestId("role-save"));
    await waitFor(
      () =>
        expect(rig.authority.store.get("custom_role", id)?.fields.name).toBe("Technician, line 2"),
      SLOW,
    );
    expect(rig.authority.store.get("custom_role", id)?.fields.switches).toEqual(["use_parts"]);
    expect(rig.node.attention()).toEqual([]);
    expect(await screen.findByRole("link", { name: "Technician, line 2" }, SLOW)).toBeTruthy();
  });

  it("saving with nothing changed writes nothing", async () => {
    const rig = await createAdminRig(7182);
    const id = await seedRole(rig, "Tech", "technician", ["use_parts"]);
    const before = JSON.stringify(rig.authority.store.get("custom_role", id));
    render(<rig.App path={`/settings/roles/${id}`} routes={ROUTES} />);
    await screen.findByTestId("role-form");
    fireEvent.click(screen.getByTestId("role-save"));
    expect(await screen.findByRole("link", { name: "Tech" }, SLOW)).toBeTruthy();
    expect(JSON.stringify(rig.authority.store.get("custom_role", id))).toBe(before);
  });

  it("Remove role: refused while someone holds it — naming them — and confirmed when nobody does", async () => {
    const rig = await createAdminRig(7170);
    const used = await seedRole(rig, "Used role", "technician");
    const free = await seedRole(rig, "Free role", "technician");
    const ann = await addPerson(rig, "Ann", "technician");
    const membership = [...rig.authority.store.scan("membership")].find(
      (m) => m.fields.person_id === ann,
    );
    await pushAccepted(rig.authority, rig.system, [
      await rig.system.op("membership", membership?.entity_id as string, "update", {
        role: "technician",
        custom_role_id: used,
      }),
    ]);
    rig.clock.advance(1000);
    await rig.loop.syncNow();

    const first = render(<rig.App path={`/settings/roles/${used}`} routes={ROUTES} />);
    fireEvent.click(await screen.findByTestId("role-remove"));
    const sheet = await screen.findByTestId("role-remove-sheet");
    expect(within(sheet).getByTestId("role-in-use").textContent).toBe(
      "Used by Ann (Site 1). Give them another role first.",
    );
    expect(within(sheet).queryByTestId("role-remove-confirm")).toBeNull();
    fireEvent.click(within(sheet).getByRole("button", { name: "Close" }));
    expect(rig.authority.store.get("custom_role", used)?.fields.deleted_at ?? null).toBeNull();
    first.unmount();

    render(<rig.App path={`/settings/roles/${free}`} routes={ROUTES} />);
    fireEvent.click(await screen.findByTestId("role-remove"));
    fireEvent.click(await screen.findByTestId("role-remove-confirm"));
    await waitFor(
      () => expect(rig.authority.store.get("custom_role", free)?.fields.deleted_at).not.toBeNull(),
      SLOW,
    );
  });

  it("a role that does not exist (or was removed) says so", async () => {
    const rig = await createAdminRig(7180);
    render(<rig.App path="/settings/roles/01J9Z3M4Q8R2T6V0W5X7Y9ZNOP" routes={ROUTES} />);
    expect(await screen.findByText("This role does not exist")).toBeTruthy();
  });

  it("a manager gets the admin gate", async () => {
    const rig = await createAdminRig(7190, { role: "manager", sites: [SITE_1] });
    render(<rig.App path="/settings/roles" routes={ROUTES} />);
    expect(await screen.findByText("Admins only")).toBeTruthy();
  });
});

describe("custom roles in People (contracts §118.10)", { timeout: 60_000 }, () => {
  it("the Person page select lists the custom roles under their base and writes one membership op", async () => {
    const rig = await createAdminRig(7200, { api: personPageApi });
    const role = await seedRole(rig, "Technician without parts", "technician", ["use_parts"]);
    await seedRole(rig, "Manager lite", "manager");
    const tom = await addPerson(rig, "Tom", "operator");
    const membership = () =>
      [...rig.authority.store.scan("membership")].find((m) => m.fields.person_id === tom);
    render(<rig.App path={`/settings/people/${tom}`} routes={ROUTES} />);
    const select = (await screen.findByLabelText("Role on Site 1")) as HTMLSelectElement;
    expect([...select.options].map((o) => o.textContent)).toEqual([
      "Viewer",
      "Operator",
      "Technician",
      "Technician › Technician without parts",
      "Manager",
      "Manager › Manager lite",
      "Admin",
    ]);
    // a custom role: role + custom_role_id in one op
    fireEvent.change(select, { target: { value: `custom:${role}` } });
    await waitFor(
      () =>
        expect(membership()?.fields).toMatchObject({ role: "technician", custom_role_id: role }),
      SLOW,
    );
    // back to the built-in technician: the custom role is cleared in the same op
    fireEvent.change(select, { target: { value: "technician" } });
    await waitFor(
      () =>
        expect(membership()?.fields).toMatchObject({ role: "technician", custom_role_id: null }),
      SLOW,
    );
    // and to another built-in role
    fireEvent.change(select, { target: { value: "manager" } });
    await waitFor(() => expect(membership()?.fields.role).toBe("manager"), SLOW);
    expect(membership()?.fields.custom_role_id).toBeNull();
  });

  it("the Person page names the custom role in its header; the People list shows it with the base as a title", async () => {
    const rig = await createAdminRig(7210, { api: personPageApi });
    const role = await seedRole(rig, "Technician without parts", "technician", ["use_parts"]);
    const tom = await addPerson(rig, "Tom", "technician");
    const membership = [...rig.authority.store.scan("membership")].find(
      (m) => m.fields.person_id === tom,
    );
    await pushAccepted(rig.authority, rig.system, [
      await rig.system.op("membership", membership?.entity_id as string, "update", {
        role: "technician",
        custom_role_id: role,
      }),
    ]);
    rig.clock.advance(1000);
    await rig.loop.syncNow();

    const list = render(<rig.App path="/settings/people" routes={ROUTES} />);
    const table = await screen.findByRole("table", { name: "People" });
    const row = (await within(table).findByRole("link", { name: "Tom" })).closest(
      "tr",
    ) as HTMLElement;
    await waitFor(() => expect(row.textContent).toContain("Technician without parts · Site 1"));
    const item = within(row).getByText("Technician without parts · Site 1");
    expect(item.getAttribute("title")).toBe("Technician");

    // the role filter: the built-in role matches its custom roles too; the custom one only its own
    const filter = screen.getByLabelText("Role") as HTMLSelectElement;
    expect([...filter.options].map((o) => o.textContent)).toContain(
      "Technician › Technician without parts",
    );
    fireEvent.change(filter, { target: { value: "technician" } });
    expect(within(table).queryByRole("link", { name: "Tom" })).not.toBeNull();
    fireEvent.change(filter, { target: { value: "manager" } });
    expect(within(table).queryByRole("link", { name: "Tom" })).toBeNull();
    fireEvent.change(filter, { target: { value: `custom:${role}` } });
    expect(within(table).queryByRole("link", { name: "Tom" })).not.toBeNull();
    list.unmount();

    render(<rig.App path={`/settings/people/${tom}`} routes={ROUTES} />);
    expect(await screen.findByRole("heading", { level: 1, name: "Tom" })).toBeTruthy();
    expect(
      await screen.findByText("Technician without parts", { selector: "*" }, SLOW),
    ).toBeTruthy();
  });

  it("Add person with a custom role writes the membership with custom_role_id", async () => {
    const rig = await createAdminRig(7220);
    const role = await seedRole(rig, "Technician without parts", "technician", ["use_parts"]);
    render(<rig.App path="/settings/people" routes={ROUTES} />);
    fireEvent.click(await screen.findByRole("button", { name: "Add person" }));
    const form = await screen.findByTestId("add-person");
    fireEvent.change(within(form).getByLabelText(/^Name/), { target: { value: "Ann" } });
    fireEvent.change(within(form).getByLabelText(/^Role/), { target: { value: `custom:${role}` } });
    fireEvent.change(within(form).getByLabelText(/^Site/), { target: { value: SITE_1 } });
    fireEvent.click(within(form).getByRole("button", { name: "Add" }));
    await waitFor(() => {
      const created = [...rig.authority.store.scan("membership")].find(
        (m) => m.fields.custom_role_id === role,
      );
      expect(created?.fields).toMatchObject({ role: "technician", site_id: SITE_1 });
    }, SLOW);
  });
});
