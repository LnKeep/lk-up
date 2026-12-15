// `/work-orders/new` and `/work-orders/:id/edit` (contracts §20): the create form writes one
// `work_order` create with `status: "open"` and lands on the page, whose number arrives with the
// authority's receipt; `?asset=` preselects the asset and its site; the edit form writes one update
// with only the changed fields; operators get the way to report a problem instead; the list offers
// "New work order" to technicians and up only.

import { testkit } from "@lkup/sync";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { Route, Routes } from "react-router";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { activateLocale } from "../i18n.ts";
import { clearSessionToken } from "../lib/session.ts";
import { endOfDayMs } from "../lib/wo-form.ts";
import { WorkOrderDetailPage } from "../pages/WorkOrderDetailPage.tsx";
import { WorkOrderEditPage, WorkOrderNewPage } from "../pages/WorkOrderFormPage.tsx";
import { WorkOrdersPage } from "../pages/WorkOrdersPage.tsx";
import { createRig, type Rig, SITE_1, seedWorkOrder } from "./sync-rig.tsx";

const { SITE_2, pushAccepted } = testkit;

function renderAt(rig: Rig, path: string) {
  return render(
    <rig.App path={path}>
      <Routes>
        <Route path="/work-orders" element={<WorkOrdersPage />} />
        <Route path="/work-orders/new" element={<WorkOrderNewPage />} />
        <Route path="/work-orders/:id" element={<WorkOrderDetailPage />} />
        <Route path="/work-orders/:id/edit" element={<WorkOrderEditPage />} />
        <Route path="/requests/new" element={<h1>Report a problem page</h1>} />
      </Routes>
    </rig.App>,
  );
}

/** An asset created by the stand's admin on `site`, synced into the rig's replica. */
async function seedAsset(rig: Rig, fields: Record<string, unknown>): Promise<string> {
  const { system } = rig.stand;
  const id = system.newId();
  await pushAccepted(rig.authority, system, [
    await system.op("asset", id, "create", { site_id: SITE_1, ...fields }),
  ]);
  rig.clock.advance(1000);
  await rig.loop.syncNow();
  return id;
}

/** A second membership for the rig's person (on site 2), synced. */
async function joinSite2(rig: Rig): Promise<void> {
  const { system } = rig.stand;
  await pushAccepted(rig.authority, system, [
    await system.op("membership", system.newId(), "create", {
      person_id: rig.person.actor_id,
      site_id: SITE_2,
      role: rig.person.role,
    }),
  ]);
  rig.clock.advance(1000);
  await rig.loop.syncNow();
}

/** The accepted ops of one work order in the authority's log, payload keys without metadata. */
function opsOf(rig: Rig, workOrderId: string) {
  return rig.authority.log
    .filter((e) => e.op.entity === "work_order" && e.op.entity_id === workOrderId)
    .map((e) => ({
      kind: e.op.kind,
      status: e.receipt.result.status,
      keys: Object.keys(e.op.payload)
        .filter((k) => !k.startsWith("_"))
        .sort(),
    }));
}

function workOrderIds(rig: Rig): string[] {
  return [...rig.authority.store.scan("work_order")].map((s) => s.entity_id);
}

