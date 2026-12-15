// Categories in the app (contracts §28), against the in-process authority on the real matrix:
// Settings → Categories (add, a taken name refused, rename, delete with "N assets use it"), the
// asset and work-order forms write `category_id` as a patch, `/assets` and `/work-orders` filter
// by it, the pages show it (a removed one keeps its name, marked).

import type { Op } from "@lkup/sync";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { Route } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { activateLocale } from "../i18n.ts";
import { clearSessionToken } from "../lib/session.ts";
import { AssetDetailPage } from "../pages/AssetDetailPage.tsx";
import { AssetFormPage } from "../pages/AssetFormPage.tsx";
import { AssetsPage } from "../pages/AssetsPage.tsx";
import { CategoriesPage } from "../pages/settings/CategoriesPage.tsx";
import { WorkOrderDetailPage } from "../pages/WorkOrderDetailPage.tsx";
import { WorkOrderEditPage, WorkOrderNewPage } from "../pages/WorkOrderFormPage.tsx";
import { WorkOrdersPage } from "../pages/WorkOrdersPage.tsx";
import { type AdminRig, createAdminRig, SITE_1 } from "./admin-rig.tsx";

const SLOW = { timeout: 10_000 };

const ROUTES = (
  <>
    <Route path="/settings/categories" element={<CategoriesPage />} />
    <Route path="/assets" element={<AssetsPage />} />
    <Route path="/assets/:id" element={<AssetDetailPage />} />
    <Route path="/assets/:id/edit" element={<AssetFormPage />} />
    <Route path="/work-orders" element={<WorkOrdersPage />} />
    <Route path="/work-orders/new" element={<WorkOrderNewPage />} />
    <Route path="/work-orders/:id" element={<WorkOrderDetailPage />} />
    <Route path="/work-orders/:id/edit" element={<WorkOrderEditPage />} />
  </>
);

async function seed(
  rig: AdminRig,
  entity: string,
  payload: Record<string, unknown>,
): Promise<string> {
  const op = await rig.node.localWrite({ entity, kind: "create", payload });
  await rig.loop.syncNow();
  await rig.loop.syncNow();
  rig.clock.advance(1000);
  return op.entity_id;
}

function pushedOps(rig: AdminRig): { ops: Op[] } {
  const seen = { ops: [] as Op[] };
  const push = rig.transport.push.bind(rig.transport);
  vi.spyOn(rig.transport, "push").mockImplementation(async (epoch, ops) => {
    for (const op of ops) if (!seen.ops.some((o) => o.op_id === op.op_id)) seen.ops.push(op);
    return push(epoch, ops);
  });
  return seen;
}

function fieldsOf(op: Op | undefined): string[] {
  return Object.keys(op?.payload ?? {})
    .filter((k) => !k.startsWith("_") && k !== "updated_at")
    .sort();
}

beforeEach(async () => {
  await activateLocale("en");
  vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(null, { status: 404 }));
});

afterEach(() => {
  vi.restoreAllMocks();
  clearSessionToken();
});

