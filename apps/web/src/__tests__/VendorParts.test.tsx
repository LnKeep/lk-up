// Vendor prices and documents in the app (contracts §101), against the in-process authority on the
// real matrix: a manager adds two offers on a part below its minimum and makes the second one
// preferred (one writeMany: the first unmarked first) — the Reorder line names its vendor, price
// and lead time; on the vendor page a certificate of insurance ending in 10 days says «Expires in
// 10 days» and the Price list lists the part; a technician reads both and writes nothing.

import { testkit } from "@lkup/sync";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { Route, Routes } from "react-router";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { activateLocale } from "../i18n.ts";
import { clearSessionToken } from "../lib/session.ts";
import { todayIn } from "../lib/skills.ts";
import { PartDetailPage } from "../pages/PartDetailPage.tsx";
import { VendorPage } from "../pages/settings/VendorPage.tsx";
import { createRig, type Rig, SITE_1 } from "./sync-rig.tsx";

const { pushAccepted } = testkit;
const SLOW = { timeout: 10_000 };

const ROUTES = (
  <Routes>
    <Route path="/parts/:id" element={<PartDetailPage />} />
    <Route path="/settings/vendors/:id" element={<VendorPage />} />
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

function offers(rig: Rig): Array<Record<string, unknown>> {
  return [...rig.authority.store.scan("vendor_part")]
    .filter((o) => o.fields.deleted_at == null)
    .map((o) => o.fields);
}

function addDays(date: string, n: number): string {
  const [y, m, d] = date.split("-").map(Number);
  return new Date(Date.UTC(y ?? 1970, (m ?? 1) - 1, (d ?? 1) + n)).toISOString().slice(0, 10);
}

beforeEach(async () => {
  await activateLocale("en");
});
afterEach(() => {
  clearSessionToken();
});

describe("vendor prices and documents (contracts §101)", { timeout: 60_000 }, () => {
  it("a manager adds two offers, makes the second preferred; the Reorder line orders from it", async () => {
    const rig = await createRig(10141, { role: "manager", systemWrites: true });
    const acme = await seed(rig, "vendor", { site_id: SITE_1, name: "Acme Electric" });
    await seed(rig, "vendor", { site_id: null, name: "Global Bearings" });
    const part = await seed(rig, "part", {
      site_id: SITE_1,
      code: "P-0101",
      name: "V-belt A42",
      min_qty: 5,
      vendor_id: acme,
    });
    render(<rig.App path={`/parts/${part}`}>{ROUTES}</rig.App>);
    // without an offer the Reorder line names the part's vendor (§84.3)
    const line = await screen.findByTestId("part-reorder-vendor", {}, SLOW);
    expect(line.textContent).toBe(" · from Acme Electric");

    const add = async (vendor: string, price: string, lead: string, preferred: boolean) => {
      fireEvent.click(await screen.findByTestId("offer-new", {}, SLOW));
      const form = await screen.findByTestId("offer-form");
      fireEvent.change(within(form).getByTestId("offer-vendor-select"), {
        target: { value: vendor },
      });
      fireEvent.change(within(form).getByTestId("offer-price-input"), { target: { value: price } });
      fireEvent.change(within(form).getByTestId("offer-lead-input"), { target: { value: lead } });
      if (preferred) fireEvent.click(within(form).getByTestId("offer-preferred-input"));
      fireEvent.click(within(form).getByTestId("offer-save"));
      await waitFor(() => expect(screen.queryByTestId("offer-form")).toBeNull(), SLOW);
      await rig.loop.syncNow();
    };
    // five decimals are refused before the server
    fireEvent.click(await screen.findByTestId("offer-new", {}, SLOW));
    const bad = await screen.findByTestId("offer-form");
    fireEvent.change(within(bad).getByTestId("offer-vendor-select"), { target: { value: acme } });
    fireEvent.change(within(bad).getByTestId("offer-price-input"), {
      target: { value: "1.23456" },
    });
    fireEvent.click(within(bad).getByTestId("offer-save"));
    expect(await within(bad).findByText("Up to 4 decimal places.")).toBeTruthy();
    fireEvent.click(within(bad).getByRole("button", { name: "Cancel" }));

    await add(acme, "12.5", "5", true);
    await waitFor(() => expect(offers(rig)).toHaveLength(1), SLOW);
    expect(offers(rig)[0]).toMatchObject({
      part_id: part,
      vendor_id: acme,
      site_id: SITE_1,
      unit_price: 12.5,
      lead_time_days: 5,
      preferred: true,
    });
    await waitFor(
      () =>
        expect(screen.getByTestId("part-reorder-vendor").textContent).toBe(
          " · from Acme Electric · $12.50 · 5 days",
        ),
      SLOW,
    );

    const globalId = String(
      [...rig.authority.store.scan("vendor")].find((v) => v.fields.name === "Global Bearings")
        ?.entity_id,
    );
    await add(globalId, "11.0351", "14", false);
    await waitFor(() => expect(offers(rig)).toHaveLength(2), SLOW);
    const items = await screen.findAllByTestId("part-offer");
    const global = items.find((i) => i.textContent?.includes("Global Bearings"));
    expect(global).toBeTruthy();
    fireEvent.click(within(global as HTMLElement).getByTestId("offer-make-preferred"));
    await waitFor(
      () => expect(offers(rig).find((o) => o.vendor_id === globalId)?.preferred).toBe(true),
      SLOW,
    );
    expect(offers(rig).find((o) => o.vendor_id === acme)?.preferred).toBe(false);
    await waitFor(
      () =>
        expect(screen.getByTestId("part-reorder-vendor").textContent).toBe(
          " · from Global Bearings · $11.0351 · 14 days",
        ),
      SLOW,
    );
  });

  it("the vendor page: a certificate of insurance ending in 10 days, the Price list; a technician only reads", async () => {
    const rig = await createRig(10142, { role: "manager", systemWrites: true });
    const acme = await seed(rig, "vendor", { site_id: SITE_1, name: "Acme Electric" });
    const part = await seed(rig, "part", { site_id: SITE_1, code: "P-0102", name: "Fuse 10 A" });
    await seed(rig, "vendor_part", {
      site_id: SITE_1,
      part_id: part,
      vendor_id: acme,
      vendor_part_no: "AC-10",
      unit_price: 0.35,
      preferred: true,
    });
    render(<rig.App path={`/settings/vendors/${acme}`}>{ROUTES}</rig.App>);
    const prices = await screen.findByTestId("vendor-prices", {}, SLOW);
    await waitFor(() => expect(within(prices).getAllByTestId("vendor-price")).toHaveLength(1));
    expect(within(prices).getByTestId("vendor-price").textContent).toContain("P-0102 · Fuse 10 A");
    expect(within(prices).getByTestId("vendor-price").textContent).toContain("AC-10 · $0.35");

    fireEvent.click(await screen.findByTestId("vendor-doc-new"));
    const form = await screen.findByTestId("vendor-doc-form");
    expect((within(form).getByTestId("vendor-doc-title-input") as HTMLInputElement).value).toBe(
      "Certificate of insurance",
    );
    const until = addDays(todayIn(null), 10);
    fireEvent.change(within(form).getByTestId("vendor-doc-until"), { target: { value: until } });
    fireEvent.click(within(form).getByTestId("vendor-doc-save"));
    const state = await screen.findByTestId("vendor-doc-state", {}, SLOW);
    expect(state.textContent).toBe("Expires in 10 days");
    expect(state.getAttribute("data-state")).toBe("expiring");
    await rig.loop.syncNow();
    await waitFor(() => {
      const docs = [...rig.authority.store.scan("vendor_document")];
      expect(docs.map((d) => d.fields)).toEqual([
        expect.objectContaining({
          vendor_id: acme,
          site_id: SITE_1,
          kind: "insurance",
          title: "Certificate of insurance",
          valid_until: until,
        }),
      ]);
    }, SLOW);
  });

  it("a technician reads the offers and documents and writes none", async () => {
    const rig = await createRig(10143, { role: "technician", systemWrites: true });
    const acme = await seed(rig, "vendor", { site_id: SITE_1, name: "Acme Electric" });
    const part = await seed(rig, "part", { site_id: SITE_1, code: "P-0103", name: "Relay" });
    await seed(rig, "vendor_part", {
      site_id: SITE_1,
      part_id: part,
      vendor_id: acme,
      unit_price: 4,
    });
    await seed(rig, "vendor_document", {
      site_id: SITE_1,
      vendor_id: acme,
      kind: "license",
      title: "Electrical licence",
      valid_until: addDays(todayIn(null), -1),
    });
    render(<rig.App path={`/settings/vendors/${acme}`}>{ROUTES}</rig.App>);
    const state = await screen.findByTestId("vendor-doc-state", {}, SLOW);
    expect(state.getAttribute("data-state")).toBe("expired");
    expect(screen.queryByTestId("vendor-doc-new")).toBeNull();
    expect(screen.queryByTestId("vendor-doc-edit")).toBeNull();
    expect(await screen.findByTestId("vendor-price")).toBeTruthy();
  });
});