describe("WorkOrderFormPage (contracts §20)", () => {
  beforeEach(async () => {
    await activateLocale("en");
  });
  afterEach(() => {
    clearSessionToken();
  });

  it("New work order from the list: one create, then the page, numbered by the authority", async () => {
    const rig = await createRig(140, "technician");
    renderAt(rig, "/work-orders");
    const create = await screen.findByRole("link", { name: "New work order" });
    expect(create.getAttribute("href")).toBe("/work-orders/new");
    fireEvent.click(create);

    const form = await screen.findByRole("form", { name: "Work order" });
    // one site: no site select; the defaults are corrective and medium
    expect(within(form).queryByLabelText("Site")).toBeNull();
    expect((within(form).getByLabelText("Type") as HTMLSelectElement).value).toBe("corrective");
    expect((within(form).getByLabelText(/^Priority/) as HTMLSelectElement).value).toBe("medium");

    // the title is required: nothing is written without it
    fireEvent.click(within(form).getByRole("button", { name: "Create work order" }));
    expect(await within(form).findByText("Give the work order a title.")).toBeTruthy();
    expect(await rig.db.outbox()).toEqual([]);

    fireEvent.change(within(form).getByLabelText("Title"), {
      target: { value: "  Conveyor belt slipping " },
    });
    fireEvent.change(within(form).getByLabelText(/^Description/), {
      target: { value: "Belt slips under load on line 2." },
    });
    fireEvent.change(within(form).getByLabelText(/^Priority/), { target: { value: "high" } });
    const assignee = within(form).getByLabelText(/^Assignee/) as HTMLSelectElement;
    // people with a membership on the site: the stand's admin and this technician
    expect([...assignee.options].map((o) => o.value)).toContain(rig.person.actor_id);
    fireEvent.change(assignee, { target: { value: rig.person.actor_id } });
    fireEvent.change(within(form).getByLabelText(/^Due date/), { target: { value: "2026-10-15" } });
    fireEvent.click(within(form).getByRole("button", { name: "Create work order" }));

    // the page of the new work order; the number comes with the receipt
    expect(
      await screen.findByRole("heading", { level: 1, name: "Conveyor belt slipping" }),
    ).toBeTruthy();
    await waitFor(() => expect(screen.getByTestId("wo-number").textContent).toBe("WO-1"));
    const [id] = workOrderIds(rig);
    expect(id).toBeDefined();
    const fields = rig.authority.store.get("work_order", id ?? "")?.fields ?? {};
    expect(fields).toMatchObject({
      title: "Conveyor belt slipping",
      description: "Belt slips under load on line 2.",
      status: "open",
      priority: "high",
      type: "corrective",
      site_id: SITE_1,
      assignee_id: rig.person.actor_id,
      // the end of the chosen day in the site's timezone (the stand's sites are UTC)
      due_at: endOfDayMs("2026-10-15", "UTC"),
      number: "WO-1",
    });
    expect(opsOf(rig, id ?? "")).toEqual([
      {
        kind: "create",
        status: "accepted",
        keys: [
          "assignee_id",
          "created_at",
          "description",
          "due_at",
          "priority",
          "site_id",
          "status",
          "title",
          "type",
          "updated_at",
        ],
      },
    ]);
  });

  it("?asset= preselects the asset and its site; the site select appears with two sites", async () => {
    const rig = await createRig(141, "manager");
    await joinSite2(rig);
    const filler = await seedAsset(rig, { name: "Filler 3", code: "A-0042" });
    const press = await seedAsset(rig, { name: "Press 7", code: "A-0007", site_id: SITE_2 });
    renderAt(rig, `/work-orders/new?asset=${press}`);
    const form = await screen.findByRole("form", { name: "Work order" });
    const asset = within(form).getByLabelText(/^Asset/) as HTMLSelectElement;
    expect(asset.value).toBe(press);
    expect([...asset.options].map((o) => o.textContent)).toEqual([
      "No asset",
      "A-0007 · Press 7",
      "A-0042 · Filler 3",
    ]);
    const site = within(form).getByLabelText("Site") as HTMLSelectElement;
    expect(site.value).toBe(SITE_2);
    // another asset moves the site with it; another site drops an asset that is not there
    fireEvent.change(asset, { target: { value: filler } });
    expect(site.value).toBe(SITE_1);
    fireEvent.change(site, { target: { value: SITE_2 } });
    expect(asset.value).toBe("");
    fireEvent.change(asset, { target: { value: press } });

    fireEvent.change(within(form).getByLabelText("Title"), {
      target: { value: "Press leaks oil" },
    });
    fireEvent.click(within(form).getByRole("button", { name: "Create work order" }));
    expect(await screen.findByRole("heading", { level: 1, name: "Press leaks oil" })).toBeTruthy();
    await waitFor(() => expect(workOrderIds(rig)).toHaveLength(1));
    const [id] = workOrderIds(rig);
    expect(rig.authority.store.get("work_order", id ?? "")?.fields).toMatchObject({
      asset_id: press,
      site_id: SITE_2,
    });
    // the page links the asset, naming this work order (contracts §37: a Replace there is prefilled)
    expect(screen.getByRole("link", { name: "A-0007 · Press 7" }).getAttribute("href")).toBe(
      `/assets/${press}?work_order=${id}`,
    );
  });

  // ----- contracts §45 (track UX): the follow-up -----
  it("Create follow-up: the form prefills site, asset, category and priority and the create names its source", async () => {
    const rig = await createRig(146, "technician");
    const assetId = await seedAsset(rig, { name: "Press 1", code: "A-0001", kind: "machine" });
    const { system } = rig.stand;
    const categoryId = system.newId();
    await pushAccepted(rig.authority, system, [
      await system.op("category", categoryId, "create", {
        applies_to: "work_order",
        name: "Mechanical",
      }),
    ]);
    rig.clock.advance(1000);
    await rig.loop.syncNow();
    const sourceId = await seedWorkOrder(rig, {
      title: "Bearing replaced",
      asset_id: assetId,
      category_id: categoryId,
      priority: "high",
      status: "done",
    });

    renderAt(rig, `/work-orders/${sourceId}`);
    await screen.findByRole("heading", { level: 1, name: "Bearing replaced" });
    // Create follow-up is a row of the page's ⋯ menu: choosing it opens the form with `?from=<id>`
    fireEvent.click(screen.getByTestId("page-menu"));
    const followUp = within(await screen.findByTestId("page-menu-sheet")).getByTestId(
      "wo-follow-up",
    );
    expect(screen.queryByTestId("wo-follow-ups")).toBeNull();
    fireEvent.click(followUp);

    expect(
      await screen.findByRole("heading", { level: 1, name: "New follow-up work order" }),
    ).toBeTruthy();
    expect(screen.getByTestId("wo-form-source").textContent).toBe("WO-1");
    expect(screen.getByRole("link", { name: /Follow-up of WO-1 · Bearing replaced/ })).toBeTruthy();
    const form = await screen.findByRole("form", { name: "Work order" });
    expect((within(form).getByLabelText(/^Asset/) as HTMLSelectElement).value).toBe(assetId);
    expect((within(form).getByLabelText(/^Priority/) as HTMLSelectElement).value).toBe("high");
    expect((within(form).getByLabelText(/^Category/) as HTMLSelectElement).value).toBe(categoryId);
    expect((within(form).getByLabelText("Title") as HTMLInputElement).value).toBe("");
    fireEvent.change(within(form).getByLabelText("Title"), {
      target: { value: "Check the alignment" },
    });
    fireEvent.click(within(form).getByRole("button", { name: "Create work order" }));

    expect(
      await screen.findByRole("heading", { level: 1, name: "Check the alignment" }),
    ).toBeTruthy();
    // the new page shows where it came from
    expect((await screen.findByTestId("wo-source")).textContent).toContain("WO-1");
    await waitFor(() => expect(screen.getByTestId("wo-number").textContent).toBe("WO-2"));
    const newId = workOrderIds(rig).find((w) => w !== sourceId) ?? "";
    expect(rig.authority.store.get("work_order", newId)?.fields).toMatchObject({
      title: "Check the alignment",
      site_id: SITE_1,
      asset_id: assetId,
      category_id: categoryId,
      priority: "high",
      source_work_order_id: sourceId,
      status: "open",
    });
    expect(opsOf(rig, newId)[0]?.keys).toContain("source_work_order_id");
  });

  // ----- contracts §97: Add child work order -----
  it("Add child work order: shown to a manager on an open work order, hidden on a done one and for an operator", async () => {
    const rig = await createRig(148, "manager");
    const open = await seedWorkOrder(rig, { title: "Overhaul" });
    const done = await seedWorkOrder(rig, { title: "Finished", status: "done" });
    const view = renderAt(rig, `/work-orders/${open}`);
    const button = await screen.findByTestId("wo-add-child", {}, { timeout: 10_000 });
    expect(button.getAttribute("href")).toBe(`/work-orders/new?parent=${open}`);
    view.unmount();
    renderAt(rig, `/work-orders/${done}`);
    await screen.findByRole("heading", { level: 1, name: "Finished" });
    expect(screen.queryByTestId("wo-add-child")).toBeNull();
    cleanup();
    const opRig = await createRig(149, "operator");
    const mine = await seedWorkOrder(opRig, { assignee_id: opRig.person.actor_id });
    renderAt(opRig, `/work-orders/${mine}`);
    await screen.findAllByTestId("work-order", {}, { timeout: 10_000 });
    expect(screen.queryByTestId("wo-add-child")).toBeNull();
  });

  it("saving the form with ?parent writes the work order and the parent_of link in one batch; the parent counts it", async () => {
    const rig = await createRig(150, "manager");
    const parentId = await seedWorkOrder(rig, { title: "Overhaul", priority: "high" });
    renderAt(rig, `/work-orders/${parentId}`);
    fireEvent.click(await screen.findByTestId("wo-add-child", {}, { timeout: 10_000 }));
    expect(
      await screen.findByRole("heading", { level: 1, name: "New child work order" }),
    ).toBeTruthy();
    const form = await screen.findByRole("form", { name: "Work order" });
    expect((within(form).getByLabelText(/^Priority/) as HTMLSelectElement).value).toBe("high");
    expect((within(form).getByLabelText("Title") as HTMLInputElement).value).toBe("");
    fireEvent.change(within(form).getByLabelText("Title"), { target: { value: "Replace belt" } });
    fireEvent.click(within(form).getByRole("button", { name: "Create work order" }));
    expect(await screen.findByRole("heading", { level: 1, name: "Replace belt" })).toBeTruthy();
    const childId = workOrderIds(rig).find((w) => w !== parentId) ?? "";
    expect(rig.authority.store.get("work_order", childId)?.fields).toMatchObject({
      title: "Replace belt",
      site_id: SITE_1,
      priority: "high",
    });
    expect(
      rig.authority.store.get("work_order", childId)?.fields.source_work_order_id,
    ).toBeUndefined();
    const liveLinks = () =>
      [...rig.authority.store.scan("wo_link")].filter(
        (l) => l.cls === "row" && l.retracted_by === null && l.fields.retracts == null,
      );
    await waitFor(() => expect(liveLinks()).toHaveLength(1), { timeout: 10_000 });
    const links = liveLinks();
    expect(links[0]?.fields).toMatchObject({
      from_id: parentId,
      to_id: childId,
      kind: "parent_of",
      site_id: SITE_1,
    });
    // the child shows its parent
    await waitFor(() =>
      expect(screen.getAllByTestId("wo-link").map((r) => r.getAttribute("data-role"))).toEqual([
        "parent",
      ]),
    );
  });

  it("the source work order lists its follow-ups", async () => {
    const rig = await createRig(147, "technician");
    const sourceId = await seedWorkOrder(rig, { title: "Source" });
    await seedWorkOrder(rig, { title: "Follow-up one", source_work_order_id: sourceId });
    await seedWorkOrder(rig, { title: "Follow-up two", source_work_order_id: sourceId });
    renderAt(rig, `/work-orders/${sourceId}`);
    await screen.findByRole("heading", { level: 1, name: "Source" });
    const list = await screen.findByTestId("wo-follow-ups");
    expect(list.textContent).toBe("WO-2, WO-3");
    expect(
      within(list)
        .getAllByRole("link")
        .map((a) => a.textContent),
    ).toEqual(["WO-2", "WO-3"]);
  });

  it("an operator gets no Create follow-up", async () => {
    const rig = await createRig(148, "operator");
    const id = await seedWorkOrder(rig, { title: "Mine", assignee_id: rig.person.actor_id });
    renderAt(rig, `/work-orders/${id}`);
    await screen.findByRole("heading", { level: 1, name: "Mine" });
    fireEvent.click(screen.getByTestId("page-menu"));
    const menu = await screen.findByTestId("page-menu-sheet");
    expect(within(menu).getByTestId("record-history")).toBeTruthy();
    expect(within(menu).queryByTestId("wo-follow-up")).toBeNull();
  });
  // ----- end contracts §45 -----

  it("the edit form sends one update with only the changed field, then the page", async () => {
    const rig = await createRig(142, "technician");
    const id = await seedWorkOrder(rig, {
      title: "Pump noise",
      description: "Bearing?",
      priority: "medium",
      status: "in_progress",
    });
    renderAt(rig, `/work-orders/${id}/edit`);
    const form = await screen.findByRole("form", { name: "Work order" });
    expect((within(form).getByLabelText("Title") as HTMLInputElement).value).toBe("Pump noise");
    expect((within(form).getByLabelText(/^Description/) as HTMLTextAreaElement).value).toBe(
      "Bearing?",
    );
    // no status on the form: it moves only through the action bar
    expect(within(form).queryByLabelText("Status")).toBeNull();
    fireEvent.change(within(form).getByLabelText(/^Priority/), { target: { value: "critical" } });
    // a stray space in the title is not an edit
    fireEvent.change(within(form).getByLabelText("Title"), { target: { value: "Pump noise " } });
    fireEvent.click(within(form).getByRole("button", { name: "Save changes" }));

    expect(await screen.findByRole("heading", { level: 1, name: "Pump noise" })).toBeTruthy();
    await waitFor(() =>
      expect(rig.authority.store.get("work_order", id)?.fields.priority).toBe("critical"),
    );
    const updates = opsOf(rig, id).filter((o) => o.kind === "update");
    // the seed's two status steps, then the edit: priority and the stamp only
    expect(updates.at(-1)).toEqual({
      kind: "update",
      status: "accepted",
      keys: ["priority", "updated_at"],
    });
    expect(rig.authority.store.get("work_order", id)?.fields).toMatchObject({
      title: "Pump noise",
      status: "in_progress",
    });
  });

  it("an untouched edit writes nothing; an operator cannot create or edit", async () => {
    const tech = await createRig(143, "technician");
    const id = await seedWorkOrder(tech, { title: "Nothing to change" });
    const first = renderAt(tech, `/work-orders/${id}/edit`);
    const form = await screen.findByRole("form", { name: "Work order" });
    fireEvent.click(within(form).getByRole("button", { name: "Save changes" }));
    expect(
      await screen.findByRole("heading", { level: 1, name: "Nothing to change" }),
    ).toBeTruthy();
    expect(opsOf(tech, id).filter((o) => o.kind === "update")).toEqual([]);
    expect(await tech.db.outbox()).toEqual([]);
    first.unmount();

    const operator = await createRig(144, "operator");
    const mine = await seedWorkOrder(operator, {
      title: "Mine to do",
      assignee_id: operator.person.actor_id,
    });
    const list = renderAt(operator, "/work-orders");
    expect(await screen.findByRole("table", { name: "Work orders" })).toBeTruthy();
    expect(screen.queryByRole("link", { name: "New work order" })).toBeNull();
    list.unmount();

    const create = renderAt(operator, "/work-orders/new?asset=01J000000000000000000000A1");
    expect(await screen.findByText("Technicians and up create work orders")).toBeTruthy();
    expect(screen.getByRole("link", { name: "Report a problem" }).getAttribute("href")).toBe(
      "/requests/new?asset=01J000000000000000000000A1",
    );
    create.unmount();

    const page = renderAt(operator, `/work-orders/${mine}`);
    expect(await screen.findByTestId("wo-status")).toBeTruthy();
    expect(screen.queryByRole("link", { name: "Edit" })).toBeNull();
    page.unmount();

    renderAt(operator, `/work-orders/${mine}/edit`);
    expect(await screen.findByText("You cannot edit this work order")).toBeTruthy();
    expect(screen.queryByRole("form", { name: "Work order" })).toBeNull();
  });
});