describe("Settings → Categories (contracts §28)", { timeout: 60_000 }, () => {
  it("a manager adds, renames and deletes; a taken name is refused; the asset keeps the name", async () => {
    const rig = await createAdminRig(700, { role: "manager", sites: [SITE_1] });
    const pushed = pushedOps(rig);
    render(<rig.App path="/settings/categories" routes={ROUTES} />);
    const assets = await screen.findByTestId("categories-asset", {}, SLOW);
    const addForm = within(assets).getByRole("form", { name: "New asset category" });
    fireEvent.change(within(addForm).getByLabelText("New category"), {
      target: { value: "  Packaging " },
    });
    fireEvent.click(within(addForm).getByRole("button", { name: "Add" }));
    await waitFor(
      () =>
        expect(
          [...rig.authority.store.scan("category")].map((c) => [
            c.fields.name,
            c.fields.applies_to,
          ]),
        ).toEqual([["Packaging", "asset"]]),
      SLOW,
    );
    // the same name again, any case: refused in the form, nothing written
    fireEvent.change(within(addForm).getByLabelText("New category"), {
      target: { value: "packaging" },
    });
    fireEvent.click(within(addForm).getByRole("button", { name: "Add" }));
    expect((await within(addForm).findByRole("alert")).textContent).toBe(
      "There is already a category with this name.",
    );
    // the same name for work orders is a different list
    const orders = screen.getByTestId("categories-work_order");
    const woForm = within(orders).getByRole("form", { name: "New work-order category" });
    fireEvent.change(within(woForm).getByLabelText("New category"), {
      target: { value: "Packaging" },
    });
    fireEvent.click(within(woForm).getByRole("button", { name: "Add" }));
    await waitFor(() => expect([...rig.authority.store.scan("category")]).toHaveLength(2), SLOW);

    const category = [...rig.authority.store.scan("category")].find(
      (c) => c.fields.applies_to === "asset",
    );
    const id = category?.entity_id ?? "";
    const asset = await seed(rig, "asset", { site_id: SITE_1, name: "Wrapper", category_id: id });

    // the page's own loop pulls the asset (STATUS gotcha: the provider has its own node)
    window.dispatchEvent(new Event("online"));
    // rename: one update with the name
    const table = within(assets).getByRole("table");
    await waitFor(() => expect(within(table).getByText("1")).toBeTruthy(), SLOW);
    fireEvent.click(within(table).getByRole("button", { name: "Rename" }));
    fireEvent.change(within(table).getByLabelText("New name"), { target: { value: "Packing" } });
    fireEvent.click(within(table).getByRole("button", { name: "Save" }));
    await waitFor(
      () => expect(rig.authority.store.get("category", id)?.fields.name).toBe("Packing"),
      SLOW,
    );
    const update = pushed.ops.find((o) => o.entity === "category" && o.kind === "update");
    expect(fieldsOf(update)).toEqual(["name"]);

    // delete: the dialog counts the assets that use it
    fireEvent.click(within(table).getByRole("button", { name: "Delete" }));
    const dialog = await screen.findByTestId("category-delete");
    expect(dialog.textContent).toContain("Delete “Packing”?");
    expect(dialog.textContent).toContain("1 asset uses it.");
    fireEvent.click(within(dialog).getByRole("button", { name: "Delete" }));
    await waitFor(
      () => expect(rig.authority.store.get("category", id)?.fields.deleted_at).toBeTruthy(),
      SLOW,
    );
    expect(within(assets).getByText("No categories yet.")).toBeTruthy();
    expect(rig.authority.store.get("asset", asset)?.fields.category_id).toBe(id);
  });

  it("technicians are turned away", async () => {
    const rig = await createAdminRig(701, { role: "technician", sites: [SITE_1] });
    render(<rig.App path="/settings/categories" routes={ROUTES} />);
    expect(await screen.findByText("Managers and admins only", {}, SLOW)).toBeTruthy();
  });
});

