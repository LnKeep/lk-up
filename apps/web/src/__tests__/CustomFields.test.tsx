// Custom fields in the app (contracts §41), against the in-process authority on the real matrix:
// Settings → Custom fields (add with the key from the label, edit, delete; the required flag kept
// in step with the org), Settings → Organization → Closing a work order, the Details section with
// inline edits on an asset, the forms writing values after the record, and the Done sheet blocked
// until the required fields have a value — the custom values written before the status update.

import { customCloseRef } from "@lkup/schema";
import { type Op, testkit } from "@lkup/sync";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { Route, Routes } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { activateLocale } from "../i18n.ts";
import { clearSessionToken } from "../lib/session.ts";
import { AssetDetailPage } from "../pages/AssetDetailPage.tsx";
import { AssetFormPage } from "../pages/AssetFormPage.tsx";
import { CustomFieldsPage } from "../pages/settings/CustomFieldsPage.tsx";
import { OrganizationPage } from "../pages/settings/OrganizationPage.tsx";
import { WorkOrderDetailPage } from "../pages/WorkOrderDetailPage.tsx";
import { WorkOrderNewPage } from "../pages/WorkOrderFormPage.tsx";
import { type AdminRig, createAdminRig } from "./admin-rig.tsx";
import { createRig, type Rig, SITE_1, seedWorkOrder } from "./sync-rig.tsx";

const { pushAccepted } = testkit;
const SLOW = { timeout: 10_000 };

const ADMIN_ROUTES = (
  <>
    <Route path="/settings/custom-fields" element={<CustomFieldsPage />} />
    <Route path="/settings/organization" element={<OrganizationPage />} />
  </>
);

function renderAt(rig: Rig, path: string) {
  return render(
    <rig.App path={path}>
      <Routes>
        <Route path="/assets/:id" element={<AssetDetailPage />} />
        <Route path="/assets/:id/edit" element={<AssetFormPage />} />
        <Route path="/work-orders/new" element={<WorkOrderNewPage />} />
        <Route path="/work-orders/:id" element={<WorkOrderDetailPage />} />
        <Route path="/work-orders" element={<h1>List</h1>} />
      </Routes>
    </rig.App>,
  );
}

/** A record written by the stand's system administrator, pulled into the rig. */
async function seedBySystem(
  rig: Rig,
  entity: string,
  payload: Record<string, unknown>,
  kind: "create" | "update" = "create",
  id?: string,
): Promise<string> {
  const { system } = rig.stand;
  const entityId = id ?? system.newId();
  await pushAccepted(rig.authority, system, [await system.op(entity, entityId, kind, payload)]);
  rig.clock.advance(1000);
  await rig.loop.syncNow();
  return entityId;
}

/** A record written by the admin rig's own person and confirmed. */
async function seedAsAdmin(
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

function defs(rig: Rig | AdminRig) {
  return [...rig.authority.store.scan("custom_field_def")];
}

function values(rig: Rig | AdminRig) {
  return [...rig.authority.store.scan("custom_field_value")];
}

function orgSettings(rig: Rig | AdminRig): unknown {
  return [...rig.authority.store.scan("org")][0]?.fields.settings;
}

/** The accepted ops of the authority as `entity/kind`, payload keys without the op metadata. */
function acceptedOps(rig: Rig | AdminRig): Array<{ what: string; keys: string[] }> {
  return rig.authority.log
    .filter((e) => e.receipt.result.status === "accepted")
    .map((e) => ({
      what: `${e.op.entity}/${e.op.kind}`,
      keys: Object.keys(e.op.payload)
        .filter((k) => !k.startsWith("_") && k !== "updated_at" && k !== "created_at")
        .sort(),
    }));
}

function fieldsOf(op: Op | undefined): string[] {
  return Object.keys(op?.payload ?? {})
    .filter((k) => !k.startsWith("_") && k !== "updated_at")
    .sort();
}

const VOLTAGE = {
  entity: "asset",
  key: "voltage",
  label: "Voltage",
  kind: "select",
  options: ["120 V", "480 V"],
};
const PERMIT = {
  entity: "work_order",
  key: "safety_permit",
  label: "Safety permit",
  kind: "boolean",
  required_on_close: true,
};

beforeEach(async () => {
  await activateLocale("en");
  vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(null, { status: 404 }));
});

afterEach(() => {
  vi.restoreAllMocks();
  clearSessionToken();
});

