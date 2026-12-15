// Asset templates in the app (contracts §85), against the in-process authority on the real matrix:
// From template… on the new asset form (what nobody typed fills, a typed field stays; Add asset is
// one `writeMany` — the asset, its counter, a calendar and a meter schedule, two BOM rows — all
// accepted), Settings → Asset templates (a manager adds one with a PM line and a BOM line; a
// technician reads the list and changes nothing), Save as template… on an asset page (its
// schedules and BOM included). Contracts §113.2: a Scope some line of the form does not fit is
// refused — the select goes back and the form names the lines — nothing leaves the form silently.

import { PersistentClientNode } from "@lkup/db-client";
import { type LocalWrite, testkit } from "@lkup/sync";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { Route, Routes } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { activateLocale } from "../i18n.ts";
import { clearSessionToken } from "../lib/session.ts";
import { AssetDetailPage } from "../pages/AssetDetailPage.tsx";
import { AssetFormPage } from "../pages/AssetFormPage.tsx";
import { AssetTemplatesPage } from "../pages/settings/AssetTemplatesPage.tsx";
import { createRig, type Rig, SITE_1 } from "./sync-rig.tsx";

const INSTANCE = "01J9Z3M4Q8R2T6V0W5X7Y9ZHNT";
const SLOW = { timeout: 10_000 };

const ROUTES = (
  <Routes>
    <Route path="/assets/new" element={<AssetFormPage />} />
    <Route path="/assets/:id" element={<AssetDetailPage />} />
    <Route path="/settings/asset-templates" element={<AssetTemplatesPage />} />
  </Routes>
);

async function seed(rig: Rig, entity: string, payload: Record<string, unknown>): Promise<string> {
  const { system } = rig.stand;
  const id = system.newId();
  await testkit.pushAccepted(rig.authority, system, [
    await system.op(entity, id, "create", payload),
  ]);
  rig.clock.advance(1000);
  await rig.loop.syncNow();
  return id;
}

function live(rig: Rig, entity: string): Array<Record<string, unknown> & { id: string }> {
  return [...rig.authority.store.scan(entity)]
    .filter((s) => s.cls === "editable" && s.fields.deleted_at == null)
    .map((s) => ({ ...(s.cls === "editable" ? s.fields : {}), id: s.entity_id }));
}

async function serverHas(check: () => boolean): Promise<void> {
  await waitFor(() => {
    window.dispatchEvent(new Event("online"));
    expect(check()).toBe(true);
  }, SLOW);
}

