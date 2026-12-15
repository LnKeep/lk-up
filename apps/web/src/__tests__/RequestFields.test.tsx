// Contracts §65.2–65.3 in the app: request fields under Settings → Custom fields (the two flags),
// `/requests/new` with a required field and «What kind of problem?» (the request and its values in
// one batch), the category's responsible person under Settings → Categories, and Accept: the
// assignee pre-filled with the responsible person, the category and the values copied to the work
// order. The in-process authority is the real matrix.

import { testkit } from "@lkup/sync";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { Route, Routes } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { activateLocale } from "../i18n.ts";
import { clearSessionToken } from "../lib/session.ts";
import { RequestDetailPage } from "../pages/RequestDetailPage.tsx";
import { RequestNewPage } from "../pages/RequestNewPage.tsx";
import { CategoriesPage } from "../pages/settings/CategoriesPage.tsx";
import { CustomFieldsPage } from "../pages/settings/CustomFieldsPage.tsx";
import { createAdminRig } from "./admin-rig.tsx";
import { createRig, type Rig, SITE_1 } from "./sync-rig.tsx";

const { pushAccepted } = testkit;
const SLOW = { timeout: 10_000 };

function renderAt(rig: Rig, path: string) {
  return render(
    <rig.App path={path}>
      <Routes>
        <Route path="/requests/new" element={<RequestNewPage />} />
        <Route path="/requests/:id" element={<RequestDetailPage />} />
        <Route path="/settings/categories" element={<CategoriesPage />} />
        <Route path="/work-orders/:id" element={<h1>Work order page</h1>} />
      </Routes>
    </rig.App>,
  );
}

async function seed(rig: Rig, entity: string, payload: Record<string, unknown>): Promise<string> {
  const { system } = rig.stand;
  const id = system.newId();
  await pushAccepted(rig.authority, system, [await system.op(entity, id, "create", payload)]);
  rig.clock.advance(1000);
  await rig.loop.syncNow();
  return id;
}

const SPEED = {
  entity: "request",
  key: "line_speed",
  label: "Line speed",
  kind: "number",
  on_report: true,
  required: true,
};

beforeEach(async () => {
  await activateLocale("en");
  vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(null, { status: 404 }));
});
afterEach(() => {
  clearSessionToken();
  vi.restoreAllMocks();
});

