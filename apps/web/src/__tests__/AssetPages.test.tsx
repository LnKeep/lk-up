// Assets and locations (contracts §21): the two trees with search and the status filter, the
// code field, the forms (create, patch-only edit, duplicate code), the long asset page per role,
// the location page, the label sheets and the CSV imports of assets and people — all against
// the in-process authority on the real matrix.

import { type Op, testkit } from "@lkup/sync";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { Route, Routes } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { activateLocale } from "../i18n.ts";
import { formatAssetQr } from "../lib/asset-qr.ts";
import { clearSessionToken } from "../lib/session.ts";
import { AssetDetailPage } from "../pages/AssetDetailPage.tsx";
import { AssetFormPage } from "../pages/AssetFormPage.tsx";
import { AssetImportPage } from "../pages/AssetImportPage.tsx";
import { AssetLabelsPage } from "../pages/AssetLabelsPage.tsx";
import { AssetsPage } from "../pages/AssetsPage.tsx";
import { LocationDetailPage } from "../pages/LocationDetailPage.tsx";
import { LocationFormPage } from "../pages/LocationFormPage.tsx";
import { PeopleImportPage } from "../pages/settings/PeopleImportPage.tsx";
import { CrumbsProvider, useCrumbChain } from "../shell/crumbs.tsx";
import { type AdminRig, createAdminRig, SITE_1, SITE_2 } from "./admin-rig.tsx";
import { createRig, type Rig, seedWorkOrder } from "./sync-rig.tsx";

const INSTANCE = "01J9Z3M4Q8R2T6V0W5X7Y9ZHNT";

/** Writes sign ops and touch the database: give navigations after a write more than a second. */
const SLOW = { timeout: 10_000 };

const ROUTES = (
  <>
    <Route path="/assets" element={<AssetsPage />} />
    <Route path="/assets/new" element={<AssetFormPage />} />
    <Route path="/assets/import" element={<AssetImportPage />} />
    <Route path="/assets/labels" element={<AssetLabelsPage />} />
    <Route path="/assets/:id" element={<AssetDetailPage />} />
    <Route path="/assets/:id/edit" element={<AssetFormPage />} />
    <Route path="/locations/new" element={<LocationFormPage />} />
    <Route path="/locations/:id" element={<LocationDetailPage />} />
    <Route path="/locations/:id/edit" element={<LocationFormPage />} />
    <Route path="/settings/people/import" element={<PeopleImportPage />} />
    <Route path="/settings/people" element={<h1>People list</h1>} />
  </>
);

/** What the open page handed the shell through `useCrumbs`, as text (contracts §182.2). */
function Chain() {
  const chain = useCrumbChain();
  return <output data-testid="chain">{chain?.map((c) => `${c.label} ${c.to}`).join(" | ")}</output>;
}

/** A record written by the rig's own node and confirmed by the authority. */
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

/** A record created by the stand's system admin (someone else), pulled into the rig. */
async function seedBySystem(
  rig: Rig,
  entity: string,
  payload: Record<string, unknown>,
): Promise<string> {
  const { system } = rig.stand;
  const id = system.newId();
  await testkit.pushAccepted(rig.authority, system, [
    await system.op(entity, id, "create", payload),
  ]);
  rig.clock.advance(1000);
  await rig.loop.syncNow();
  return id;
}

/** Every op the page pushed to the in-process authority. */
function pushedOps(rig: AdminRig): { ops: Op[] } {
  const seen = { ops: [] as Op[] };
  const push = rig.transport.push.bind(rig.transport);
  vi.spyOn(rig.transport, "push").mockImplementation(async (epoch, ops) => {
    for (const op of ops) if (!seen.ops.some((o) => o.op_id === op.op_id)) seen.ops.push(op);
    return push(epoch, ops);
  });
  return seen;
}

function assetsOf(rig: AdminRig) {
  return [...rig.authority.store.scan("asset")].filter((s) => !s.fields.deleted_at);
}