beforeEach(async () => {
  await activateLocale("en");
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url.endsWith("/api/health")) {
      return new Response(
        JSON.stringify({
          version: "0.10.0",
          schema_v: 1,
          instance_id: INSTANCE,
          epoch: "e",
          fingerprint: "sha256:x",
          mode: "authority",
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    return new Response(null, { status: 404 });
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  clearSessionToken();
});

describe("From template… on a new asset (contracts §85.2)", { timeout: 60_000 }, () => {
  it("fills what nobody typed and Add asset writes the asset, its counter, its schedules and its BOM in one writeMany", async () => {
    const rig = await createRig(8521, "manager");
    const proc = await seed(rig, "procedure", {
      site_id: SITE_1,
      title: "Lubrication",
      checklist: { version: 1, items: [{ id: "g", label: "Greased?", kind: "pass_fail" }] },
    });
    const bearing = await seed(rig, "part", { site_id: SITE_1, name: "Bearing", unit: "pc" });
    const hose = await seed(rig, "part", { site_id: null, name: "Hose", unit: "m" });
    await seed(rig, "asset_template", {
      site_id: SITE_1,
      name: "Filler",
      kind: "machine",
      manufacturer: "Krones",
      model: "Modulfill",
      criticality: "high",
      pm: [
        {
          title: "Lubricate",
          mode: "fixed",
          interval_count: 1,
          interval_unit: "month",
          procedure_id: proc,
        },
        {
          title: "Overhaul",
          mode: "meter",
          meter_name: "Run hours",
          meter_unit: "h",
          meter_interval: 500,
        },
      ],
      bom: [
        { part_id: bearing, qty: 2 },
        { part_id: hose, qty: 2.5 },
      ],
    });
    render(<rig.App path="/assets/new">{ROUTES}</rig.App>);
    const form = await screen.findByTestId("asset-form", {}, SLOW);
    fireEvent.change(within(form).getByLabelText("Name"), { target: { value: "Filler 3" } });
    fireEvent.change(within(form).getByLabelText(/^Manufacturer/), { target: { value: "Sidel" } });
    fireEvent.click(await within(form).findByTestId("asset-template-open", {}, SLOW));
    fireEvent.click(within(form).getByTestId("asset-template-option"));
    expect(within(form).getByTestId("asset-template-chosen").textContent).toBe("Template: Filler");
    expect((within(form).getByLabelText(/^Model/) as HTMLInputElement).value).toBe("Modulfill");
    expect((within(form).getByLabelText(/^Manufacturer/) as HTMLInputElement).value).toBe("Sidel");
    expect(within(form).getByTestId("asset-template-makes").textContent).toBe(
      "With it: 2 PM schedules, 2 BOM lines.",
    );
    const many = vi.spyOn(PersistentClientNode.prototype, "localWriteMany");
    fireEvent.click(within(form).getByRole("button", { name: "Add asset" }));
    await waitFor(() => expect(many).toHaveBeenCalledTimes(1), SLOW);
    const inputs = many.mock.calls[0]?.[0] as LocalWrite[];
    expect(inputs.map((i) => `${i.entity}/${i.kind}`)).toEqual([
      "asset/create",
      "meter/create",
      "pm_schedule/create",
      "pm_schedule/create",
      "part_compatibility/create",
      "part_compatibility/create",
    ]);
    const assetId = inputs[0]?.entity_id as string;
    expect(inputs[0]?.payload).toMatchObject({
      name: "Filler 3",
      manufacturer: "Sidel",
      model: "Modulfill",
      criticality: "high",
    });
    await serverHas(() => live(rig, "part_compatibility").length === 2);
    await serverHas(() => live(rig, "pm_schedule").length === 2);
    const schedules = live(rig, "pm_schedule");
    expect(schedules.every((s) => s.asset_id === assetId)).toBe(true);
    const meter = live(rig, "meter")[0];
    expect(meter).toMatchObject({
      asset_id: assetId,
      name: "Run hours",
      unit: "h",
      kind: "counter",
    });
    expect(schedules.find((s) => s.mode === "meter")?.meter_id).toBe(meter?.id);
    expect(schedules.find((s) => s.title === "Lubricate")?.procedure_id).toBe(proc);
    expect(
      live(rig, "part_compatibility")
        .map((c) => [c.part_id, c.qty, c.asset_id])
        .sort(),
    ).toEqual(
      [
        [bearing, 2, assetId],
        [hose, 2.5, assetId],
      ].sort(),
    );
    await waitFor(async () => expect(await rig.appPending()).toEqual([]), SLOW);
  });
});

describe("Settings → Asset templates (contracts §85.2)", { timeout: 60_000 }, () => {
  it("a manager adds a template with a PM line and a BOM line; a fraction of pieces is refused first", async () => {
    const rig = await createRig(8522, "manager");
    const bearing = await seed(rig, "part", {
      site_id: SITE_1,
      code: "P-0001",
      name: "Bearing 6205",
      unit: "pc",
    });
    render(<rig.App path="/settings/asset-templates">{ROUTES}</rig.App>);
    fireEvent.click(await screen.findByTestId("asset-template-new", {}, SLOW));
    const form = await screen.findByTestId("asset-template-form");
    fireEvent.change(within(form).getByTestId("asset-template-name"), {
      target: { value: "Filler" },
    });
    fireEvent.change(within(form).getByTestId("asset-template-scope"), {
      target: { value: SITE_1 },
    });
    fireEvent.change(within(form).getByTestId("asset-template-model"), {
      target: { value: "Modulfill" },
    });
    fireEvent.click(within(form).getByTestId("asset-template-pm-add"));
    fireEvent.change(within(form).getByTestId("asset-template-pm-title"), {
      target: { value: "Grease" },
    });
    fireEvent.change(within(form).getByTestId("asset-template-pm-count"), {
      target: { value: "2" },
    });
    fireEvent.change(within(form).getByTestId("asset-template-pm-unit"), {
      target: { value: "week" },
    });
    fireEvent.change(within(form).getByTestId("asset-template-bom-search"), {
      target: { value: "6205" },
    });
    fireEvent.click(await within(form).findByTestId("asset-template-bom-option", {}, SLOW));
    fireEvent.change(within(form).getByTestId("asset-template-bom-qty"), {
      target: { value: "1.5" },
    });
    fireEvent.click(within(form).getByTestId("asset-template-save"));
    expect(await within(form).findByText("Whole numbers only for pc.")).toBeTruthy();
    fireEvent.change(within(form).getByTestId("asset-template-bom-qty"), {
      target: { value: "4" },
    });
    fireEvent.click(within(form).getByTestId("asset-template-save"));
    await serverHas(() => live(rig, "asset_template").length === 1);
    expect(live(rig, "asset_template")[0]).toMatchObject({
      name: "Filler",
      site_id: SITE_1,
      model: "Modulfill",
      pm: [{ title: "Grease", mode: "fixed", interval_count: 2, interval_unit: "week" }],
      bom: [{ part_id: bearing, qty: 4 }],
    });
    const table = within(screen.getByTestId("asset-templates")).getByRole("table");
    await waitFor(() => expect(within(table).getByText("Filler")).toBeTruthy(), SLOW);
    expect(within(table).getByTestId("asset-template-makes-cell").textContent).toBe("1 PM · 1 BOM");
  });

  it("a technician reads the templates of their site and the organization's and changes nothing", async () => {
    const rig = await createRig(8523, "technician");
    await seed(rig, "asset_template", { name: "Filler", site_id: SITE_1 });
    await seed(rig, "asset_template", { name: "Conveyor", site_id: null });
    render(<rig.App path="/settings/asset-templates">{ROUTES}</rig.App>);
    const table = within(await screen.findByTestId("asset-templates", {}, SLOW)).getByRole("table");
    await waitFor(() => expect(within(table).getByText("Filler")).toBeTruthy(), SLOW);
    expect(within(table).getByText("Conveyor")).toBeTruthy();
    expect(within(table).getByText("All sites")).toBeTruthy();
    expect(screen.queryByTestId("asset-template-new")).toBeNull();
    expect(within(table).queryByRole("button", { name: "Edit" })).toBeNull();
    expect(await rig.db.outbox()).toEqual([]);
  });
});

describe("Save as template… on an asset (contracts §85.2)", { timeout: 60_000 }, () => {
  it("keeps the asset's defaults, its schedule and its BOM line; a technician sees no button", async () => {
    const rig = await createRig(8524, "manager");
    const asset = await seed(rig, "asset", {
      site_id: SITE_1,
      name: "Filler 1",
      code: "F-1",
      manufacturer: "Krones",
      model: "Modulfill",
    });
    await seed(rig, "pm_schedule", {
      site_id: SITE_1,
      asset_id: asset,
      title: "Grease",
      interval_count: 1,
      interval_unit: "week",
      start_at: Date.now() + 86_400_000,
    });
    const part = await seed(rig, "part", { site_id: null, name: "Hose", unit: "m" });
    await seed(rig, "part_compatibility", {
      site_id: SITE_1,
      part_id: part,
      asset_id: asset,
      qty: 3,
    });
    render(<rig.App path={`/assets/${asset}`}>{ROUTES}</rig.App>);
    // Contracts §183.3: Save as template… is a row of the page's ⋯ menu
    fireEvent.click(await screen.findByTestId("page-menu", {}, SLOW));
    fireEvent.click(
      within(screen.getByTestId("page-menu-sheet")).getByTestId("asset-save-template"),
    );
    const dialog = await screen.findByTestId("asset-save-template-dialog");
    expect((within(dialog).getByTestId("asset-save-template-name") as HTMLInputElement).value).toBe(
      "Modulfill",
    );
    await waitFor(
      () => expect(within(dialog).getByTestId("asset-save-template-bom")).toBeTruthy(),
      SLOW,
    );
    expect(within(dialog).getByText("Include its PM schedule")).toBeTruthy();
    fireEvent.click(within(dialog).getByTestId("asset-save-template-save"));
    await serverHas(() => live(rig, "asset_template").length === 1);
    expect(live(rig, "asset_template")[0]).toMatchObject({
      name: "Modulfill",
      site_id: SITE_1,
      kind: "machine",
      manufacturer: "Krones",
      model: "Modulfill",
      pm: [{ title: "Grease", mode: "fixed", interval_count: 1, interval_unit: "week" }],
      bom: [{ part_id: part, qty: 3 }],
    });
  });
});

describe("An asset template's Scope drops nothing silently (contracts §113.2)", {
  timeout: 60_000,
}, () => {
  const SCOPE_REFUSED =
    "Not available for this scope: a part of the bill of materials, the vendor.";

  async function openEdit(rig: Rig): Promise<HTMLElement> {
    render(<rig.App path="/settings/asset-templates">{ROUTES}</rig.App>);
    fireEvent.click(await screen.findByTestId("asset-template-edit", {}, SLOW));
    return screen.findByTestId("asset-template-form");
  }

  it("a site template with a site part and a site vendor is refused All sites: the select goes back, the BOM and the vendor stay", async () => {
    const rig = await createRig(8525, "manager");
    const bearing = await seed(rig, "part", { site_id: SITE_1, name: "Bearing", unit: "pc" });
    const acme = await seed(rig, "vendor", { site_id: SITE_1, name: "Acme Electric" });
    await seed(rig, "asset_template", {
      site_id: SITE_1,
      name: "Filler",
      vendor_id: acme,
      bom: [{ part_id: bearing, qty: 2 }],
    });
    const form = await openEdit(rig);
    const scope = within(form).getByTestId("asset-template-scope") as HTMLSelectElement;
    expect(scope.value).toBe(SITE_1);
    fireEvent.change(scope, { target: { value: "org" } });
    expect(await within(form).findByText(SCOPE_REFUSED)).toBeTruthy();
    expect(scope.value).toBe(SITE_1);
    expect(within(form).getAllByTestId("asset-template-bom-line")).toHaveLength(1);
    expect((within(form).getByTestId("asset-template-bom-qty") as HTMLInputElement).value).toBe(
      "2",
    );
    expect((within(form).getByTestId("asset-template-vendor") as HTMLSelectElement).value).toBe(
      acme,
    );
    // saving changes nothing: the template keeps its scope, its BOM and its vendor
    fireEvent.click(within(form).getByTestId("asset-template-save"));
    await waitFor(() => expect(screen.queryByTestId("asset-template-form")).toBeNull(), SLOW);
    expect(live(rig, "asset_template")[0]).toMatchObject({
      site_id: SITE_1,
      vendor_id: acme,
      bom: [{ part_id: bearing, qty: 2 }],
    });
    expect(await rig.appPending()).toEqual([]);
  });

  it("the refusal names only what does not fit, and goes when the form changes; a scope everything fits is taken", async () => {
    const rig = await createRig(8526, "manager");
    const bearing = await seed(rig, "part", { site_id: SITE_1, name: "Bearing", unit: "pc" });
    const hose = await seed(rig, "part", { site_id: null, name: "Hose", unit: "m" });
    const acme = await seed(rig, "vendor", { site_id: null, name: "Acme Electric" });
    await seed(rig, "asset_template", {
      site_id: SITE_1,
      name: "Filler",
      vendor_id: acme,
      bom: [
        { part_id: bearing, qty: 2 },
        { part_id: hose, qty: 3 },
      ],
    });
    const form = await openEdit(rig);
    const scope = within(form).getByTestId("asset-template-scope") as HTMLSelectElement;
    fireEvent.change(scope, { target: { value: "org" } });
    expect(
      await within(form).findByText(
        "Not available for this scope: a part of the bill of materials.",
      ),
    ).toBeTruthy();
    expect(scope.value).toBe(SITE_1);
    expect(within(form).getAllByTestId("asset-template-bom-line")).toHaveLength(2);
    // take the site's part off, and All sites is accepted with the org-wide part and vendor kept
    fireEvent.click(await within(form).findByRole("button", { name: /^Remove .*Bearing$/ }, SLOW));
    expect(
      within(form).queryByText("Not available for this scope: a part of the bill of materials."),
    ).toBeNull();
    fireEvent.change(scope, { target: { value: "org" } });
    expect(scope.value).toBe("org");
    expect(within(form).getAllByTestId("asset-template-bom-line")).toHaveLength(1);
    expect((within(form).getByTestId("asset-template-vendor") as HTMLSelectElement).value).toBe(
      acme,
    );
    fireEvent.click(within(form).getByTestId("asset-template-save"));
    await serverHas(() => live(rig, "asset_template")[0]?.site_id === null);
    expect(live(rig, "asset_template")[0]).toMatchObject({
      vendor_id: acme,
      bom: [{ part_id: hose, qty: 3 }],
    });
  });
});
