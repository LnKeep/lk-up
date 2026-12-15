// Vendors and warranties in the app (contracts §84), against the in-process authority on the real
// matrix: Settings → Vendors (a manager adds one, a taken name is refused before the server, a
// technician reads the list without New), the asset page's warranty badge with the vendor's Call,
// the badge's states (amber in the last 30 days, «ended» for 90 days, nothing after).

import { I18nProvider } from "@lingui/react";
import { testkit } from "@lkup/sync";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { Route, Routes } from "react-router";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { WarrantyBadge } from "../components/WarrantyBlock.tsx";
import { activateLocale, i18n } from "../i18n.ts";
import { clearSessionToken } from "../lib/session.ts";
import { AssetDetailPage } from "../pages/AssetDetailPage.tsx";
import { VendorPage } from "../pages/settings/VendorPage.tsx";
import { VendorsPage } from "../pages/settings/VendorsPage.tsx";
import { createRig, type Rig, SITE_1 } from "./sync-rig.tsx";

const { pushAccepted } = testkit;
const SLOW = { timeout: 10_000 };
const DAY = 86_400_000;

function renderAt(rig: Rig, path: string) {
  return render(
    <rig.App path={path}>
      <Routes>
        <Route path="/settings/vendors" element={<VendorsPage />} />
        <Route path="/settings/vendors/:id" element={<VendorPage />} />
        <Route path="/assets/:id" element={<AssetDetailPage />} />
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

function liveVendors(rig: Rig): Array<Record<string, unknown>> {
  return [...rig.authority.store.scan("vendor")]
    .filter((v) => v.fields.deleted_at == null)
    .map((v) => v.fields);
}

beforeEach(async () => {
  await activateLocale("en");
});
afterEach(() => {
  clearSessionToken();
});

describe("Settings → Vendors (contracts §84.1)", { timeout: 60_000 }, () => {
  it("a manager adds a vendor; the same name in the same scope is refused before the server", async () => {
    const rig = await createRig(8401, "manager");
    renderAt(rig, "/settings/vendors");
    fireEvent.click(await screen.findByTestId("vendor-new", {}, SLOW));
    const form = await screen.findByTestId("vendor-form");
    fireEvent.change(within(form).getByTestId("vendor-name"), { target: { value: "Acme" } });
    fireEvent.change(within(form).getByTestId("vendor-scope"), { target: { value: SITE_1 } });
    fireEvent.change(within(form).getByTestId("vendor-phone"), {
      target: { value: "+1 555 0100" },
    });
    fireEvent.click(within(form).getByTestId("vendor-save"));
    await waitFor(() => expect(liveVendors(rig)).toHaveLength(1), SLOW);
    expect(liveVendors(rig)[0]).toMatchObject({
      name: "Acme",
      site_id: SITE_1,
      phone: "+1 555 0100",
    });
    expect(liveVendors(rig)[0]).not.toHaveProperty("email");

    fireEvent.click(await screen.findByTestId("vendor-new"));
    const again = await screen.findByTestId("vendor-form");
    fireEvent.change(within(again).getByTestId("vendor-name"), { target: { value: " ACME" } });
    fireEvent.change(within(again).getByTestId("vendor-scope"), { target: { value: SITE_1 } });
    fireEvent.click(within(again).getByTestId("vendor-save"));
    expect(
      await within(again).findByText("There is already a vendor with this name here."),
    ).toBeTruthy();
    expect(liveVendors(rig)).toHaveLength(1);
    // the list: one row, linking to the vendor's page
    await waitFor(() => expect(screen.getByTestId("vendor-count").textContent).toBe("1 vendor"));
    expect(screen.getByTestId("vendor-link").getAttribute("href")).toMatch(
      /^\/settings\/vendors\//,
    );
  });

  it("a technician reads the vendors and gets no New; the vendor page lists its assets with their badge", async () => {
    const rig = await createRig(8402, "technician");
    const vendor = await seed(rig, "vendor", {
      site_id: null,
      name: "Global Bearings",
      phone: "+1 555 0177",
      email: "help@global.example",
    });
    await seed(rig, "asset", {
      site_id: SITE_1,
      name: "Press",
      vendor_id: vendor,
      warranty_until: Date.now() + 200 * DAY,
    });
    renderAt(rig, `/settings/vendors/${vendor}`);
    const assets = await screen.findByTestId("vendor-assets", {}, SLOW);
    await waitFor(() => expect(within(assets).getByText(/Press/)).toBeTruthy(), SLOW);
    expect(within(assets).getByTestId("warranty-badge").textContent).toContain(
      "Under warranty until",
    );
    expect(screen.getByTestId("vendor-call").getAttribute("href")).toBe("tel:+15550177");
    expect(screen.queryByTestId("vendor-edit")).toBeNull();
  });
});

describe("the warranty on the asset page (contracts §84.2)", { timeout: 60_000 }, () => {
  it("the badge is amber in the last 30 days and the vendor's phone is one tap away", async () => {
    const rig = await createRig(8403, "technician");
    const vendor = await seed(rig, "vendor", {
      site_id: SITE_1,
      name: "Acme",
      phone: "+1 555 0100",
    });
    const asset = await seed(rig, "asset", {
      site_id: SITE_1,
      name: "Filler",
      vendor_id: vendor,
      warranty_until: Date.now() + 10 * DAY,
      service_contract: "Two visits a year",
    });
    renderAt(rig, `/assets/${asset}`);
    const block = await screen.findByTestId("asset-warranty", {}, SLOW);
    const badge = within(block).getByTestId("warranty-badge");
    expect(badge.getAttribute("data-tone")).toBe("warn");
    expect(within(block).getByTestId("vendor-call").getAttribute("href")).toBe("tel:+15550100");
    expect(within(block).getByTestId("service-contract").textContent).toContain(
      "Two visits a year",
    );
  });

  it("states: under warranty, ended for 90 days, then nothing", () => {
    const now = Date.UTC(2026, 9, 2, 15, 0);
    const badge = (until: number | null) => (
      <I18nProvider i18n={i18n}>
        <WarrantyBadge until={until} zone="UTC" now={now} />
      </I18nProvider>
    );
    const { rerender, container } = render(badge(now + 100 * DAY));
    expect(container.textContent).toBe("Under warranty until Jan 10, 2027");
    expect(container.querySelector("[data-tone]")?.getAttribute("data-tone")).toBe("run");
    rerender(badge(now - 10 * DAY));
    expect(container.textContent).toBe("Warranty ended Sep 22, 2026");
    rerender(badge(now - 91 * DAY));
    expect(container.textContent).toBe("");
    rerender(badge(null));
    expect(container.textContent).toBe("");
  });
});
