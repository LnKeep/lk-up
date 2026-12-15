// The hand-made «← Parent» links are gone (contracts §182.8); a page whose parent the static map of
// `shell/parents.ts` cannot know says it with `useCrumbs` (§182.2) so the phone's «‹ Parent» and the
// desktop's crumbs lead where the link led. Here each of those pages is rendered under a
// `CrumbsProvider` and the chain it hands the shell is read back, root first.

import { testkit } from "@lkup/sync";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { Route, Routes } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BulkPmCreate } from "../components/BulkPmCreate.tsx";
import { activateLocale } from "../i18n.ts";
import { clearSessionToken } from "../lib/session.ts";
import { AssetFormPage } from "../pages/AssetFormPage.tsx";
import { CertificatesPage } from "../pages/CertificatesPage.tsx";
import { ComponentFormPage } from "../pages/ComponentFormPage.tsx";
import { InspectionNewPage } from "../pages/InspectionNewPage.tsx";
import { LocationFormPage } from "../pages/LocationFormPage.tsx";
import { PartFormPage } from "../pages/PartFormPage.tsx";
import { RemarkNewPage } from "../pages/RemarkNewPage.tsx";
import { RequestNewPage } from "../pages/RequestNewPage.tsx";
import { WorkOrderEditPage, WorkOrderNewPage } from "../pages/WorkOrderFormPage.tsx";
import { CrumbsProvider, useCrumbChain } from "../shell/crumbs.tsx";
import { createRig, type Rig, SITE_1, seedWorkOrder } from "./sync-rig.tsx";

const { pushAccepted } = testkit;
const SLOW = { timeout: 10_000 };
const SLOW_MS = 40_000;

/** What the shell reads from the open page, as text. */
function Chain() {
  const chain = useCrumbChain();
  return <output data-testid="chain">{chain?.map((c) => `${c.label} ${c.to}`).join(" | ")}</output>;
}

function renderAt(rig: Rig, path: string) {
  return render(
    <rig.App path={path}>
      <CrumbsProvider>
        <Chain />
        <Routes>
          <Route path="/assets/new" element={<AssetFormPage />} />
          <Route path="/assets/:id/edit" element={<AssetFormPage />} />
          <Route path="/locations/new" element={<LocationFormPage />} />
          <Route path="/locations/:id/edit" element={<LocationFormPage />} />
          <Route path="/components/:id/edit" element={<ComponentFormPage />} />
          <Route path="/parts/new" element={<PartFormPage />} />
          <Route path="/parts/:id/edit" element={<PartFormPage />} />
          <Route path="/inspections/new" element={<InspectionNewPage />} />
          <Route path="/remarks/new" element={<RemarkNewPage />} />
          <Route path="/requests/new" element={<RequestNewPage />} />
          <Route path="/work-orders/new" element={<WorkOrderNewPage />} />
          <Route path="/work-orders/:id/edit" element={<WorkOrderEditPage />} />
          <Route path="/certificates/:personId" element={<CertificatesPage />} />
        </Routes>
      </CrumbsProvider>
    </rig.App>,
  );
}

/** A record created by the stand's system admin (someone else), pulled into the rig. */
async function seed(rig: Rig, entity: string, payload: Record<string, unknown>): Promise<string> {
  const { system } = rig.stand;
  const id = system.newId();
  await pushAccepted(rig.authority, system, [await system.op(entity, id, "create", payload)]);
  rig.clock.advance(1000);
  await rig.loop.syncNow();
  return id;
}

/** Hall 1 › Line 2 › the Press on that line. */
async function plant(rig: Rig) {
  const hall = await seed(rig, "location", { site_id: SITE_1, name: "Hall 1" });
  const line = await seed(rig, "location", { site_id: SITE_1, name: "Line 2", parent_id: hall });
  const press = await seed(rig, "asset", {
    site_id: SITE_1,
    name: "Press",
    code: "PR-1",
    location_id: line,
  });
  return { hall, line, press };
}

