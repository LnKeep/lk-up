// Component instances in the app (contracts §37), against the in-process authority on the real
// matrix: Install a spare on a position and Replace it with a component created in place under
// the work order the page was reached from (the batch in the contract's order, the position's
// history, the old serial on the removed component's page); Remove; the Components view of
// /assets with its search and status filter; the form and the manager's patch-only edit; and two
// offline installs — the second lands in Needs attention and its Retry goes through after Remove.

import { testkit } from "@lkup/sync";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { Route, Routes } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { activateLocale } from "../i18n.ts";
import { clearSessionToken } from "../lib/session.ts";
import { AssetDetailPage } from "../pages/AssetDetailPage.tsx";
import { AssetsPage } from "../pages/AssetsPage.tsx";
import { ComponentDetailPage } from "../pages/ComponentDetailPage.tsx";
import { ComponentFormPage } from "../pages/ComponentFormPage.tsx";
import { SyncPage } from "../pages/SyncPage.tsx";
import { createRig, type Rig, SITE_1 } from "./sync-rig.tsx";

const { pushAccepted } = testkit;
const SLOW = { timeout: 10_000 };

function renderAt(rig: Rig, path: string) {
  return render(
    <rig.App path={path}>
      <Routes>
        <Route path="/assets" element={<AssetsPage />} />
        <Route path="/assets/:id" element={<AssetDetailPage />} />
        <Route path="/components/new" element={<ComponentFormPage />} />
        <Route path="/components/:id" element={<ComponentDetailPage />} />
        <Route path="/components/:id/edit" element={<ComponentFormPage />} />
        <Route path="/sync" element={<SyncPage />} />
      </Routes>
    </rig.App>,
  );
}

/** A record written by the stand's system admin (not this node), pulled into the rig. */
async function seedBySystem(
  rig: Rig,
  entity: string,
  payload: Record<string, unknown>,
  kind: "create" | "update" | "append" = "create",
  id?: string,
): Promise<string> {
  const { system } = rig.stand;
  const entityId = id ?? system.newId();
  await pushAccepted(rig.authority, system, [await system.op(entity, entityId, kind, payload)]);
  rig.clock.advance(1000);
  await rig.loop.syncNow();
  return entityId;
}

function componentsOf(rig: Rig) {
  return [...rig.authority.store.scan("component_instance")].filter((s) => s.cls === "editable");
}

function recordsOf(rig: Rig) {
  return [...rig.authority.store.scan("installation_record")].filter((s) => s.cls === "row");
}

function refusedComponents(rig: Rig) {
  return rig.authority.log.filter(
    (e) =>
      (e.op.entity === "component_instance" || e.op.entity === "installation_record") &&
      e.receipt.result.status !== "accepted",
  );
}

/** A machine with one position and one spare motor on the shelf. */
async function plant(rig: Rig) {
  const machine = await seedBySystem(rig, "asset", {
    site_id: SITE_1,
    name: "Filler 3",
    kind: "machine",
  });
  const position = await seedBySystem(rig, "asset", {
    site_id: SITE_1,
    name: "Main drive motor",
    kind: "position",
    parent_id: machine,
  });
  const spare = await seedBySystem(rig, "component_instance", {
    site_id: SITE_1,
    serial: "M-100",
    name: "Motor 2.2 kW",
    manufacturer: "SEW",
    status: "spare",
  });
  return { machine, position, spare };
}

beforeEach(async () => {
  await activateLocale("en");
  vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(null, { status: 404 }));
});

afterEach(() => {
  vi.restoreAllMocks();
  clearSessionToken();
});

