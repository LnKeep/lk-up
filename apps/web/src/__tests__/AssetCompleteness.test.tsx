// The completeness meter on the asset page (contracts §45 item 7): the percent over the ten
// checks and, for a manager, what to add; a technician sees the percent only; a document link
// and a PM schedule count.

import { testkit } from "@lkup/sync";
import { render, screen, waitFor } from "@testing-library/react";
import { Route, Routes } from "react-router";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { activateLocale } from "../i18n.ts";
import { clearSessionToken } from "../lib/session.ts";
import { AssetDetailPage } from "../pages/AssetDetailPage.tsx";
import { createRig, type Rig, SITE_1 } from "./sync-rig.tsx";

const { pushAccepted } = testkit;

/** A record created by the stand's system admin, pulled into the rig. */
async function seedBySystem(
  rig: Rig,
  entity: string,
  payload: Record<string, unknown>,
): Promise<string> {
  const { system } = rig.stand;
  const id = system.newId();
  await pushAccepted(rig.authority, system, [await system.op(entity, id, "create", payload)]);
  rig.clock.advance(1000);
  await rig.loop.syncNow();
  return id;
}

function renderAsset(rig: Rig, id: string) {
  return render(
    <rig.App path={`/assets/${id}`}>
      <Routes>
        <Route path="/assets/:id" element={<AssetDetailPage />} />
      </Routes>
    </rig.App>,
  );
}

describe("AssetCompleteness (contracts §45)", () => {
  beforeEach(async () => {
    await activateLocale("en");
  });
  afterEach(() => {
    clearSessionToken();
  });

  it("shows the percent and, to a manager, what to add", async () => {
    const rig = await createRig(470, "manager");
    const id = await seedBySystem(rig, "asset", {
      site_id: SITE_1,
      name: "Press 1",
      code: "A-0001",
      kind: "machine",
      status: "operational",
      manufacturer: "Bosch",
    });
    renderAsset(rig, id);
    const meter = await screen.findByTestId("asset-completeness");
    expect(meter.getAttribute("data-percent")).toBe("20");
    expect(meter.textContent).toContain("20 %");
    expect(screen.getByTestId("asset-missing").textContent).toContain(
      "Add: location, category, model, serial number, criticality, photo, a document, a PM schedule",
    );
  });

  it("counts a document link and a PM schedule; a technician sees the percent only", async () => {
    const rig = await createRig(471, "technician");
    const id = await seedBySystem(rig, "asset", {
      site_id: SITE_1,
      name: "Press 2",
      code: "A-0002",
      kind: "machine",
      status: "operational",
    });
    renderAsset(rig, id);
    const meter = await screen.findByTestId("asset-completeness");
    expect(meter.getAttribute("data-percent")).toBe("10");
    expect(screen.queryByTestId("asset-missing")).toBeNull();

    const doc = await seedBySystem(rig, "document", {
      site_id: SITE_1,
      title: "Manual",
      kind: "manual",
      access_class: "general",
    });
    await seedBySystem(rig, "document_link", {
      site_id: SITE_1,
      document_id: doc,
      entity: "asset",
      entity_id: id,
    });
    await seedBySystem(rig, "pm_schedule", {
      site_id: SITE_1,
      asset_id: id,
      title: "Monthly check",
      interval_count: 1,
      interval_unit: "month",
      start_at: Date.UTC(2026, 9, 1),
    });
    // the page runs its own node over the rig's database: wake its loop to pull the new rows
    window.dispatchEvent(new Event("online"));
    await waitFor(
      () =>
        expect(screen.getByTestId("asset-completeness").getAttribute("data-percent")).toBe("30"),
      { timeout: 10_000 },
    );
  });
});