/** The chain, once the page has handed it over (it does so in an effect). */
async function expectChain(expected: string): Promise<void> {
  await waitFor(() => expect(screen.getByTestId("chain").textContent).toBe(expected), SLOW);
}

beforeEach(async () => {
  await activateLocale("en");
  vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(null, { status: 404 }));
});

afterEach(() => {
  vi.restoreAllMocks();
  clearSessionToken();
});

describe("the forms lead up to their record (contracts §182.2, §182.8)", {
  timeout: SLOW_MS,
}, () => {
  it("the asset's edit form: Assets › the places › the machine; a new asset gives none", async () => {
    const rig = await createRig(18301, "manager");
    const { hall, line, press } = await plant(rig);
    const edit = renderAt(rig, `/assets/${press}/edit`);
    await screen.findByRole("heading", { level: 1, name: "Edit asset" }, SLOW);
    await expectChain(
      `Assets /assets | Hall 1 /locations/${hall} | Line 2 /locations/${line} | Press /assets/${press}`,
    );
    edit.unmount();

    renderAt(rig, "/assets/new");
    await screen.findByRole("heading", { level: 1, name: "New asset" }, SLOW);
    expect(screen.getByTestId("chain").textContent).toBe("");
  });

  it("the location's edit form: Assets › the places above › the location itself", async () => {
    const rig = await createRig(18302, "manager");
    const { hall, line } = await plant(rig);
    renderAt(rig, `/locations/${line}/edit`);
    await screen.findByRole("heading", { level: 1, name: "Edit location" }, SLOW);
    await expectChain(`Assets /assets | Hall 1 /locations/${hall} | Line 2 /locations/${line}`);
  });

  it("the component's edit form: where it stands, then the component", async () => {
    const rig = await createRig(18303, "manager");
    const { hall, line, press } = await plant(rig);
    const drive = await seed(rig, "asset", {
      site_id: SITE_1,
      name: "Drive",
      kind: "position",
      parent_id: press,
    });
    const motor = await seed(rig, "component_instance", {
      site_id: SITE_1,
      serial: "M-100",
      name: "Motor 2.2 kW",
      status: "installed",
      position_id: drive,
      installed_at: Date.now(),
    });
    renderAt(rig, `/components/${motor}/edit`);
    await screen.findByRole("heading", { level: 1, name: "Edit component" }, SLOW);
    await expectChain(
      `Assets /assets | Hall 1 /locations/${hall} | Line 2 /locations/${line} | Press /assets/${press} | Drive /assets/${drive} | Motor 2.2 kW /components/${motor}`,
    );
  });

  it("the part's edit form: Parts › the part; a new part gives none", async () => {
    const rig = await createRig(18304, "manager");
    const bearing = await seed(rig, "part", {
      site_id: SITE_1,
      name: "Bearing 6205",
      code: "P-0007",
      unit: "pc",
    });
    const edit = renderAt(rig, `/parts/${bearing}/edit`);
    await screen.findByRole("heading", { level: 1, name: "Edit part" }, SLOW);
    await expectChain(`Parts /parts | Bearing 6205 /parts/${bearing}`);
    edit.unmount();

    renderAt(rig, "/parts/new");
    await screen.findByRole("heading", { level: 1, name: "New part" }, SLOW);
    expect(screen.getByTestId("chain").textContent).toBe("");
  });

  it("the work order's edit form: Work orders › the work order", async () => {
    const rig = await createRig(18305, "manager");
    const id = await seedWorkOrder(rig, { title: "Replace the seal" });
    renderAt(rig, `/work-orders/${id}/edit`);
    await screen.findByRole("heading", { level: 1, name: "Edit work order" }, SLOW);
    await expectChain(`Work orders /work-orders | WO-1 /work-orders/${id}`);
  });

  it("a follow-up and a child lead up to their source; a plain new work order gives none", async () => {
    const rig = await createRig(18306, "manager");
    const id = await seedWorkOrder(rig, { title: "Replace the seal" });
    const followUp = renderAt(rig, `/work-orders/new?from=${id}`);
    await screen.findByRole("heading", { level: 1, name: "New follow-up work order" }, SLOW);
    await expectChain(`Work orders /work-orders | WO-1 /work-orders/${id}`);
    // what it follows is a fact on the page, not a way back
    expect(
      (
        await screen.findByRole("link", { name: /^Follow-up of WO-1 · Replace the seal$/ })
      ).getAttribute("href"),
    ).toBe(`/work-orders/${id}`);
    followUp.unmount();

    const child = renderAt(rig, `/work-orders/new?parent=${id}`);
    await screen.findByRole("heading", { level: 1, name: "New child work order" }, SLOW);
    await expectChain(`Work orders /work-orders | WO-1 /work-orders/${id}`);
    expect(
      await screen.findByRole("link", { name: /^Child of WO-1 · Replace the seal$/ }),
    ).toBeTruthy();
    child.unmount();

    renderAt(rig, "/work-orders/new");
    await screen.findByRole("heading", { level: 1, name: "New work order" }, SLOW);
    expect(screen.getByTestId("chain").textContent).toBe("");
  });
});