describe("the component of a position (contracts §37)", { timeout: 40_000 }, () => {
  it("Install a spare under the work order from ?work_order=, Replace with a new one; the history and the old serial", async () => {
    const rig = await createRig(700, "technician");
    const { machine, position, spare } = await plant(rig);
    const wo = await seedBySystem(rig, "work_order", {
      site_id: SITE_1,
      asset_id: machine,
      title: "Replace the drive motor",
      status: "open",
    });
    const view = renderAt(rig, `/assets/${position}?work_order=${wo}`);
    const block = await screen.findByTestId("position-component", {}, SLOW);
    expect(block.getAttribute("data-installed")).toBe("false");
    expect(within(block).getByTestId("installed-now").textContent).toBe("Nothing installed");
    expect(within(block).queryByTestId("cmp-replace")).toBeNull();

    // Install: the spare is offered first, the work order is prefilled from the URL
    fireEvent.click(within(block).getByTestId("cmp-install"));
    let sheet = within(block).getByTestId("cmp-sheet");
    expect((within(sheet).getByLabelText("Which component") as HTMLSelectElement).value).toBe(
      spare,
    );
    expect((within(sheet).getByLabelText(/^Work order/) as HTMLSelectElement).value).toBe(wo);
    fireEvent.click(within(sheet).getByRole("button", { name: "Install" }));
    await waitFor(() => {
      const motor = componentsOf(rig).find((c) => c.entity_id === spare);
      expect(motor?.fields).toMatchObject({ status: "installed", position_id: position });
      expect(typeof motor?.fields.installed_at).toBe("number");
    }, SLOW);
    expect(recordsOf(rig).map((r) => r.fields)).toEqual([
      expect.objectContaining({
        instance_id: spare,
        position_id: position,
        action: "installed",
        work_order_id: wo,
      }),
    ]);
    await waitFor(() => expect(block.getAttribute("data-installed")).toBe("true"));
    expect(within(block).getByTestId("installed-now").textContent).toContain("M-100");
    expect(within(block).getByTestId("installed-now").textContent).toContain("Motor 2.2 kW");

    // Replace, an hour later: no spare left, so a new component is typed in place
    rig.clock.advance(3_600_000);
    fireEvent.click(within(block).getByTestId("cmp-replace"));
    sheet = within(block).getByTestId("cmp-sheet");
    expect(sheet.textContent).toContain("Installed now: M-100 · Motor 2.2 kW");
    const source = within(sheet).getByLabelText("Which component") as HTMLSelectElement;
    expect(source.value).toBe("new");
    fireEvent.change(within(sheet).getByLabelText(/^Serial number/), {
      target: { value: " M-200 " },
    });
    fireEvent.change(within(sheet).getByLabelText(/^Name/), { target: { value: "Motor 3 kW" } });
    fireEvent.change(within(sheet).getByLabelText(/^Note/), { target: { value: "Bearing noise" } });
    fireEvent.click(within(sheet).getByRole("button", { name: "Replace" }));
    await waitFor(() => expect(componentsOf(rig)).toHaveLength(2), SLOW);
    await waitFor(() => expect(recordsOf(rig)).toHaveLength(3), SLOW);
    // the whole batch is in: the authority commits it op by op (the app's own outbox is empty)
    await waitFor(async () => expect(await rig.appPending()).toEqual([]), SLOW);
    const old = componentsOf(rig).find((c) => c.entity_id === spare);
    expect(old?.fields).toMatchObject({ status: "removed", position_id: null, installed_at: null });
    const fresh = componentsOf(rig).find((c) => c.fields.serial === "M-200");
    expect(fresh?.fields).toMatchObject({
      name: "Motor 3 kW",
      status: "installed",
      position_id: position,
      site_id: SITE_1,
    });
    const removal = recordsOf(rig).find((r) => r.fields.action === "removed");
    expect(removal?.fields).toMatchObject({
      instance_id: spare,
      work_order_id: wo,
      note: "Bearing noise",
    });
    // the batch went in the contract's order and nothing was refused
    const order = rig.authority.log
      .filter((e) => e.op.entity === "installation_record" || e.op.entity === "component_instance")
      .slice(-5)
      .map((e) => `${e.op.entity}:${e.op.kind}`);
    expect(order).toEqual([
      "installation_record:append",
      "component_instance:update",
      "component_instance:create",
      "installation_record:append",
      "component_instance:update",
    ]);
    expect(refusedComponents(rig)).toEqual([]);

    // the position's history holds both records, newest first, the serials linked
    await waitFor(() =>
      expect(within(block).getByTestId("installed-now").textContent).toContain("M-200"),
    );
    const items = within(within(block).getByTestId("position-history")).getAllByRole("listitem");
    expect(items.map((li) => li.getAttribute("data-action"))).toEqual([
      "installed",
      "removed",
      "installed",
    ]);
    expect(items[0]?.textContent).toContain("M-200");
    expect(items[1]?.textContent).toContain("M-100");
    expect(items[1]?.textContent).toContain("Bearing noise");
    expect(within(items[0] as HTMLElement).getByRole("link", { name: "M-200" })).toHaveProperty(
      "href",
      expect.stringContaining(`/components/${fresh?.entity_id}`),
    );
    view.unmount();

    // the removed component's page shows its serial, the status and where it has been
    renderAt(rig, `/components/${spare}`);
    expect((await screen.findByTestId("component-serial", {}, SLOW)).textContent).toBe("M-100");
    expect(screen.getByTestId("component-status").textContent).toBe("Removed");
    expect(screen.getByTestId("component-position").textContent).toBe("Not installed");
    const history = within(screen.getByTestId("component-history")).getAllByRole("listitem");
    expect(history.map((li) => li.getAttribute("data-action"))).toEqual(["removed", "installed"]);
    expect(history[0]?.textContent).toContain("Main drive motor");
    expect(history[0]?.textContent).toContain("Bearing noise");
  });

  it("Remove alone; the machine lists its positions with what is installed", async () => {
    const rig = await createRig(701, "technician");
    const { machine, position, spare } = await plant(rig);
    const now = rig.clock.now();
    await seedBySystem(
      rig,
      "component_instance",
      { status: "installed", position_id: position, installed_at: now },
      "update",
      spare,
    );
    await seedBySystem(
      rig,
      "installation_record",
      { site_id: SITE_1, instance_id: spare, position_id: position, action: "installed" },
      "append",
    );
    const machineView = renderAt(rig, `/assets/${machine}`);
    const positions = await screen.findByTestId("positions", {}, SLOW);
    expect(within(positions).getAllByRole("listitem")).toHaveLength(1);
    expect(positions.textContent).toContain("Main drive motor");
    expect(positions.textContent).toContain("M-100");
    // a machine has no Component block of its own
    expect(screen.queryByTestId("position-component")).toBeNull();
    machineView.unmount();

    renderAt(rig, `/assets/${position}`);
    const block = await screen.findByTestId("position-component", {}, SLOW);
    await waitFor(() => expect(block.getAttribute("data-installed")).toBe("true"));
    fireEvent.click(within(block).getByTestId("cmp-remove"));
    const sheet = within(block).getByTestId("cmp-sheet");
    expect(within(sheet).queryByLabelText("Which component")).toBeNull();
    fireEvent.change(within(sheet).getByLabelText(/^Note/), { target: { value: "Scrapped" } });
    fireEvent.click(within(sheet).getByRole("button", { name: "Remove" }));
    await waitFor(() => {
      const motor = componentsOf(rig).find((c) => c.entity_id === spare);
      expect(motor?.fields).toMatchObject({ status: "removed", position_id: null });
    }, SLOW);
    expect(recordsOf(rig).map((r) => r.fields.action)).toEqual(["installed", "removed"]);
    await waitFor(() => expect(block.getAttribute("data-installed")).toBe("false"));
    expect(within(block).getByTestId("installed-now").textContent).toBe("Nothing installed");
    expect(within(block).getByTestId("cmp-install")).toBeTruthy();
    expect(refusedComponents(rig)).toEqual([]);
  });

  it("operators get no component block and no Components view", async () => {
    const rig = await createRig(702, "operator");
    const { position } = await plant(rig);
    const view = renderAt(rig, `/assets/${position}`);
    await screen.findByTestId("asset", {}, SLOW);
    expect(screen.queryByTestId("position-component")).toBeNull();
    view.unmount();
    renderAt(rig, "/assets");
    await screen.findByTestId("asset-view", {}, SLOW);
    expect(screen.queryByRole("button", { name: "Components" })).toBeNull();
  });
});