describe("Settings → Custom fields (contracts §41)", { timeout: 60_000 }, () => {
  it("an admin adds a choice field (the key from the label), a required work-order field kept in step with the org, edits and deletes", async () => {
    const rig = await createAdminRig(750, { role: "admin", sites: [SITE_1] });
    render(<rig.App path="/settings/custom-fields" routes={ADMIN_ROUTES} />);
    const assets = await screen.findByTestId("custom-fields-asset", {}, SLOW);
    const addAsset = within(assets).getByRole("form", { name: "New asset field" });
    // the key follows the label until typed over
    fireEvent.change(within(addAsset).getByLabelText(/^Label/), {
      target: { value: "Voltage (nominal)" },
    });
    expect((within(addAsset).getByLabelText(/^Key/) as HTMLInputElement).value).toBe(
      "voltage_nominal",
    );
    fireEvent.change(within(addAsset).getByLabelText(/^Kind/), { target: { value: "select" } });
    // a choice field without options is refused in the form
    fireEvent.click(within(addAsset).getByRole("button", { name: "Add field" }));
    expect((await within(addAsset).findByRole("alert")).textContent).toBe(
      "A choice field needs at least one option, one per line.",
    );
    expect(defs(rig)).toHaveLength(0);
    fireEvent.change(within(addAsset).getByLabelText(/^Options/), {
      target: { value: "120 V\n\n480 V\n" },
    });
    fireEvent.click(within(addAsset).getByRole("button", { name: "Add field" }));
    await waitFor(() => expect(defs(rig)).toHaveLength(1), SLOW);
    expect(defs(rig)[0]?.fields).toMatchObject({
      entity: "asset",
      key: "voltage_nominal",
      label: "Voltage (nominal)",
      kind: "select",
      options: ["120 V", "480 V"],
      position: 0,
    });
    // the same key again is refused
    fireEvent.change(within(addAsset).getByLabelText(/^Label/), {
      target: { value: "Voltage nominal" },
    });
    fireEvent.click(within(addAsset).getByRole("button", { name: "Add field" }));
    expect((await within(addAsset).findByRole("alert")).textContent).toBe(
      "Another field of this list already has this key.",
    );

    // a work-order field required to finish: the definition and the org's list, in step
    const orders = screen.getByTestId("custom-fields-work_order");
    const addWo = within(orders).getByRole("form", { name: "New work-order field" });
    fireEvent.change(within(addWo).getByLabelText(/^Label/), {
      target: { value: "Safety permit" },
    });
    fireEvent.change(within(addWo).getByLabelText(/^Kind/), { target: { value: "boolean" } });
    fireEvent.click(within(addWo).getByLabelText("Required to finish a work order"));
    fireEvent.click(within(addWo).getByRole("button", { name: "Add field" }));
    await waitFor(() => expect(defs(rig)).toHaveLength(2), SLOW);
    const permit = defs(rig).find((d) => d.fields.key === "safety_permit");
    expect(permit?.fields).toMatchObject({ kind: "boolean", required_on_close: true });
    await waitFor(
      () =>
        expect(orgSettings(rig)).toEqual({
          required_close_fields: [customCloseRef(permit?.entity_id ?? "")],
        }),
      SLOW,
    );
    expect(within(orders).getByTestId("def-required").textContent).toBe("Required to finish");

    // edit: only the label travels
    const table = within(assets).getByRole("table");
    fireEvent.click(within(table).getByRole("button", { name: "Edit" }));
    const edit = await screen.findByTestId("custom-field-edit");
    expect(edit.textContent).toContain("voltage_nominal");
    fireEvent.change(within(edit).getByLabelText(/^Label/), { target: { value: "Voltage" } });
    fireEvent.click(within(edit).getByRole("button", { name: "Save" }));
    await waitFor(
      () =>
        expect(defs(rig).find((d) => d.fields.key === "voltage_nominal")?.fields.label).toBe(
          "Voltage",
        ),
      SLOW,
    );
    const update = rig.authority.log.find(
      (e) => e.op.entity === "custom_field_def" && e.op.kind === "update",
    )?.op;
    expect(fieldsOf(update)).toEqual(["label"]);

    // delete the required field: soft-deleted, and the org no longer requires it
    fireEvent.click(within(orders).getByRole("button", { name: "Delete" }));
    const dialog = await screen.findByTestId("custom-field-delete");
    expect(dialog.textContent).toContain("Delete “Safety permit”?");
    expect(dialog.textContent).toContain("No record has a value in it.");
    fireEvent.click(within(dialog).getByRole("button", { name: "Delete" }));
    await waitFor(
      () =>
        expect(
          permit &&
            rig.authority.store.get("custom_field_def", permit.entity_id)?.fields.deleted_at,
        ).toBeTruthy(),
      SLOW,
    );
    await waitFor(() => expect(orgSettings(rig)).toBeNull(), SLOW);
    expect(within(orders).getByText("No custom fields yet.")).toBeTruthy();
  });

  it("managers are turned away", async () => {
    const rig = await createAdminRig(751, { role: "manager", sites: [SITE_1] });
    render(<rig.App path="/settings/custom-fields" routes={ADMIN_ROUTES} />);
    expect(await screen.findByText("Admins only", {}, SLOW)).toBeTruthy();
  });

  it("Organization → Closing a work order: the built-ins and the custom fields, the flag kept in step", async () => {
    const rig = await createAdminRig(752, { role: "admin", sites: [SITE_1] });
    const permit = await seedAsAdmin(rig, "custom_field_def", {
      ...PERMIT,
      required_on_close: false,
    });
    render(<rig.App path="/settings/organization" routes={ADMIN_ROUTES} />);
    const block = await screen.findByTestId("close-fields", {}, SLOW);
    const boxes = within(block).getAllByRole("checkbox") as HTMLInputElement[];
    expect(boxes.map((b) => b.getAttribute("data-close-field"))).toEqual([
      "cause",
      "action",
      "category_id",
      "asset_id",
      "assignee_id",
      // contracts §55: the failure codes
      "problem_code_id",
      "cause_code_id",
      "action_code_id",
      customCloseRef(permit),
    ]);
    expect(boxes.every((b) => !b.checked)).toBe(true);
    fireEvent.click(within(block).getByLabelText("Cause"));
    await waitFor(
      () => expect(orgSettings(rig)).toEqual({ required_close_fields: ["cause"] }),
      SLOW,
    );
    rig.clock.advance(1000);
    fireEvent.click(within(block).getByLabelText(/^Safety permit/));
    await waitFor(
      () =>
        expect(orgSettings(rig)).toEqual({
          required_close_fields: ["cause", customCloseRef(permit)],
        }),
      SLOW,
    );
    await waitFor(
      () =>
        expect(rig.authority.store.get("custom_field_def", permit)?.fields.required_on_close).toBe(
          true,
        ),
      SLOW,
    );
    rig.clock.advance(1000);
    fireEvent.click(within(block).getByLabelText("Cause"));
    await waitFor(
      () => expect(orgSettings(rig)).toEqual({ required_close_fields: [customCloseRef(permit)] }),
      SLOW,
    );
  });
});