describe("the forms opened from a machine lead back to it (contracts §182.2, §182.8)", {
  timeout: SLOW_MS,
}, () => {
  it("the check, the remark and the report with ?asset= : Assets › the places › the machine", async () => {
    const rig = await createRig(18311, "manager");
    const { hall, line, press } = await plant(rig);
    const expected = `Assets /assets | Hall 1 /locations/${hall} | Line 2 /locations/${line} | Press /assets/${press}`;
    for (const [path, heading] of [
      [`/inspections/new?asset=${press}`, "Check the machine"],
      [`/remarks/new?asset=${press}`, "Tell the mechanic"],
      [`/requests/new?asset=${press}`, "Report a problem"],
    ] as const) {
      const view = renderAt(rig, path);
      await screen.findByRole("heading", { level: 1, name: heading }, SLOW);
      await expectChain(expected);
      view.unmount();
    }
  });

  it("a report without a machine gives none: the shell leads up to Requests", async () => {
    const rig = await createRig(18312, "manager");
    renderAt(rig, "/requests/new");
    await screen.findByRole("heading", { level: 1, name: "Report a problem" }, SLOW);
    expect(screen.getByTestId("chain").textContent).toBe("");
  });
});

describe("certificates (contracts §182.2, §182.8)", { timeout: SLOW_MS }, () => {
  it("someone else's lead up to their page: Settings › People › the person; one's own give none", async () => {
    const rig = await createRig(18321, "manager");
    const other = "01J9Z3M4Q8R2T6V0W5X7Y9ZPRS";
    const theirs = renderAt(rig, `/certificates/${other}`);
    await screen.findByRole("heading", { level: 1, name: "Certificates" }, SLOW);
    await expectChain(
      `Settings /settings | People /settings/people | Person /settings/people/${other}`,
    );
    theirs.unmount();

    renderAt(rig, `/certificates/${rig.person.actor_id}`);
    await screen.findByRole("heading", { level: 1, name: "My certificates" }, SLOW);
    await expectChain("");
  });
});

describe("the bulk PM view (contracts §182.8)", { timeout: SLOW_MS }, () => {
  it("is a mode of the Assets list, not a route: it has no back link, Cancel closes it", async () => {
    const rig = await createRig(18331, "manager");
    const { press } = await plant(rig);
    const onClose = vi.fn();
    render(
      <rig.App path="/assets">
        <BulkPmCreate
          assets={[{ id: press, siteId: SITE_1, label: "PR-1 · Press" }]}
          onClose={onClose}
        />
      </rig.App>,
    );
    const panel = await screen.findByTestId("bulk-pm", {}, SLOW);
    expect(within(panel).queryByText(/Back to the assets/)).toBeNull();
    fireEvent.click(within(panel).getByTestId("bulk-pm-back"));
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