describe("the Components view and the component pages (contracts §37)", { timeout: 40_000 }, () => {
  it("lists serial, name, status and position with a search and a status filter", async () => {
    const rig = await createRig(710, "technician");
    const { position, spare } = await plant(rig);
    const installed = await seedBySystem(rig, "component_instance", {
      site_id: SITE_1,
      serial: "P-7",
      name: "Pump head",
      status: "installed",
      position_id: position,
      installed_at: rig.clock.now(),
    });
    renderAt(rig, "/assets");
    fireEvent.click(await screen.findByRole("button", { name: "Components" }, SLOW));
    const list = await screen.findByTestId("components-view");
    const table = within(list).getByRole("table", { name: "Components" });
    let rows = within(table).getAllByRole("row").slice(1);
    expect(rows).toHaveLength(2);
    expect(rows[0]?.textContent).toContain("M-100");
    expect(rows[0]?.textContent).toContain("Spare");
    expect(rows[1]?.textContent).toContain("P-7");
    expect(rows[1]?.textContent).toContain("Installed");
    expect(
      within(rows[1] as HTMLElement).getByRole("link", { name: /Main drive motor/ }),
    ).toHaveProperty("href", expect.stringContaining(`/assets/${position}`));
    expect(within(rows[1] as HTMLElement).getByRole("link", { name: "Pump head" })).toHaveProperty(
      "href",
      expect.stringContaining(`/components/${installed}`),
    );
    expect(within(list).getByTestId("cmp-add")).toBeTruthy();
    fireEvent.change(within(list).getByLabelText("Search"), { target: { value: "pump" } });
    rows = within(table).getAllByRole("row").slice(1);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.textContent).toContain("P-7");
    fireEvent.change(within(list).getByLabelText("Search"), { target: { value: "" } });
    fireEvent.change(within(list).getByLabelText("Status"), { target: { value: "spare" } });
    rows = within(table).getAllByRole("row").slice(1);
    expect(rows.map((r) => r.textContent)).toEqual([expect.stringContaining("M-100")]);
    expect(rows[0]?.textContent).not.toContain(spare.slice(0, 5));
    fireEvent.change(within(list).getByLabelText("Status"), { target: { value: "removed" } });
    expect(within(table).getByText("No component matches the search.")).toBeTruthy();
  });

  it("a technician adds a spare; a manager edits it with a patch of the changed fields only", async () => {
    const rig = await createRig(711, "technician");
    await plant(rig);
    const view = renderAt(rig, "/components/new");
    const form = await screen.findByTestId("component-form", {}, SLOW);
    fireEvent.change(within(form).getByLabelText(/^Serial number/), { target: { value: "P-9" } });
    fireEvent.change(within(form).getByLabelText(/^Name/), { target: { value: "Pump head" } });
    fireEvent.change(within(form).getByLabelText(/^Model/), { target: { value: "NM021" } });
    fireEvent.click(within(form).getByRole("button", { name: "Add component" }));
    await waitFor(() => {
      const created = componentsOf(rig).find((c) => c.fields.serial === "P-9");
      expect(created?.fields).toMatchObject({
        name: "Pump head",
        model: "NM021",
        status: "spare",
        site_id: SITE_1,
      });
    }, SLOW);
    // the form went to the component's page
    expect((await screen.findByTestId("component-serial", {}, SLOW)).textContent).toBe("P-9");
    expect(screen.getByTestId("component-status").textContent).toBe("Spare");
    expect(screen.getByTestId("component-position").textContent).toBe("In stock, not installed");
    // a technician sees no Edit
    expect(screen.queryByRole("link", { name: "Edit" })).toBeNull();
    view.unmount();

    // the serial check runs before the write
    const again = renderAt(rig, "/components/new");
    const form2 = await screen.findByTestId("component-form", {}, SLOW);
    fireEvent.change(within(form2).getByLabelText(/^Serial number/), { target: { value: "p-9" } });
    fireEvent.change(within(form2).getByLabelText(/^Name/), { target: { value: "Another" } });
    fireEvent.click(within(form2).getByRole("button", { name: "Add component" }));
    expect(
      await within(form2).findByText("Pump head already has this serial on this site."),
    ).toBeTruthy();
    expect(
      componentsOf(rig).filter((c) => c.fields.serial?.toString().toUpperCase() === "P-9"),
    ).toHaveLength(1);
    again.unmount();

    // the manager's edit writes only what changed
    const manager = await createRig(712, "manager");
    const spare = await seedBySystem(manager, "component_instance", {
      site_id: SITE_1,
      serial: "M-300",
      name: "Motor",
      status: "spare",
    });
    renderAt(manager, `/components/${spare}/edit`);
    const edit = await screen.findByTestId("component-form", {}, SLOW);
    expect((within(edit).getByLabelText(/^Serial number/) as HTMLInputElement).value).toBe("M-300");
    fireEvent.change(within(edit).getByLabelText(/^Manufacturer/), { target: { value: "SEW" } });
    fireEvent.click(within(edit).getByRole("button", { name: "Save" }));
    await waitFor(() => {
      const state = manager.authority.store.get("component_instance", spare);
      expect(state?.fields.manufacturer).toBe("SEW");
    }, SLOW);
    const update = manager.authority.log
      .filter((e) => e.op.entity === "component_instance" && e.op.kind === "update")
      .at(-1);
    // `_base` is op metadata (contracts §1), not a field
    const fields = Object.keys(update?.op.payload ?? {}).filter((k) => !k.startsWith("_"));
    expect(fields.sort()).toEqual(["manufacturer", "updated_at"]);
  });
});