describe("request fields and the category (contracts §65)", { timeout: 60_000 }, () => {
  it("an admin adds a request field shown on the report page and required when reporting", async () => {
    const rig = await createAdminRig(765, { role: "admin", sites: [SITE_1] });
    render(
      <rig.App
        path="/settings/custom-fields"
        routes={<Route path="/settings/custom-fields" element={<CustomFieldsPage />} />}
      />,
    );
    const list = await screen.findByTestId("custom-fields-request", {}, SLOW);
    const add = within(list).getByRole("form", { name: "New request field" });
    fireEvent.change(within(add).getByLabelText(/^Label/), { target: { value: "Line speed" } });
    fireEvent.change(within(add).getByLabelText(/^Kind/), { target: { value: "number" } });
    fireEvent.click(within(add).getByLabelText("Show on the report page (no sign-in)"));
    fireEvent.click(within(add).getByLabelText("Required when reporting"));
    fireEvent.click(within(add).getByRole("button", { name: "Add field" }));
    await waitFor(
      () => expect([...rig.authority.store.scan("custom_field_def")]).toHaveLength(1),
      SLOW,
    );
    expect([...rig.authority.store.scan("custom_field_def")][0]?.fields).toMatchObject({
      entity: "request",
      key: "line_speed",
      kind: "number",
      on_report: true,
      required: true,
    });
    await waitFor(() => expect(within(list).getByTestId("def-on-report")).toBeTruthy());
    expect(within(list).getByTestId("def-required-report").textContent).toBe(
      "Required when reporting",
    );
    // the work-order list offers no such flags
    const orders = screen.getByTestId("custom-fields-work_order");
    expect(within(orders).queryByLabelText("Required when reporting")).toBeNull();
  });

  it("/requests/new: a required field blocks the send; the request, its category and value go together", async () => {
    const rig = await createRig(766, "operator");
    const speed = await seed(rig, "custom_field_def", SPEED);
    const mech = await seed(rig, "category", { name: "Mechanical", applies_to: "work_order" });
    await seed(rig, "category", { name: "Pumps", applies_to: "asset" });
    renderAt(rig, "/requests/new");
    const form = await screen.findByRole("form", { name: "Report a problem" });
    fireEvent.change(within(form).getByLabelText("What is wrong?"), {
      target: { value: "Belt slips" },
    });
    // only work-order categories are offered
    const kind = (await within(form).findByLabelText(
      /^What kind of problem\?/,
    )) as HTMLSelectElement;
    expect([...kind.options].map((o) => o.textContent)).toEqual(["No category", "Mechanical"]);
    fireEvent.change(kind, { target: { value: mech } });
    fireEvent.click(within(form).getByRole("button", { name: "Send report" }));
    await waitFor(() => expect(within(form).getByText("Required.")).toBeTruthy());
    expect([...rig.authority.store.scan("request")]).toHaveLength(0);
    fireEvent.change(within(form).getByLabelText("Line speed"), { target: { value: "7.5" } });
    fireEvent.click(within(form).getByRole("button", { name: "Send report" }));
    await waitFor(
      () => expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("Belt slips"),
      SLOW,
    );
    // The page wrote through the app's node, not `rig.node`: wait until its queue is empty, i.e.
    // the whole push is committed (the authority commits op by op).
    await waitFor(async () => expect(await rig.appPending()).toEqual([]), SLOW);
    const [req] = [...rig.authority.store.scan("request")];
    expect(req?.fields).toMatchObject({ category_id: mech, reporter_id: rig.person.actor_id });
    const values = [...rig.authority.store.scan("custom_field_value")];
    expect(values.map((v) => v.fields)).toEqual([
      expect.objectContaining({
        entity: "request",
        entity_id: req?.entity_id,
        def_id: speed,
        value: 7.5,
      }),
    ]);
    // the request and its value were one batch: consecutive in the authority's log
    const ops = rig.authority.log.map((e) => `${e.op.entity}/${e.op.kind}`);
    const at = ops.indexOf("request/create");
    expect(ops.slice(at, at + 2)).toEqual(["request/create", "custom_field_value/create"]);
    // the request page shows the kind of problem and the field
    await waitFor(() => expect(screen.getByTestId("req-category").textContent).toBe("Mechanical"));
    expect(screen.getByText("Report fields")).toBeTruthy();
  });

  it("Settings → Categories: a manager names the responsible person of a work-order category", async () => {
    const rig = await createRig(767, "manager");
    const mech = await seed(rig, "category", { name: "Mechanical", applies_to: "work_order" });
    await seed(rig, "category", { name: "Pumps", applies_to: "asset" });
    renderAt(rig, "/settings/categories");
    const list = await screen.findByTestId("categories-work_order", {}, SLOW);
    const pick = (await within(list).findByLabelText(
      "Responsible for Mechanical",
    )) as HTMLSelectElement;
    await waitFor(() =>
      expect([...pick.options].some((o) => o.value === rig.person.actor_id)).toBe(true),
    );
    fireEvent.change(pick, { target: { value: rig.person.actor_id } });
    await waitFor(
      () =>
        expect(rig.authority.store.get("category", mech)?.fields.responsible_id).toBe(
          rig.person.actor_id,
        ),
      SLOW,
    );
    // asset categories have no responsible person
    expect(
      within(screen.getByTestId("categories-asset")).queryByTestId("category-responsible"),
    ).toBeNull();
  });

  it("Accept: the responsible person pre-filled, the category and the values copied, one batch", async () => {
    const rig = await createRig(768, "manager");
    const speed = await seed(rig, "custom_field_def", SPEED);
    const woSpeed = await seed(rig, "custom_field_def", {
      entity: "work_order",
      key: "line_speed",
      label: "Line speed",
      kind: "number",
    });
    const mech = await seed(rig, "category", {
      name: "Mechanical",
      applies_to: "work_order",
      responsible_id: rig.person.actor_id,
    });
    const req = await seed(rig, "request", {
      site_id: SITE_1,
      title: "Belt slips",
      status: "new",
      reporter_id: null,
      category_id: mech,
    });
    await seed(rig, "custom_field_value", {
      site_id: SITE_1,
      entity: "request",
      entity_id: req,
      def_id: speed,
      value: 12,
    });
    renderAt(rig, `/requests/${req}`);
    const bar = await screen.findByRole("group", { name: "Request actions" }, SLOW);
    fireEvent.click(within(bar).getByRole("button", { name: "Accept" }));
    const sheet = screen.getByTestId("req-accept");
    expect((within(sheet).getByLabelText(/^Assignee/) as HTMLSelectElement).value).toBe(
      rig.person.actor_id,
    );
    fireEvent.click(within(sheet).getByRole("button", { name: "Create work order" }));
    await waitFor(
      () => expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("Work order page"),
      SLOW,
    );
    await waitFor(
      () => expect(rig.authority.store.get("request", req)?.fields.status).toBe("accepted"),
      SLOW,
    );
    const woId = String(rig.authority.store.get("request", req)?.fields.work_order_id);
    expect(rig.authority.store.get("work_order", woId)?.fields).toMatchObject({
      assignee_id: rig.person.actor_id,
      category_id: mech,
      source_request_id: req,
    });
    const copied = [...rig.authority.store.scan("custom_field_value")].filter(
      (v) => v.fields.entity_id === woId,
    );
    expect(copied.map((v) => [v.fields.def_id, v.fields.value])).toEqual([[woSpeed, 12]]);
    const ops = rig.authority.log.map((e) => `${e.op.entity}/${e.op.kind}`);
    const at = ops.indexOf("work_order/create");
    expect(ops.slice(at, at + 3)).toEqual([
      "work_order/create",
      "custom_field_value/create",
      "request/update",
    ]);
  });
});