describe("categories on assets and work orders (contracts §28)", { timeout: 60_000 }, () => {
  it("the asset form writes category_id as a patch; the list filters; the page shows it", async () => {
    const rig = await createAdminRig(702, { role: "manager", sites: [SITE_1] });
    const packaging = await seed(rig, "category", { name: "Packaging", applies_to: "asset" });
    const utilities = await seed(rig, "category", { name: "Utilities", applies_to: "asset" });
    await seed(rig, "category", { name: "Electrical", applies_to: "work_order" });
    const old = await seed(rig, "category", { name: "Old", applies_to: "asset" });
    await rig.node.localWrite({ entity: "category", entity_id: old, kind: "delete", payload: {} });
    await rig.loop.syncNow();
    const wrapper = await seed(rig, "asset", { site_id: SITE_1, name: "Wrapper" });
    await seed(rig, "asset", { site_id: SITE_1, name: "Chiller", category_id: utilities });
    const pushed = pushedOps(rig);

    render(<rig.App path={`/assets/${wrapper}/edit`} routes={ROUTES} />);
    const form = await screen.findByTestId("asset-form", {}, SLOW);
    const select = within(form).getByLabelText(/^Category/) as HTMLSelectElement;
    // live asset categories only: no work-order one, no deleted one
    expect([...select.options].map((o) => o.textContent)).toEqual([
      "No category",
      "Packaging",
      "Utilities",
    ]);
    fireEvent.change(select, { target: { value: packaging } });
    fireEvent.click(within(form).getByRole("button", { name: "Save" }));
    await waitFor(
      () => expect(rig.authority.store.get("asset", wrapper)?.fields.category_id).toBe(packaging),
      SLOW,
    );
    const update = pushed.ops.find((o) => o.entity === "asset" && o.kind === "update");
    expect(fieldsOf(update)).toEqual(["category_id"]);
    expect(await screen.findByTestId("asset-category", {}, SLOW)).toHaveProperty(
      "textContent",
      "Packaging",
    );
  });

  it("/assets filters by category, and a removed category is shown as removed", async () => {
    const rig = await createAdminRig(703, { role: "manager", sites: [SITE_1] });
    const packaging = await seed(rig, "category", { name: "Packaging", applies_to: "asset" });
    const gone = await seed(rig, "category", { name: "Legacy", applies_to: "asset" });
    await seed(rig, "asset", { site_id: SITE_1, name: "Wrapper", category_id: packaging });
    await seed(rig, "asset", { site_id: SITE_1, name: "Chiller" });
    const legacy = await seed(rig, "asset", {
      site_id: SITE_1,
      name: "Old press",
      category_id: gone,
    });
    await rig.node.localWrite({ entity: "category", entity_id: gone, kind: "delete", payload: {} });
    await rig.loop.syncNow();
    const view = render(<rig.App path="/assets" routes={ROUTES} />);
    // Contracts §56: the category is a field of the Filter menu.
    fireEvent.click(await screen.findByTestId("filter-button", {}, SLOW));
    const filter = screen.getByLabelText("Category") as HTMLSelectElement;
    fireEvent.change(filter, { target: { value: packaging } });
    const results = await screen.findByTestId("asset-results");
    expect(
      within(results)
        .getAllByRole("link")
        .map((a) => a.textContent),
    ).toEqual(["Wrapper"]);
    view.unmount();

    render(<rig.App path={`/assets/${legacy}`} routes={ROUTES} />);
    expect((await screen.findByTestId("asset-category", {}, SLOW)).textContent).toBe(
      "Legacy (removed)",
    );
  });

  it("the work-order form writes category_id; the list filters; the page shows it", async () => {
    const rig = await createAdminRig(704, { role: "manager", sites: [SITE_1] });
    const electrical = await seed(rig, "category", {
      name: "Electrical",
      applies_to: "work_order",
    });
    await seed(rig, "category", { name: "Packaging", applies_to: "asset" });
    const pushed = pushedOps(rig);
    const view = render(<rig.App path="/work-orders/new" routes={ROUTES} />);
    const form = await screen.findByRole("form", { name: "Work order" }, SLOW);
    const select = within(form).getByLabelText(/^Category/) as HTMLSelectElement;
    expect([...select.options].map((o) => o.textContent)).toEqual(["No category", "Electrical"]);
    fireEvent.change(within(form).getByLabelText("Title"), { target: { value: "Rewire panel" } });
    fireEvent.change(select, { target: { value: electrical } });
    fireEvent.click(within(form).getByRole("button", { name: "Create work order" }));
    expect((await screen.findByTestId("wo-category", {}, SLOW)).textContent).toBe("Electrical");
    await waitFor(
      () =>
        expect(
          pushed.ops.find((o) => o.entity === "work_order" && o.kind === "create")?.payload
            .category_id,
        ).toBe(electrical),
      SLOW,
    );
    view.unmount();

    await seed(rig, "work_order", { site_id: SITE_1, title: "Grease", status: "open" });
    render(<rig.App path="/work-orders" routes={ROUTES} />);
    fireEvent.click(await screen.findByRole("button", { name: "All" }, SLOW));
    const table = screen.getByRole("table", { name: "Work orders" });
    await waitFor(() => expect(within(table).getAllByRole("row")).toHaveLength(3));
    fireEvent.click(screen.getByTestId("filter-button"));
    fireEvent.change(screen.getByLabelText("Category"), { target: { value: electrical } });
    const rows = within(table).getAllByRole("row").slice(1);
    expect(rows.map((r) => within(r).getAllByRole("cell")[1]?.textContent)).toEqual([
      "Rewire panel",
    ]);
  });
});