describe("two offline installs (contracts §37)", { timeout: 40_000 }, () => {
  it("the second lands in Needs attention naming the position; Retry goes through after Remove", async () => {
    const rig = await createRig(720, "technician");
    const { position, spare } = await plant(rig);
    const other = await seedBySystem(rig, "component_instance", {
      site_id: SITE_1,
      serial: "M-101",
      name: "Motor 2.2 kW",
      status: "spare",
    });
    // this phone goes offline and installs M-100; meanwhile another phone installs M-101
    rig.flags.offline = true;
    await rig.node.localWrite({
      entity: "component_instance",
      entity_id: spare,
      kind: "update",
      payload: { status: "installed", position_id: position, installed_at: rig.clock.now() },
    });
    const { system } = rig.stand;
    rig.clock.advance(1000);
    await pushAccepted(rig.authority, system, [
      await system.op("component_instance", other, "update", {
        status: "installed",
        position_id: position,
        installed_at: rig.clock.now(),
      }),
    ]);
    rig.flags.offline = false;
    rig.clock.advance(1000);
    await rig.loop.syncNow();
    await rig.loop.syncNow();
    expect(rig.node.attention().map((i) => i.reason)).toEqual(["position_occupied"]);

    renderAt(rig, "/sync");
    const table = await screen.findByRole("region", { name: "Needs attention" }, SLOW);
    fireEvent.click(await within(table).findByRole("button", { name: "Retry" }));
    const form = await screen.findByTestId("retry-form");
    expect(within(form).getByTestId("retry-reason").textContent).toContain(
      "The position already holds an installed component. Remove it on the position's page first",
    );
    const field = form.querySelector('[data-field="position_id"]') as HTMLElement;
    expect(field.dataset.flagged).toBe("true");
    // the pick names the position as a person reads it
    const pick = within(field).getByLabelText("Position") as HTMLSelectElement;
    expect(pick.value).toBe(position);
    expect(pick.selectedOptions[0]?.textContent).toContain("Main drive motor");

    // the other phone removes its motor; the very same change now goes through
    rig.clock.advance(1000);
    await pushAccepted(rig.authority, system, [
      await system.op("component_instance", other, "update", {
        status: "removed",
        position_id: null,
        installed_at: null,
      }),
    ]);
    await rig.loop.syncNow();
    fireEvent.click(within(form).getByRole("button", { name: "Send again" }));
    await waitFor(() => expect(screen.queryByTestId("retry-form")).toBeNull(), SLOW);
    await waitFor(() => {
      const mine = rig.authority.store.get("component_instance", spare);
      expect(mine?.fields).toMatchObject({ status: "installed", position_id: position });
    }, SLOW);
    expect(await within(table).findByText("Nothing needs attention.", {}, SLOW)).toBeTruthy();
  });
});