describe("custom fields on the pages and forms (contracts §41)", { timeout: 60_000 }, () => {
  it("Details on an asset: a manager sets a value inline (a create), then changes it (a patch of value)", async () => {
    const rig = await createRig(753, "manager");
    await seedBySystem(rig, "custom_field_def", VOLTAGE);
    const asset = await seedBySystem(rig, "asset", {
      site_id: SITE_1,
      name: "Filler",
      code: "A-0007",
    });
    renderAt(rig, `/assets/${asset}`);
    const section = await screen.findByRole("region", { name: "Details" }, SLOW);
    expect(within(section).getByTestId("custom-field-value").textContent).toBe("—");
    fireEvent.click(within(section).getByRole("button", { name: "Edit Voltage" }));
    fireEvent.change(within(section).getByLabelText("Voltage"), { target: { value: "480 V" } });
    fireEvent.click(within(section).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(values(rig)).toHaveLength(1), SLOW);
    expect(values(rig)[0]?.fields).toMatchObject({
      site_id: SITE_1,
      entity: "asset",
      entity_id: asset,
      value: "480 V",
    });
    await waitFor(() =>
      expect(within(section).getByTestId("custom-field-value").textContent).toBe("480 V"),
    );
    fireEvent.click(within(section).getByRole("button", { name: "Edit Voltage" }));
    fireEvent.change(within(section).getByLabelText("Voltage"), { target: { value: "120 V" } });
    fireEvent.click(within(section).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(values(rig)[0]?.fields.value).toBe("120 V"), SLOW);
    const update = rig.authority.log.find(
      (e) => e.op.entity === "custom_field_value" && e.op.kind === "update",
    )?.op;
    expect(fieldsOf(update)).toEqual(["value"]);
    expect(values(rig)).toHaveLength(1);
  });

  it("an operator reads the asset's details without an Edit button; nothing shows without fields", async () => {
    const rig = await createRig(754, "operator");
    const asset = await seedBySystem(rig, "asset", { site_id: SITE_1, name: "Filler" });
    const view = renderAt(rig, `/assets/${asset}`);
    expect(await screen.findByRole("heading", { level: 1, name: "Filler" }, SLOW)).toBeTruthy();
    expect(screen.queryByTestId("custom-fields")).toBeNull();
    view.unmount();
    const def = await seedBySystem(rig, "custom_field_def", VOLTAGE);
    await seedBySystem(rig, "custom_field_value", {
      site_id: SITE_1,
      entity: "asset",
      entity_id: asset,
      def_id: def,
      value: "480 V",
    });
    renderAt(rig, `/assets/${asset}`);
    const section = await screen.findByRole("region", { name: "Details" }, SLOW);
    expect(within(section).getByTestId("custom-field-value").textContent).toBe("480 V");
    expect(within(section).queryByRole("button")).toBeNull();
  });

  it("the work order form shows the custom fields after the built-ins and writes their values after the record", async () => {
    const rig = await createRig(755, "technician");
    await seedBySystem(rig, "custom_field_def", PERMIT);
    await seedBySystem(rig, "custom_field_def", {
      entity: "work_order",
      key: "permit_no",
      label: "Permit number",
      kind: "text",
      position: 1,
    });
    renderAt(rig, "/work-orders/new");
    const form = await screen.findByRole("form", { name: "Work order" }, SLOW);
    // after the built-ins: the due date comes first in the document, then the two custom fields
    const due = within(form).getByLabelText(/^Due date/);
    const permitBox = within(form).getByLabelText(/^Safety permit/);
    const permitNo = within(form).getByLabelText(/^Permit number/);
    const before = (a: Element, b: Element) =>
      (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;
    expect(before(due, permitBox)).toBe(true);
    expect(before(permitBox, permitNo)).toBe(true);
    fireEvent.change(within(form).getByLabelText("Title"), { target: { value: "Rewire panel" } });
    fireEvent.click(within(form).getByLabelText(/^Safety permit/));
    fireEvent.change(within(form).getByLabelText(/^Permit number/), {
      target: { value: " P-77 " },
    });
    fireEvent.click(within(form).getByRole("button", { name: "Create work order" }));
    expect(
      await screen.findByRole("heading", { level: 1, name: "Rewire panel" }, SLOW),
    ).toBeTruthy();
    await waitFor(() => expect(values(rig)).toHaveLength(2), SLOW);
    const ops = acceptedOps(rig).filter(
      (o) => o.what.startsWith("work_order") || o.what.startsWith("custom_field_value"),
    );
    expect(ops.map((o) => o.what)).toEqual([
      "work_order/create",
      "custom_field_value/create",
      "custom_field_value/create",
    ]);
    expect(
      values(rig)
        .map((v) => v.fields.value)
        .sort(),
    ).toEqual(["P-77", true]);
    // the page's Details section shows them
    const section = await screen.findByRole("region", { name: "Details" }, SLOW);
    expect(
      within(section)
        .getAllByTestId("custom-field-value")
        .map((v) => v.textContent),
    ).toEqual(["Yes", "P-77"]);
  });

  it("the asset edit form writes only the changed custom value", async () => {
    const rig = await createRig(756, "manager");
    const voltage = await seedBySystem(rig, "custom_field_def", VOLTAGE);
    await seedBySystem(rig, "custom_field_def", {
      entity: "asset",
      key: "commissioned",
      label: "Commissioned",
      kind: "date",
      position: 1,
    });
    const asset = await seedBySystem(rig, "asset", {
      site_id: SITE_1,
      name: "Filler",
      code: "A-0007",
    });
    await seedBySystem(rig, "custom_field_value", {
      site_id: SITE_1,
      entity: "asset",
      entity_id: asset,
      def_id: voltage,
      value: "480 V",
    });
    renderAt(rig, `/assets/${asset}/edit`);
    const form = await screen.findByTestId("asset-form", {}, SLOW);
    expect((within(form).getByLabelText(/^Voltage/) as HTMLSelectElement).value).toBe("480 V");
    fireEvent.change(within(form).getByLabelText(/^Commissioned/), {
      target: { value: "2026-09-15" },
    });
    fireEvent.click(within(form).getByRole("button", { name: "Save" }));
    expect(await screen.findByRole("heading", { level: 1, name: "Filler" }, SLOW)).toBeTruthy();
    await waitFor(() => expect(values(rig)).toHaveLength(2), SLOW);
    const ops = acceptedOps(rig).filter(
      (o) => o.what.startsWith("asset/") || o.what.startsWith("custom_field_value"),
    );
    // no asset update (nothing built-in changed), no rewrite of the untouched voltage
    expect(ops.slice(-1).map((o) => o.what)).toEqual(["custom_field_value/create"]);
    expect(ops.filter((o) => o.what === "asset/update")).toHaveLength(0);
    expect(ops.filter((o) => o.what === "custom_field_value/update")).toHaveLength(0);
  });

  it("the Done sheet is blocked until the required fields have a value; the values go before the status", async () => {
    const rig = await createRig(757, "technician");
    const permit = await seedBySystem(rig, "custom_field_def", PERMIT);
    const orgId = [...rig.authority.store.scan("org")][0]?.entity_id ?? "";
    await seedBySystem(
      rig,
      "org",
      { settings: { required_close_fields: ["cause", customCloseRef(permit)] } },
      "update",
      orgId,
    );
    const wo = await seedWorkOrder(rig, { title: "Pump", status: "in_progress" });
    renderAt(rig, `/work-orders/${wo}`);
    expect(await screen.findByRole("heading", { level: 1, name: "Pump" }, SLOW)).toBeTruthy();
    const bar = screen.getByRole("group", { name: "Status actions" });
    fireEvent.click(within(bar).getByRole("button", { name: "Done" }));
    const sheet = within(bar).getByTestId("wo-done");
    expect(within(sheet).getByTestId("wo-done-missing").textContent).toBe(
      "Required to finish: Cause, Safety permit",
    );
    const confirm = within(sheet).getByRole("button", {
      name: "Confirm done",
    }) as HTMLButtonElement;
    expect(confirm.disabled).toBe(true);
    // cause is required: no "optional" marker on it; action keeps it
    expect(within(sheet).getByLabelText("Cause").getAttribute("aria-required")).toBe("true");
    expect(
      within(sheet)
        .getByLabelText(/^Action taken/)
        .getAttribute("aria-required"),
    ).toBeNull();
    fireEvent.change(within(sheet).getByLabelText("Cause"), { target: { value: "Worn belt" } });
    expect(within(sheet).getByTestId("wo-done-missing").textContent).toBe(
      "Required to finish: Safety permit",
    );
    expect(confirm.disabled).toBe(true);
    fireEvent.click(within(sheet).getByLabelText("Safety permit"));
    expect(within(sheet).queryByTestId("wo-done-missing")).toBeNull();
    expect(confirm.disabled).toBe(false);
    fireEvent.click(confirm);
    await waitFor(
      () => expect(rig.authority.store.get("work_order", wo)?.fields.status).toBe("done"),
      SLOW,
    );
    expect(rig.authority.store.get("work_order", wo)?.fields.cause).toBe("Worn belt");
    const ops = acceptedOps(rig)
      .filter(
        (o) =>
          o.what.startsWith("custom_field_value") ||
          o.what.startsWith("work_order/update") ||
          o.what.startsWith("wo_status"),
      )
      .slice(-3);
    expect(ops.map((o) => o.what)).toEqual([
      "custom_field_value/create",
      "work_order/update",
      "wo_status_transition/append",
    ]);
    expect(ops[1]?.keys).toEqual(["cause", "closed_at", "closed_by", "status"]);
    expect(values(rig)[0]?.fields).toMatchObject({ entity_id: wo, def_id: permit, value: true });
  });

  it("nothing required: the sheet is as before, and Done goes through", async () => {
    const rig = await createRig(758, "technician");
    const wo = await seedWorkOrder(rig, { title: "Pump", status: "in_progress" });
    renderAt(rig, `/work-orders/${wo}`);
    expect(await screen.findByRole("heading", { level: 1, name: "Pump" }, SLOW)).toBeTruthy();
    const bar = screen.getByRole("group", { name: "Status actions" });
    fireEvent.click(within(bar).getByRole("button", { name: "Done" }));
    const sheet = within(bar).getByTestId("wo-done");
    expect(within(sheet).queryByTestId("wo-done-missing")).toBeNull();
    expect(
      within(sheet)
        .getByLabelText(/^Cause(optional)?$/)
        .getAttribute("aria-required"),
    ).toBeNull();
    fireEvent.click(within(sheet).getByRole("button", { name: "Confirm done" }));
    await waitFor(
      () => expect(rig.authority.store.get("work_order", wo)?.fields.status).toBe("done"),
      SLOW,
    );
  });
});
