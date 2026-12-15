// What an import's closing message counts (contracts §124.1, track BF): the two settings panels
// that read their preview live — Settings → Vendors → Import prices and Settings → Storerooms →
// Import limits — said «0 changes written.» after a write that went through, because the count
// came from the plan, which is planned again from the rows that were just written (they are
// «Unchanged» by then). The message now counts what the runner wrote.

import { testkit } from "@lkup/sync";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { Route, Routes } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { activateLocale } from "../i18n.ts";
import { clearSessionToken } from "../lib/session.ts";
import { AssetImportPage } from "../pages/AssetImportPage.tsx";
import { PartImportPage } from "../pages/PartImportPage.tsx";
import { PeopleImportPage } from "../pages/settings/PeopleImportPage.tsx";
import { StoreroomsPage } from "../pages/settings/StoreroomsPage.tsx";
import { VendorsPage } from "../pages/settings/VendorsPage.tsx";
import { WorkOrderImportPage } from "../pages/WorkOrderImportPage.tsx";
import { createAdminRig, SITE_2 } from "./admin-rig.tsx";
import { createRig, type Rig, SITE_1, seedWorkOrder } from "./sync-rig.tsx";

const { pushAccepted } = testkit;
const SLOW = { timeout: 10_000 };

const ROUTES = (
  <Routes>
    <Route path="/settings/vendors" element={<VendorsPage />} />
    <Route path="/settings/storerooms" element={<StoreroomsPage />} />
    <Route path="/assets/import" element={<AssetImportPage />} />
    <Route path="/parts/import" element={<PartImportPage />} />
    <Route path="/work-orders/import" element={<WorkOrderImportPage />} />
  </Routes>
);

/** A record written by the stand's system (as another device or the server) and pulled. */
async function seed(rig: Rig, entity: string, payload: Record<string, unknown>): Promise<string> {
  const { system } = rig.stand;
  const id = system.newId();
  await pushAccepted(rig.authority, system, [await system.op(entity, id, "create", payload)]);
  rig.clock.advance(1000);
  await rig.loop.syncNow();
  return id;
}