beforeEach(async () => {
  await activateLocale("en");
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url.endsWith("/api/health")) {
      return new Response(
        JSON.stringify({
          version: "0.6.1",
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

describe("/assets — trees, search, filter, code field (contracts §21)", { timeout: 60_000 }, () => {
  it("shows both trees, flattens on search and status, opens an asset by its code", async () => {
    const rig = await createAdminRig(300, { role: "manager", sites: [SITE_1] });
    const hall = await seed(rig, "location", { site_id: SITE_1, name: "Hall 1" });
    const line = await seed(rig, "location", { site_id: SITE_1, name: "Line 2", parent_id: hall });
    const press = await seed(rig, "asset", {
      site_id: SITE_1,
      name: "Press",
      code: "PR-1",
      location_id: line,
      status: "down",
      serial: "SN-4411",
    });
    await seed(rig, "asset", { site_id: SITE_1, name: "Die", code: "PR-1-D", parent_id: press });
    await seed(rig, "asset", { site_id: SITE_1, name: "Loose pump" });
    render(<rig.App path="/assets" routes={ROUTES} />);

    const tree = await screen.findByTestId("asset-tree-locations");
    await waitFor(
      () => expect(within(tree).getByRole("link", { name: "Loose pump" })).toBeTruthy(),
      SLOW,
    );
    for (const name of ["Add asset", "Add location", "Import CSV", "Print labels"]) {
      expect(screen.getByRole("link", { name })).toBeTruthy();
    }
    expect(within(tree).getByRole("heading", { name: "Site 1" })).toBeTruthy();
    expect(within(tree).getByRole("link", { name: "Hall 1" }).getAttribute("href")).toBe(
      `/locations/${hall}`,
    );
    // the die sits under the press, which sits in Hall 1 / Line 2; the pump has no location
    const lineItem = tree.querySelector(`[data-location="${line}"]`) as HTMLElement;
    expect(within(lineItem).getByRole("link", { name: "Press" })).toBeTruthy();
    expect(within(lineItem).getByRole("link", { name: "Die" })).toBeTruthy();
    expect(within(tree).getByText("No location")).toBeTruthy();
    expect(within(tree).getByText("A-0001")).toBeTruthy();
    expect(within(tree).getByRole("img", { name: "Stopped" })).toBeTruthy();

    fireEvent.click(within(tree).getByRole("button", { name: "Collapse Hall 1" }));
    expect(within(tree).queryByRole("link", { name: "Press" })).toBeNull();
    fireEvent.click(within(tree).getByRole("button", { name: "Expand Hall 1" }));
    expect(within(tree).getByRole("link", { name: "Press" })).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Assets" }));
    const byAsset = screen.getByTestId("asset-tree-assets");
    const pressRow = byAsset.querySelector(`[data-asset="${press}"]`) as HTMLElement;
    expect(pressRow.textContent).toContain("Hall 1 / Line 2");
    expect(within(byAsset).getByRole("button", { name: "Collapse Press" })).toBeTruthy();

    fireEvent.change(screen.getByLabelText("Search"), { target: { value: "sn-44" } });
    let results = screen.getByTestId("asset-results");
    expect(within(results).getAllByRole("listitem")).toHaveLength(1);
    expect(within(results).getByRole("link", { name: "Press" })).toBeTruthy();
    expect(screen.getByRole("link", { name: "Print labels" }).getAttribute("href")).toBe(
      `/assets/labels?ids=${press}`,
    );
    fireEvent.change(screen.getByLabelText("Search"), { target: { value: "" } });
    // Contracts §56: the status is a box in the Filter menu.
    fireEvent.click(screen.getByTestId("filter-button"));
    fireEvent.click(
      within(screen.getByRole("dialog", { name: "Filters" })).getByRole("checkbox", {
        name: "Running",
      }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Done" }));
    results = screen.getByTestId("asset-results");
    expect(
      within(results)
        .getAllByRole("link")
        .map((a) => a.textContent),
    ).toEqual(["Loose pump", "Die"]); // A-0001 (numbered by the server) before PR-1-D
    expect(screen.getByText("2 assets")).toBeTruthy();

    // the code field: an unknown code, then a known one in another case
    const code = screen.getByLabelText("Asset code");
    fireEvent.change(code, { target: { value: "ZZ-9" } });
    fireEvent.click(screen.getByRole("button", { name: "Open" }));
    expect((await screen.findByRole("alert")).textContent).toContain("No asset with the code ZZ-9");
    fireEvent.change(code, { target: { value: formatAssetQr(press, INSTANCE) } });
    fireEvent.click(screen.getByRole("button", { name: "Open" }));
    expect(await screen.findByRole("heading", { level: 1, name: "Press" }, SLOW)).toBeTruthy();
  });

  it("a technician gets the trees and the code field, not the manager's actions", async () => {
    const rig = await createRig(301, "technician");
    await seedBySystem(rig, "location", { site_id: SITE_1, name: "Hall 1" });
    render(
      <rig.App path="/assets">
        <Routes>{ROUTES}</Routes>
      </rig.App>,
    );
    expect(await screen.findByRole("link", { name: "Hall 1" })).toBeTruthy();
    expect(screen.getByLabelText("Asset code")).toBeTruthy();
    expect(screen.queryByRole("link", { name: "Add asset" })).toBeNull();
    expect(screen.queryByRole("link", { name: "Import CSV" })).toBeNull();
    // no BarcodeDetector in jsdom and not the phone app: no Scan button, the field stays
    expect(screen.queryByRole("button", { name: "Scan" })).toBeNull();
  });
});

describe("asset and location forms (contracts §21)", { timeout: 60_000 }, () => {
  it("creates a location and an asset in it; the server numbers the asset", async () => {
    const rig = await createAdminRig(302, { role: "manager", sites: [SITE_1] });
    const hall = await seed(rig, "location", { site_id: SITE_1, name: "Hall 1", code: "H1" });
    const pushed = pushedOps(rig);
    render(<rig.App path={`/locations/new?parent=${hall}`} routes={ROUTES} />);
    const form = await screen.findByTestId("location-form");
    expect((within(form).getByLabelText(/^Inside/) as HTMLSelectElement).value).toBe(hall);
    fireEvent.change(within(form).getByLabelText(/^Name/), { target: { value: "Line 2" } });
    fireEvent.change(within(form).getByLabelText(/^Code/), { target: { value: "h1" } });
    fireEvent.click(within(form).getByRole("button", { name: "Add location" }));
    expect((await within(form).findByRole("alert")).textContent).toBe(
      "Hall 1 already has this code on this site.",
    );
    fireEvent.change(within(form).getByLabelText(/^Code/), { target: { value: "" } });
    fireEvent.click(within(form).getByRole("button", { name: "Add location" }));
    expect(await screen.findByRole("heading", { level: 1, name: "Line 2" }, SLOW)).toBeTruthy();
    await waitFor(
      () =>
        expect(
          [...rig.authority.store.scan("location")].find((l) => l.fields.name === "Line 2")?.fields,
        ).toMatchObject({ parent_id: hall, site_id: SITE_1 }),
      SLOW,
    );

    // Add asset here → the form has the location; an empty code is numbered by the server
    fireEvent.click(screen.getByRole("link", { name: "Add asset here" }));
    const assetForm = await screen.findByTestId("asset-form");
    fireEvent.change(within(assetForm).getByLabelText(/^Name/), { target: { value: "Lathe" } });
    fireEvent.change(within(assetForm).getByLabelText(/^Serial number/), {
      target: { value: " SN-1 " },
    });
    fireEvent.click(within(assetForm).getByRole("button", { name: "Add asset" }));
    expect(await screen.findByRole("heading", { level: 1, name: "Lathe" }, SLOW)).toBeTruthy();
    await waitFor(() => expect(screen.getByTestId("asset-code").textContent).toBe("A-0001"), SLOW);
    const create = pushed.ops.find((o) => o.entity === "asset" && o.kind === "create");
    expect(create?.payload).toMatchObject({
      name: "Lathe",
      serial: "SN-1",
      kind: "machine",
      status: "operational",
      site_id: SITE_1,
    });
    expect(create?.payload).not.toHaveProperty("code");
    expect(create?.payload).not.toHaveProperty("parent_id");
    expect(screen.getByTestId("asset-location").textContent).toBe("Hall 1 / Line 2");
  });

  it("an edit sends only the changed fields; a taken code is refused in the form", async () => {
    const rig = await createAdminRig(303, { role: "manager", sites: [SITE_1] });
    await seed(rig, "asset", { site_id: SITE_1, name: "Press", code: "PR-1" });
    const lathe = await seed(rig, "asset", { site_id: SITE_1, name: "Lathe", code: "LA-1" });
    const pushed = pushedOps(rig);
    render(<rig.App path={`/assets/${lathe}/edit`} routes={ROUTES} />);
    const form = await screen.findByTestId("asset-form");
    fireEvent.change(within(form).getByLabelText(/^Code/), { target: { value: "pr-1" } });
    fireEvent.click(within(form).getByRole("button", { name: "Save" }));
    expect((await within(form).findByRole("alert")).textContent).toBe(
      "Press already has this code on this site.",
    );
    fireEvent.change(within(form).getByLabelText(/^Code/), { target: { value: "" } });
    fireEvent.click(within(form).getByRole("button", { name: "Save" }));
    expect((await within(form).findByRole("alert")).textContent).toBe(
      "The code cannot be removed: labels already carry it.",
    );
    fireEvent.change(within(form).getByLabelText(/^Code/), { target: { value: "LA-1" } });
    fireEvent.change(within(form).getByLabelText(/^Model/), { target: { value: "Haas ST-10" } });
    fireEvent.change(within(form).getByLabelText(/^Status/), { target: { value: "degraded" } });
    fireEvent.click(within(form).getByRole("button", { name: "Save" }));
    expect(await screen.findByRole("heading", { level: 1, name: "Lathe" }, SLOW)).toBeTruthy();
    await waitFor(
      () =>
        expect(rig.authority.store.get("asset", lathe)?.fields).toMatchObject({
          model: "Haas ST-10",
          status: "degraded",
          code: "LA-1",
        }),
      SLOW,
    );
    const update = pushed.ops.find((o) => o.entity === "asset" && o.kind === "update");
    const fields = Object.keys(update?.payload ?? {}).filter((k) => !k.startsWith("_"));
    expect(fields.sort()).toEqual(["model", "status", "updated_at"]);
  });
});

/** The test ids of what the action bar shows, in order. */
function barIds(bar: HTMLElement): string[] {
  return [...bar.querySelectorAll("[data-testid]")]
    .map((e) => e.getAttribute("data-testid") ?? "")
    .filter(
      (id) =>
        id === "asset-primary" ||
        id === "asset-more" ||
        /^asset-(quick-fix|report|remark|check|add-reading|print-label|new-work-order)$/.test(id),
    );
}

/** Opens the bar's ⋯ and reads its rows; nothing when the bar has no ⋯. */
function menuOf(bar: HTMLElement): string[] {
  const more = within(bar).queryByTestId("asset-more");
  if (!more) return [];
  fireEvent.click(more);
  const rows = within(screen.getByTestId("asset-more-sheet"))
    .getAllByRole("menuitem")
    .map((i) => i.textContent ?? "");
  fireEvent.click(more);
  return rows;
}

describe("/assets/:id — the long page per role (contracts §21)", { timeout: 60_000 }, () => {
  it("shows the asset with its QR, parts, open work orders first, and the action bar by role", async () => {
    const rig = await createAdminRig(305, { role: "manager", sites: [SITE_1] });
    const hall = await seed(rig, "location", { site_id: SITE_1, name: "Hall 1" });
    const press = await seed(rig, "asset", {
      site_id: SITE_1,
      name: "Press 200 t",
      code: "PR-1",
      location_id: hall,
      criticality: "high",
      manufacturer: "Schuler",
    });
    await seed(rig, "asset", { site_id: SITE_1, name: "Hydraulic unit", parent_id: press });
    const done = await seed(rig, "work_order", {
      site_id: SITE_1,
      title: "Replace seal",
      status: "open",
      asset_id: press,
    });
    for (const status of ["in_progress", "done"]) {
      await rig.node.localWrite({
        entity: "work_order",
        entity_id: done,
        kind: "update",
        payload: { status },
      });
      await rig.loop.syncNow();
      await rig.loop.syncNow();
      rig.clock.advance(1000);
    }
    await seed(rig, "work_order", {
      site_id: SITE_1,
      title: "Oil leak",
      status: "open",
      asset_id: press,
    });
    render(<rig.App path={`/assets/${press}`} routes={ROUTES} />);
    expect(await screen.findByRole("heading", { level: 1, name: "Press 200 t" })).toBeTruthy();
    expect(screen.getByTestId("asset-code").textContent).toBe("PR-1");
    expect(screen.getByTestId("asset-status").textContent).toBe("Running");
    // Contracts §183.3: «A-0001 · Machine» in the label, «critical to the line» after the status
    expect(screen.getByTestId("asset-code").parentElement?.textContent).toBe("PR-1 · Machine");
    expect(screen.getByText("· critical to the line")).toBeTruthy();
    expect(screen.queryByText("High criticality")).toBeNull();
    expect(screen.getByRole("link", { name: "Hall 1" }).getAttribute("href")).toBe(
      `/locations/${hall}`,
    );
    expect(screen.getByRole("link", { name: /Hydraulic unit/ })).toBeTruthy();
    expect(screen.getByText("Schuler")).toBeTruthy();
    expect(screen.getByText("No photo yet.")).toBeTruthy();
    const qr = await screen.findByRole("img", { name: "QR code of Press 200 t" });
    expect(qr.getAttribute("data-qr")).toBe(formatAssetQr(press, INSTANCE));
    expect(qr.innerHTML).toContain("<svg");
    expect(screen.getByRole("link", { name: "Print label" }).getAttribute("href")).toBe(
      `/assets/labels?ids=${press}`,
    );
    expect(within(screen.getByTestId("asset-wo-open")).getByText("Oil leak")).toBeTruthy();
    expect(within(screen.getByTestId("asset-wo-history")).getByText("Replace seal")).toBeTruthy();
    // Contracts §183.4: from 900 px the first three buttons and ⋯ for the rest
    const bar = screen.getByTestId("asset-actions");
    expect(barIds(bar)).toEqual(["asset-primary", "asset-quick-fix", "asset-report", "asset-more"]);
    expect(
      within(bar)
        .getAllByRole("link")
        .map((a) => [a.textContent, a.getAttribute("href")]),
    ).toEqual([
      ["New work order", `/work-orders/new?asset=${press}`],
      ["Report a problem", `/requests/new?asset=${press}`],
    ]);
    expect(menuOf(bar)).toEqual(["Tell the mechanic", "Print label"]);
    // Contracts §183.3: Edit is a link in the header; History and Save as template… are in ⋯
    expect(screen.getByTestId("asset-edit").getAttribute("href")).toBe(`/assets/${press}/edit`);
    fireEvent.click(screen.getByTestId("page-menu"));
    expect(
      within(screen.getByTestId("page-menu-sheet"))
        .getAllByRole("menuitem")
        .map((i) => i.textContent),
    ).toEqual(["History", "Save as template…"]);
    expect(screen.queryByRole("button", { name: "History" })).toBeNull();
    expect(screen.getByRole("button", { name: "Add photo" })).toBeTruthy();
  });

  it("the bar by role: one main button first, ⋯ for the rest; a viewer has no bar (contracts §183.4)", async () => {
    for (const [seedNo, role, shown, more] of [
      [
        312,
        "technician",
        ["New work order", "Report a problem"],
        ["Tell the mechanic", "Print label"],
      ],
      [313, "operator", ["Report a problem", "Tell the mechanic", "Print label"], []],
      [314, "viewer", null, []],
    ] as const) {
      const rig = await createRig(seedNo, role);
      const press = await seedBySystem(rig, "asset", {
        site_id: SITE_1,
        name: "Press",
        code: "PR-1",
      });
      const view = render(
        <rig.App path={`/assets/${press}`}>
          <Routes>{ROUTES}</Routes>
        </rig.App>,
      );
      expect(await screen.findByRole("heading", { level: 1, name: "Press" }, SLOW)).toBeTruthy();
      const bar = screen.queryByTestId("asset-actions");
      if (shown === null) {
        expect(bar, role).toBeNull();
      } else {
        expect(
          within(bar as HTMLElement)
            .getAllByRole("link")
            .map((a) => a.textContent),
          role,
        ).toEqual(shown);
        // the first of them is the main one
        expect(within(bar as HTMLElement).getByTestId("asset-primary").textContent, role).toBe(
          shown[0],
        );
        expect(menuOf(bar as HTMLElement), role).toEqual(more);
      }
      expect(screen.queryByRole("button", { name: "Add photo" })).toBeNull();
      view.unmount();
    }
  });

  it("on a phone the bar is the main button and ⋯ with the rest, in the role's order", async () => {
    screenOf(390);
    for (const [seedNo, role, main, more] of [
      [
        315,
        "technician",
        "New work order",
        ["Quick fix", "Report a problem", "Tell the mechanic", "Print label"],
      ],
      [
        316,
        "manager",
        "New work order",
        ["Quick fix", "Report a problem", "Tell the mechanic", "Print label"],
      ],
      [317, "operator", "Report a problem", ["Tell the mechanic", "Print label"]],
    ] as const) {
      const rig = await createRig(seedNo, role);
      const press = await seedBySystem(rig, "asset", {
        site_id: SITE_1,
        name: "Press",
        code: "PR-1",
      });
      const view = render(
        <rig.App path={`/assets/${press}`}>
          <Routes>{ROUTES}</Routes>
        </rig.App>,
      );
      await screen.findByRole("heading", { level: 1, name: "Press" }, SLOW);
      const bar = screen.getByTestId("asset-actions");
      expect(barIds(bar), role).toEqual(["asset-primary", "asset-more"]);
      expect(within(bar).getByTestId("asset-primary").textContent, role).toBe(main);
      expect(menuOf(bar), role).toEqual(more);
      view.unmount();
    }
    screenOf(null);
  });

  it("a choice in ⋯ goes where its button went; Quick fix opens its sheet in the bar", async () => {
    const rig = await createRig(318, "technician");
    const press = await seedBySystem(rig, "asset", {
      site_id: SITE_1,
      name: "Press",
      code: "PR-1",
    });
    render(
      <rig.App path={`/assets/${press}`}>
        <Routes>
          {ROUTES}
          <Route path="/remarks/new" element={<h1>Tell the mechanic form</h1>} />
        </Routes>
      </rig.App>,
    );
    await screen.findByRole("heading", { level: 1, name: "Press" }, SLOW);
    const bar = screen.getByTestId("asset-actions");
    fireEvent.click(within(bar).getByTestId("asset-more"));
    fireEvent.click(within(screen.getByTestId("asset-more-sheet")).getByTestId("asset-remark"));
    expect(
      await screen.findByRole("heading", { level: 1, name: "Tell the mechanic form" }),
    ).toBeTruthy();
  });

  it("hands the shell its crumbs: Assets › the places it stands in › the machines it is part of (contracts §183.3)", async () => {
    const rig = await createAdminRig(319, { role: "manager", sites: [SITE_1] });
    const hall = await seed(rig, "location", { site_id: SITE_1, name: "Hall 1" });
    const line = await seed(rig, "location", { site_id: SITE_1, name: "Line 2", parent_id: hall });
    const press = await seed(rig, "asset", {
      site_id: SITE_1,
      name: "Press",
      code: "PR-1",
      location_id: line,
    });
    const die = await seed(rig, "asset", { site_id: SITE_1, name: "Die", parent_id: press });
    render(
      <rig.App path={`/assets/${die}`}>
        <CrumbsProvider>
          <Chain />
          <Routes>{ROUTES}</Routes>
        </CrumbsProvider>
      </rig.App>,
    );
    await screen.findByRole("heading", { level: 1, name: "Die" }, SLOW);
    // the Die stands where its machine stands (a sub-assembly has no place of its own), then the machine
    await waitFor(
      () =>
        expect(screen.getByTestId("chain").textContent).toBe(
          `Assets /assets | Hall 1 /locations/${hall} | Line 2 /locations/${line} | Press /assets/${press}`,
        ),
      SLOW,
    );
    fireEvent.click(screen.getByRole("link", { name: /Press/ }));
    await screen.findByRole("heading", { level: 1, name: "Press" }, SLOW);
    await waitFor(
      () =>
        expect(screen.getByTestId("chain").textContent).toBe(
          `Assets /assets | Hall 1 /locations/${hall} | Line 2 /locations/${line}`,
        ),
      SLOW,
    );
  });

  it("an unknown id is not found", async () => {
    const rig = await createAdminRig(306, { role: "manager", sites: [SITE_1] });
    render(<rig.App path="/assets/01J9Z3M4Q8R2T6V0W5X7Y9ZZZZ" routes={ROUTES} />);
    expect(await screen.findByText("Asset not found")).toBeTruthy();
    expect(screen.getByRole("link", { name: "Back to assets" }).getAttribute("href")).toBe(
      "/assets",
    );
  });
});

/** A screen `width` px wide for `useNarrowerThan`: `(max-width: N px)` matches when N >= width. */
function screenOf(width: number | null): void {
  const g = globalThis as { matchMedia?: unknown };
  if (width === null) {
    g.matchMedia = undefined;
    return;
  }
  g.matchMedia = (query: string) => ({
    matches: Number(/max-width:\s*(\d+)px/.exec(query)?.[1] ?? 0) >= width,
    media: query,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  });
}

describe("/assets/:id — rows by role (contracts §183.1, §183.2)", { timeout: 60_000 }, () => {
  afterEach(() => {
    screenOf(null);
    sessionStorage.clear();
  });

  const heads = () => screen.queryAllByTestId(/^asset-section-.+-head$/);
  const keys = () =>
    heads().map((h) =>
      (h.getAttribute("data-testid") ?? "").replace(/^asset-section-|-head$/g, ""),
    );
  const head = (key: string) => screen.getByTestId(`asset-section-${key}-head`);
  const opened = () =>
    heads()
      .filter((h) => h.getAttribute("aria-expanded") === "true")
      .map((h) => (h.getAttribute("data-testid") ?? "").replace(/^asset-section-|-head$/g, ""));

  async function machineWithWork(rig: Rig): Promise<string> {
    const press = await seedBySystem(rig, "asset", {
      site_id: SITE_1,
      name: "Press",
      code: "PR-1",
    });
    await seedWorkOrder(rig, { title: "Oil leak", asset_id: press });
    await seedWorkOrder(rig, { title: "Worn seal", asset_id: press });
    await seedWorkOrder(rig, { title: "Old repair", asset_id: press, status: "done" });
    await seedBySystem(rig, "meter", {
      site_id: SITE_1,
      asset_id: press,
      name: "Run hours",
      unit: "h",
      kind: "counter",
    });
    return press;
  }

  function open(rig: Rig, path: string) {
    return render(
      <rig.App path={path}>
        <Routes>{ROUTES}</Routes>
      </rig.App>,
    );
  }

  it("a technician on a phone: the role's rows in order, Work orders open, the counts on the heads", async () => {
    screenOf(390);
    const rig = await createRig(320, "technician");
    const press = await machineWithWork(rig);
    open(rig, `/assets/${press}`);
    await screen.findByRole("heading", { level: 1, name: "Press" }, SLOW);
    expect(keys()).toEqual([
      "work-orders",
      "meters",
      "parts",
      "documents",
      "downtime",
      "details",
      "history",
    ]);
    await waitFor(
      () => expect(head("work-orders").textContent).toBe("Work orders2 open · 3›"),
      SLOW,
    );
    expect(head("meters").textContent).toBe("Meters1›");
    // no BOM line, no document, no stop: the head says no count
    expect(head("parts").textContent).toBe("Parts and BOM›");
    expect(head("documents").textContent).toBe("Documents›");
    expect(head("downtime").textContent).toBe("Downtime›");
    expect(opened()).toEqual(["work-orders"]);
    // a closed row stays mounted
    expect(screen.getByTestId("asset-section-details").querySelector("[hidden]")).not.toBeNull();
    expect(screen.getByTestId("asset-wo-open")).toBeTruthy();
    // what a person opens stays open on the next machine
    fireEvent.click(head("history"));
    expect(JSON.parse(sessionStorage.getItem("lkup.asset-rows") ?? "[]")).toEqual(["history"]);
  });

  it("a manager: work orders and downtime open, value after them, the technician's rows after that", async () => {
    screenOf(390);
    const rig = await createRig(321, "manager");
    const press = await machineWithWork(rig);
    open(rig, `/assets/${press}`);
    await screen.findByRole("heading", { level: 1, name: "Press" }, SLOW);
    expect(keys()).toEqual([
      "work-orders",
      "downtime",
      "value",
      "meters",
      "documents",
      "parts",
      "details",
      "history",
    ]);
    expect(opened()).toEqual(["work-orders", "downtime"]);
    // Value is a row of its own for a manager, not the end of Details
    expect(
      screen.getByTestId("asset-section-value").querySelector("#asset-value-title"),
    ).not.toBeNull();
    expect(
      screen.getByTestId("asset-section-details").querySelector("#asset-value-title"),
    ).toBeNull();
  });

  it("a technician keeps Value at the end of Details; a viewer has the same rows", async () => {
    screenOf(390);
    for (const [seedNo, role] of [
      [322, "technician"],
      [323, "viewer"],
    ] as const) {
      const rig = await createRig(seedNo, role);
      const press = await machineWithWork(rig);
      const view = open(rig, `/assets/${press}`);
      await screen.findByRole("heading", { level: 1, name: "Press" }, SLOW);
      expect(keys(), role).toContain("details");
      expect(keys(), role).not.toContain("value");
      await waitFor(
        () =>
          expect(
            screen.getByTestId("asset-section-details").querySelector("#asset-value-title"),
            role,
          ).not.toBeNull(),
        SLOW,
      );
      view.unmount();
    }
  });

  it("an operator: downtime, documents, details, History — closed, except Downtime while the machine is stopped", async () => {
    screenOf(390);
    const rig = await createRig(324, "operator");
    const press = await seedBySystem(rig, "asset", {
      site_id: SITE_1,
      name: "Press",
      code: "PR-1",
    });
    const view = open(rig, `/assets/${press}`);
    await screen.findByRole("heading", { level: 1, name: "Press" }, SLOW);
    // no Work orders, Meters, Parts and BOM, Positions or Value: their gates and the role's page
    expect(keys()).toEqual(["downtime", "documents", "details", "history"]);
    expect(opened()).toEqual([]);
    view.unmount();

    const stopped = await createRig(325, "operator");
    const down = await seedBySystem(stopped, "asset", { site_id: SITE_1, name: "Press" });
    await seedBySystem(stopped, "downtime_event", {
      site_id: SITE_1,
      asset_id: down,
      started_at: Date.now() - 60 * 60 * 1000,
    });
    open(stopped, `/assets/${down}`);
    await screen.findByRole("heading", { level: 1, name: "Press" }, SLOW);
    await waitFor(() => expect(opened()).toEqual(["downtime"]), SLOW);
    expect(head("downtime").textContent).toBe("Downtime1 stop · 90 days›");
  });

  it("#asset-meters-title and ?reading=first open the Meters row on a phone", async () => {
    screenOf(390);
    for (const [seedNo, suffix] of [
      [326, "#asset-meters-title"],
      [327, "?reading=first"],
    ] as const) {
      const rig = await createRig(seedNo, "technician");
      const press = await machineWithWork(rig);
      const view = open(rig, `/assets/${press}${suffix}`);
      await screen.findByRole("heading", { level: 1, name: "Press" }, SLOW);
      await waitFor(
        () => expect(head("meters").getAttribute("aria-expanded"), suffix).toBe("true"),
        SLOW,
      );
      view.unmount();
      sessionStorage.clear();
    }
  });

  it("from 900 px there are no heads and every section shows; from 1280 px two columns, History under both", async () => {
    const rig = await createRig(328, "technician");
    const press = await machineWithWork(rig);
    screenOf(1000);
    const one = open(rig, `/assets/${press}`);
    await screen.findByRole("heading", { level: 1, name: "Press" }, SLOW);
    expect(heads()).toHaveLength(0);
    expect(document.querySelector(".asset__cols")).toBeNull();
    expect(
      [...document.querySelectorAll("[data-testid^='asset-section-']")].map((e) =>
        (e.getAttribute("data-testid") ?? "").replace("asset-section-", ""),
      ),
    ).toEqual(["work-orders", "meters", "parts", "documents", "downtime", "details", "history"]);
    expect(document.querySelector("[hidden]")).toBeNull();
    one.unmount();

    screenOf(1300);
    open(rig, `/assets/${press}`);
    await screen.findByRole("heading", { level: 1, name: "Press" }, SLOW);
    const cols = document.querySelector(".asset__cols") as HTMLElement;
    const inside = (el: Element) =>
      [...el.querySelectorAll("[data-testid^='asset-section-']")].map((e) =>
        (e.getAttribute("data-testid") ?? "").replace("asset-section-", ""),
      );
    const [left, right] = [...cols.querySelectorAll(".asset__col")];
    expect(inside(left as Element)).toEqual(["work-orders", "downtime"]);
    expect(inside(right as Element)).toEqual(["meters", "parts", "documents", "details"]);
    const history = screen.getByTestId("asset-section-history");
    expect(cols.contains(history)).toBe(false);
    expect(cols.compareDocumentPosition(history) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });
});

describe("location page, labels and imports (contracts §21)", { timeout: 60_000 }, () => {
  it("the location page lists what is inside and prints its labels", async () => {
    const rig = await createAdminRig(307, { role: "manager", sites: [SITE_1] });
    const hall = await seed(rig, "location", { site_id: SITE_1, name: "Hall 1" });
    const line = await seed(rig, "location", { site_id: SITE_1, name: "Line 2", parent_id: hall });
    const press = await seed(rig, "asset", {
      site_id: SITE_1,
      name: "Press",
      code: "PR-1",
      location_id: line,
    });
    const die = await seed(rig, "asset", { site_id: SITE_1, name: "Die", parent_id: press });
    render(
      <rig.App path={`/locations/${line}`}>
        <CrumbsProvider>
          <Chain />
          <Routes>{ROUTES}</Routes>
        </CrumbsProvider>
      </rig.App>,
    );
    expect(await screen.findByRole("heading", { level: 1, name: "Line 2" }, SLOW)).toBeTruthy();
    // no hand-made «← Assets / Hall 1» line (contracts §182.8): the way up is the shell's crumbs
    expect(screen.queryByRole("link", { name: "Hall 1" })).toBeNull();
    await waitFor(
      () =>
        expect(screen.getByTestId("chain").textContent).toBe(
          `Assets /assets | Hall 1 /locations/${hall}`,
        ),
      SLOW,
    );
    const here = screen.getByTestId("location-assets");
    expect(
      within(here)
        .getAllByRole("link")
        .map((a) => a.textContent),
    ).toEqual(["Die", "Press"]); // the die was numbered A-0001 by the server
    expect(screen.getByRole("link", { name: "Print labels" }).getAttribute("href")).toBe(
      `/assets/labels?ids=${die},${press}`,
    );
    expect(screen.getByRole("link", { name: "Add location inside" }).getAttribute("href")).toBe(
      `/locations/new?parent=${line}`,
    );
  });

  it("labels: 30 per Letter sheet, one per page at 50 × 25 mm", async () => {
    const rig = await createAdminRig(308, { role: "manager", sites: [SITE_1] });
    for (let i = 1; i <= 31; i++) {
      await rig.node.localWrite({
        entity: "asset",
        kind: "create",
        payload: { site_id: SITE_1, name: `Machine ${i}`, code: `M-${i}` },
      });
    }
    await rig.loop.syncNow();
    await rig.loop.syncNow();
    rig.clock.advance(1000);
    render(<rig.App path="/assets/labels" routes={ROUTES} />);
    await waitFor(() => expect(screen.getAllByTestId("label-sheet")).toHaveLength(2), SLOW);
    const [first, second] = screen.getAllByTestId("label-sheet");
    expect(within(first as HTMLElement).getAllByTestId("label")).toHaveLength(30);
    expect(within(second as HTMLElement).getAllByTestId("label")).toHaveLength(1);
    // natural code order: M-1, M-2, … M-10 …
    expect(within(first as HTMLElement).getAllByTestId("label")[1]?.textContent).toContain("M-2");
    expect(screen.getByTestId("label-summary").textContent).toContain(
      "31 labels · 2 Letter sheets",
    );
    expect(screen.getByRole("button", { name: "Print / Save as PDF" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "50 × 25 mm (thermal)" }));
    expect(screen.getAllByTestId("label-sheet")).toHaveLength(31);
  });

  it("imports assets from pasted CSV: preview, problems skipped, locations and parents written", async () => {
    const rig = await createAdminRig(309, { role: "manager", sites: [SITE_1] });
    await seed(rig, "asset", { site_id: SITE_1, name: "Old press", code: "OLD-1" });
    render(<rig.App path="/assets/import" routes={ROUTES} />);
    const csv = [
      "nombre;código;ubicación;padre;estado",
      "Prensa;PR-1;Nave 1 / Línea 2;;operativo",
      "Troquel;PR-1-T;;PR-1;",
      "Bomba;BO-1;Nave 1;;parado",
      "Duplicada;OLD-1;;;",
      "Huérfana;HU-1;;NOPE;",
    ].join("\n");
    fireEvent.change(await screen.findByLabelText("Or paste the rows"), {
      target: { value: csv },
    });
    fireEvent.click(screen.getByRole("button", { name: "Read the pasted rows" }));
    const mapping = await screen.findByTestId("csv-mapping");
    expect((within(mapping).getByLabelText("Field for padre") as HTMLSelectElement).value).toBe(
      "parent",
    );
    expect(screen.getByTestId("import-ready").textContent).toBe("3 ready to import");
    expect(screen.getByTestId("import-problems").textContent).toBe("2 with problems (skipped)");
    const preview = screen.getByTestId("import-preview");
    expect(preview.textContent).toContain(
      "An asset with the code OLD-1 already exists on this site.",
    );
    expect(preview.textContent).toContain("No asset with the code NOPE to be part of.");
    fireEvent.click(screen.getByRole("button", { name: "Import 3 assets" }));
    const summary = await screen.findByTestId("import-summary", {}, SLOW);
    await waitFor(
      () =>
        expect(within(summary).getByTestId("import-server").textContent).toBe(
          "The server has confirmed everything.",
        ),
      SLOW,
    );
    const byCode = (code: string) => assetsOf(rig).find((a) => a.fields.code === code);
    expect(byCode("PR-1")?.fields.status).toBe("operational");
    expect(byCode("BO-1")?.fields.status).toBe("down");
    expect(byCode("PR-1-T")?.fields.parent_id).toBe(byCode("PR-1")?.entity_id);
    const locations = [...rig.authority.store.scan("location")];
    const nave = locations.find((l) => l.fields.name === "Nave 1");
    const linea = locations.find((l) => l.fields.name === "Línea 2");
    expect(linea?.fields.parent_id).toBe(nave?.entity_id);
    expect(byCode("PR-1")?.fields.location_id).toBe(linea?.entity_id);
    expect(byCode("BO-1")?.fields.location_id).toBe(nave?.entity_id);
    expect(locations).toHaveLength(2);
  });

  it("imports people: person + membership per clean row (admin)", async () => {
    const rig = await createAdminRig(310, { role: "admin", sites: [SITE_1, SITE_2] });
    render(<rig.App path="/settings/people/import" routes={ROUTES} />);
    const csv = [
      "name,email,role,site",
      "Luis Pérez,luis@plant.example,técnico,Site 2",
      "Marta Ruiz,,operator,",
      ",nobody@plant.example,admin,",
    ].join("\n");
    fireEvent.change(await screen.findByLabelText("Or paste the rows"), {
      target: { value: csv },
    });
    fireEvent.click(screen.getByRole("button", { name: "Read the pasted rows" }));
    expect((await screen.findByTestId("import-ready")).textContent).toBe("2 ready to import");
    fireEvent.click(screen.getByRole("button", { name: "Import 2 people" }));
    const summary = await screen.findByTestId("import-summary", {}, SLOW);
    await waitFor(
      () =>
        expect(within(summary).getByTestId("import-server").textContent).toBe(
          "The server has confirmed everything.",
        ),
      SLOW,
    );
    const person = (name: string) =>
      [...rig.authority.store.scan("person")].find((p) => p.fields.name === name);
    const membership = (personId: string | undefined) =>
      [...rig.authority.store.scan("membership")].find((m) => m.fields.person_id === personId);
    const luis = person("Luis Pérez");
    expect(luis?.fields.email).toBe("luis@plant.example");
    expect(membership(luis?.entity_id)?.fields).toMatchObject({
      site_id: SITE_2,
      role: "technician",
    });
    expect(membership(person("Marta Ruiz")?.entity_id)?.fields).toMatchObject({
      site_id: SITE_1,
      role: "operator",
    });
  });

  it("a manager is turned away from the people import", async () => {
    const rig = await createAdminRig(311, { role: "manager", sites: [SITE_1] });
    render(<rig.App path="/settings/people/import" routes={ROUTES} />);
    expect(await screen.findByText("Admins only")).toBeTruthy();
  });
});