beforeEach(async () => {
  await activateLocale("en");
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url.endsWith("/api/health")) {
      return new Response(
        JSON.stringify({
          version: "0.17.0",
          schema_v: 1,
          instance_id: "01J9Z3M4Q8R2T6V0W5X7Y9ZHNT",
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
  cleanup();
  vi.restoreAllMocks();
  clearSessionToken();
});

describe("an import's closing message counts what it wrote (contracts §124.1)", {
  timeout: 60_000,
}, () => {
  it("Import prices: one price changed → «1 change written.», not «0 changes written.»", async () => {
    const rig = await createRig(12401, { role: "manager", systemWrites: true });
    const acme = await seed(rig, "vendor", { site_id: SITE_1, name: "Acme Electric" });
    const part = await seed(rig, "part", { site_id: SITE_1, code: "P-0101", name: "V-belt A42" });
    await seed(rig, "vendor_part", {
      site_id: SITE_1,
      part_id: part,
      vendor_id: acme,
      unit_price: 12.5,
      lead_time_days: 5,
      preferred: true,
    });
    render(<rig.App path="/settings/vendors">{ROUTES}</rig.App>);
    fireEvent.click(await screen.findByTestId("vendor-part-import", {}, SLOW));
    fireEvent.change(await screen.findByLabelText("Or paste the rows"), {
      target: { value: "part_code,vendor,unit_price\nP-0101,Acme Electric,12.75" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Read the pasted rows" }));
    expect((await screen.findByTestId("import-actions", {}, SLOW)).textContent).toBe(
      "0 new, 1 updated, 0 unchanged, 0 problems",
    );
    fireEvent.click(screen.getByRole("button", { name: "Import 1 row" }));
    const done = await screen.findByTestId("vendor-part-import-done", {}, SLOW);
    // the write went through ...
    await waitFor(
      () =>
        expect(
          [...rig.authority.store.scan("vendor_part")].some((o) => o.fields.unit_price === 12.75),
        ).toBe(true),
      SLOW,
    );
    // ... and the message says so, also after the preview was planned again from the new price
    await waitFor(() =>
      expect(screen.getByTestId("import-actions").textContent).toBe(
        "0 new, 0 updated, 1 unchanged, 0 problems",
      ),
    );
    expect(done.textContent).toBe("1 change written.");
  });

  it("Import limits: one limit changed → «1 change written.», not «0 changes written.»", async () => {
    const rig = await createRig(12402, { role: "manager", systemWrites: true });
    const room = await seed(rig, "storeroom", { site_id: SITE_1, name: "Storeroom", code: "MAIN" });
    const part = await seed(rig, "part", {
      site_id: SITE_1,
      code: "P-0042",
      name: "Bearing 6204",
      unit: "pc",
    });
    await seed(rig, "part_storeroom_limits", {
      site_id: SITE_1,
      part_id: part,
      storeroom_id: room,
      min_qty: 2,
      max_qty: 6,
    });
    render(<rig.App path="/settings/storerooms">{ROUTES}</rig.App>);
    fireEvent.click(await screen.findByTestId("storerooms-import-limits", {}, SLOW));
    fireEvent.change(await screen.findByLabelText("Or paste the rows"), {
      target: { value: "part_code,storeroom,min_qty,max_qty\nP-0042,MAIN,2,9" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Read the pasted rows" }));
    expect((await screen.findByTestId("import-actions", {}, SLOW)).textContent).toBe(
      "0 new, 1 updated, 0 unchanged, 0 problems",
    );
    fireEvent.click(screen.getByRole("button", { name: "Import 1 row" }));
    const done = await screen.findByTestId("room-limits-import-done", {}, SLOW);
    await waitFor(
      () =>
        expect(
          [...rig.authority.store.scan("part_storeroom_limits")].some(
            (r) => r.fields.max_qty === 9,
          ),
        ).toBe(true),
      SLOW,
    );
    await waitFor(() =>
      expect(screen.getByTestId("import-actions").textContent).toBe(
        "0 new, 0 updated, 1 unchanged, 0 problems",
      ),
    );
    expect(done.textContent).toBe("1 change written.");
  });
});

/** Pastes the rows, reads them and switches the import to «Update it from the file». */
async function readInUpdateMode(csv: string, actions: string): Promise<void> {
  fireEvent.change(await screen.findByLabelText("Or paste the rows", {}, SLOW), {
    target: { value: csv },
  });
  fireEvent.click(screen.getByRole("button", { name: "Read the pasted rows" }));
  fireEvent.click(await screen.findByLabelText("Update it from the file"));
  await waitFor(() => expect(screen.getByTestId("import-actions").textContent).toBe(actions), SLOW);
}

async function confirmed(): Promise<HTMLElement> {
  const summary = await screen.findByTestId("import-summary", {}, SLOW);
  await waitFor(
    () =>
      expect(within(summary).getByTestId("import-server").textContent).toBe(
        "The server has confirmed everything.",
      ),
    SLOW,
  );
  return summary;
}

describe("an import with Update says what it updated (contracts §124.1)", {
  timeout: 60_000,
}, () => {
  const ONE_UPDATE = "0 new, 1 updated, 0 unchanged, 0 problems";

  it("assets: one asset updated → «1 asset updated», next to the counts of what was created", async () => {
    const rig = await createRig(12403, { role: "manager", systemWrites: true });
    await seed(rig, "asset", { site_id: SITE_1, name: "Old press", code: "OLD-1" });
    render(<rig.App path="/assets/import">{ROUTES}</rig.App>);
    await readInUpdateMode("name,code\nNew press,OLD-1", ONE_UPDATE);
    fireEvent.click(screen.getByRole("button", { name: "Import 1 asset" }));
    const summary = await confirmed();
    expect(within(summary).getByTestId("import-updated").textContent).toBe("1 asset updated");
    expect([...rig.authority.store.scan("asset")].some((a) => a.fields.name === "New press")).toBe(
      true,
    );
  });

  it("parts: one part updated → «1 part updated»", async () => {
    const rig = await createRig(12404, { role: "manager", systemWrites: true });
    await seed(rig, "storeroom", { site_id: SITE_1, name: "Storeroom", code: "MAIN" });
    await seed(rig, "part", { site_id: SITE_1, code: "P-0001", name: "Old bearing", unit: "pc" });
    render(<rig.App path="/parts/import">{ROUTES}</rig.App>);
    await readInUpdateMode("code,name\nP-0001,New bearing", ONE_UPDATE);
    fireEvent.click(screen.getByRole("button", { name: "Import 1 part" }));
    const summary = await confirmed();
    expect(within(summary).getByTestId("import-updated").textContent).toBe("1 part updated");
    expect([...rig.authority.store.scan("part")].some((p) => p.fields.name === "New bearing")).toBe(
      true,
    );
  });

  it("work orders: one work order updated → «1 work order updated»", async () => {
    const rig = await createRig(12405, { role: "manager", systemWrites: true });
    await seedWorkOrder(rig, { title: "Old title", external_ref: "LEG-1" });
    render(<rig.App path="/work-orders/import">{ROUTES}</rig.App>);
    await readInUpdateMode("title,external_ref\nNew title,LEG-1", ONE_UPDATE);
    fireEvent.click(screen.getByRole("button", { name: "Import 1 work order" }));
    const summary = await confirmed();
    expect(within(summary).getByTestId("import-updated").textContent).toBe("1 work order updated");
    expect(
      [...rig.authority.store.scan("work_order")].some((w) => w.fields.title === "New title"),
    ).toBe(true);
  });

  it("people: one person updated → «1 person updated.», not «0 people added.» alone", async () => {
    const rig = await createAdminRig(12406, { role: "admin", sites: [SITE_1, SITE_2] });
    const person = await rig.node.localWrite({
      entity: "person",
      kind: "create",
      payload: { name: "Luis Perez", email: "luis@plant.example" },
    });
    await rig.node.localWrite({
      entity: "membership",
      kind: "create",
      payload: { person_id: person.entity_id, site_id: SITE_1, role: "technician" },
    });
    await rig.loop.syncNow();
    await rig.loop.syncNow();
    rig.clock.advance(1000);
    render(
      <rig.App
        path="/settings/people/import"
        routes={<Route path="/settings/people/import" element={<PeopleImportPage />} />}
      />,
    );
    await readInUpdateMode("name,email\nLuis Pérez,luis@plant.example", ONE_UPDATE);
    fireEvent.click(screen.getByRole("button", { name: "Import 1 person" }));
    const summary = await confirmed();
    expect(within(summary).getByTestId("import-updated").textContent).toBe("1 person updated.");
    expect(
      [...rig.authority.store.scan("person")].some((p) => p.fields.name === "Luis Pérez"),
    ).toBe(true);
  });
});
