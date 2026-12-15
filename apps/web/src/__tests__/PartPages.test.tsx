// Parts, the storeroom and the labels (contracts §35): the list with stock lamps, search and the
// Below-minimum filter; the long part page with Receive…, Adjust…, the movements with their running
// stock, the compatible machines and the label; the label sheets with the bin; the form (create
// without a code — the server numbers it; patch-only edit); the CSV import with an opening stock;
// the Spare parts section of the asset page; the gate per role — all against the in-process
// authority on the real matrix, with the storeroom written by the stand's system like the server.

import { testkit } from "@lkup/sync";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { Route, Routes } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { activateLocale } from "../i18n.ts";
import { formatPartQr } from "../lib/part-qr.ts";
import { clearSessionToken } from "../lib/session.ts";
import { AssetDetailPage } from "../pages/AssetDetailPage.tsx";
import { PartDetailPage } from "../pages/PartDetailPage.tsx";
import { PartFormPage } from "../pages/PartFormPage.tsx";
import { PartImportPage } from "../pages/PartImportPage.tsx";
import { PartLabelsPage } from "../pages/PartLabelsPage.tsx";
import { PartsPage } from "../pages/PartsPage.tsx";
import { createRig, type Rig, SITE_1 } from "./sync-rig.tsx";

const INSTANCE = "01J9Z3M4Q8R2T6V0W5X7Y9ZHNT";
/** Writes sign ops and touch the database: give navigations after a write more than a second. */
const SLOW = { timeout: 10_000 };

const ROUTES = (
  <Routes>
    <Route path="/parts" element={<PartsPage />} />
    <Route path="/parts/new" element={<PartFormPage />} />
    <Route path="/parts/import" element={<PartImportPage />} />
    <Route path="/parts/labels" element={<PartLabelsPage />} />
    <Route path="/parts/:id" element={<PartDetailPage />} />
    <Route path="/parts/:id/edit" element={<PartFormPage />} />
    <Route path="/assets/:id" element={<AssetDetailPage />} />
    <Route path="/work-orders/:id" element={<h1>Work order page</h1>} />
  </Routes>
);

/** A record written by the rig's own node and confirmed by the authority. */
async function write(
  rig: Rig,
  entity: string,
  kind: "create" | "append",
  payload: Record<string, unknown>,
): Promise<string> {
  const op = await rig.node.localWrite({ entity, kind, payload });
  await rig.loop.syncNow();
  await rig.loop.syncNow();
  rig.clock.advance(1000);
  return op.entity_id;
}

/** The site's storeroom, written by the stand's system like the server's instance-signed op. */
async function storeroom(rig: Rig): Promise<string> {
  const { system } = rig.stand;
  const id = system.newId();
  await testkit.pushAccepted(rig.authority, system, [
    await system.op("storeroom", id, "create", {
      site_id: SITE_1,
      name: "Storeroom",
      code: "MAIN",
    }),
  ]);
  rig.clock.advance(1000);
  await rig.loop.syncNow();
  return id;
}

function part(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    site_id: SITE_1,
    name: "Bearing 6205-2RS",
    code: "P-0007",
    manufacturer: "SKF",
    manufacturer_part_no: "6205-2RS1",
    unit: "pc",
    unit_cost: 12.5,
    min_qty: 4,
    bin: "A-01",
    ...extra,
  };
}

function movement(
  partId: string,
  roomId: string,
  delta: number,
  reason: string,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return { site_id: SITE_1, part_id: partId, storeroom_id: roomId, delta, reason, ...extra };
}

function partsOf(rig: Rig) {
  return [...rig.authority.store.scan("part")].filter((s) => !s.fields.deleted_at);
}

function movementsOf(rig: Rig) {
  return [...rig.authority.store.scan("inventory_movement")];
}

/** The parts screens write through the provider's own node: wake its loop and wait for the server. */
async function serverHas(rig: Rig, check: () => boolean): Promise<void> {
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
          version: "0.9.0",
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

describe("/parts — the list with stock (contracts §35)", { timeout: 60_000 }, () => {
  it("shows code, name, bin, the stock with its lamp, filters below the minimum, searches", async () => {
    const rig = await createRig(3500, { role: "manager", systemWrites: true });
    const room = await storeroom(rig);
    const bearing = await write(rig, "part", "create", part());
    const seal = await write(
      rig,
      "part",
      "create",
      part({
        name: "Seal 40x62x7",
        code: "P-0002",
        bin: "A-05",
        min_qty: 2,
        unit_cost: 6.4,
        manufacturer: "Freudenberg",
        manufacturer_part_no: "BAUM 40-62-7",
      }),
    );
    const oil = await write(
      rig,
      "part",
      "create",
      part({
        name: "Gear oil",
        code: "P-0010",
        bin: "C-08",
        min_qty: null,
        unit: "L",
        unit_cost: null,
        manufacturer: "Mobil",
        manufacturer_part_no: "SHC 630",
      }),
    );
    await write(rig, "inventory_movement", "append", movement(bearing, room, 10, "receipt"));
    await write(rig, "inventory_movement", "append", movement(bearing, room, -3, "consumption"));
    await write(rig, "inventory_movement", "append", movement(seal, room, 2, "receipt"));
    await write(rig, "inventory_movement", "append", movement(oil, room, -1.5, "consumption"));
    render(<rig.App path="/parts">{ROUTES}</rig.App>);
    expect(await screen.findByRole("heading", { level: 1, name: "Parts" })).toBeTruthy();
    for (const name of ["Add part", "Import CSV", "Print labels"]) {
      expect(await screen.findByRole("link", { name }, SLOW)).toBeTruthy();
    }
    const rowOf = (id: string) =>
      (document.querySelector(`a[data-part="${id}"]`) as HTMLElement).closest("tr") as HTMLElement;
    await waitFor(
      () => expect(screen.getByTestId("parts-count").textContent).toBe("3 parts"),
      SLOW,
    );
    // numeric code order: P-0002, P-0007, P-0010
    const links = screen.getAllByRole("link", { name: /Bearing|Seal|Gear oil/ });
    expect(links.map((a) => a.textContent)).toEqual([
      "Seal 40x62x7",
      "Bearing 6205-2RS",
      "Gear oil",
    ]);
    const bearingRow = rowOf(bearing);
    expect(bearingRow.textContent).toContain("P-0007");
    expect(bearingRow.textContent).toContain("A-01");
    const bearingStock = within(bearingRow).getByTestId("part-stock");
    expect(bearingStock.textContent).toContain("7 pc");
    expect(bearingStock.getAttribute("data-level")).toBe("ok");
    expect(within(bearingStock).getByRole("img", { name: "In stock" })).toBeTruthy();
    // the seal sits at its minimum (amber), the oil is negative and has no minimum
    const sealStock = within(rowOf(seal)).getByTestId("part-stock");
    expect(sealStock.getAttribute("data-level")).toBe("warn");
    expect(within(sealStock).getByRole("img", { name: "At the minimum" })).toBeTruthy();
    const oilStock = within(rowOf(oil)).getByTestId("part-stock");
    expect(oilStock.textContent).toContain("-1.5 L");
    expect(oilStock.getAttribute("data-negative")).toBe("true");
    expect(oilStock.getAttribute("data-level")).toBe("ok");
    // the labels link carries the shown list once filtering
    fireEvent.change(screen.getByLabelText("Search"), { target: { value: "6205" } });
    expect(screen.getByTestId("parts-count").textContent).toBe("1 part");
    expect(screen.getByRole("link", { name: "Print labels" }).getAttribute("href")).toBe(
      `/parts/labels?ids=${bearing}`,
    );
    fireEvent.change(screen.getByLabelText("Search"), { target: { value: "a-05" } });
    expect(screen.getAllByRole("link", { name: /Seal/ })).toHaveLength(1);
    fireEvent.change(screen.getByLabelText("Search"), { target: { value: "" } });
    // Below minimum: none yet (at the minimum is not below); use one seal → the seal lists
    fireEvent.click(screen.getByTestId("parts-below"));
    expect(screen.getByTestId("parts-count").textContent).toBe("0 parts");
    await write(rig, "inventory_movement", "append", movement(seal, room, -1, "consumption"));
    // the page's own loop pulls it once woken (Gotchas: rig.loop is not the provider's)
    await waitFor(() => {
      window.dispatchEvent(new Event("online"));
      expect(screen.getByTestId("parts-count").textContent).toBe("1 part");
    }, SLOW);
    expect(screen.getByTestId("parts-below").textContent).toContain("1");
    expect(within(rowOf(seal)).getByTestId("part-stock").getAttribute("data-level")).toBe("stop");
  });

  it("contracts §59.3: Export CSV writes numbers as just numbers and the unit in its own column; the print view keeps the units", async () => {
    const rig = await createRig(3502, { role: "manager", systemWrites: true });
    const room = await storeroom(rig);
    const oil = await write(
      rig,
      "part",
      "create",
      part({ name: "Gear oil", code: "P-0010", unit: "L", min_qty: 1500, unit_cost: 1234.5 }),
    );
    await write(rig, "inventory_movement", "append", movement(oil, room, 2500.25, "receipt"));
    const saved: Array<{ name: string; blob: Blob }> = [];
    const blobs = new Map<string, Blob>();
    URL.createObjectURL = vi.fn((blob: Blob) => {
      const href = `blob:parts-${blobs.size}`;
      blobs.set(href, blob);
      return href;
    });
    URL.revokeObjectURL = vi.fn();
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (
      this: HTMLAnchorElement,
    ) {
      const blob = blobs.get(this.href);
      if (blob) saved.push({ name: this.download, blob });
    });
    render(<rig.App path="/parts">{ROUTES}</rig.App>);
    expect(await screen.findByRole("heading", { level: 1, name: "Parts" })).toBeTruthy();
    await waitFor(() => expect(screen.getByTestId("parts-count").textContent).toBe("1 part"), SLOW);
    // the screen keeps its units and separators
    await waitFor(
      () => expect(screen.getByTestId("part-stock").textContent).toContain("2,500.25 L"),
      SLOW,
    );
    fireEvent.click(screen.getByTestId("export-csv"));
    await waitFor(() => expect(saved).toHaveLength(1));
    const lines = ((await saved[0]?.blob.text()) ?? "").replace(/^\uFEFF/, "").split("\r\n");
    expect(lines[0]).toBe(
      // contracts §109.5: Available is the last column
      "Code,Name,Bin,Stock,Minimum,Maximum,Reorder,Unit,Unit cost,Last movement,Available",
    );
    // contracts §67.1: the unit cost with two to four decimals; §72: no maximum, nothing to
    // reorder above the minimum, the receipt's day as the last movement
    expect(lines[1]).toMatch(
      /^P-0010,Gear oil,A-01,2500\.25,1500,,,L,1234\.50,\d{4}-\d{2}-\d{2},2500\.25$/,
    );
    // the print view: the cells as shown, no Unit column of its own
    window.print = vi.fn();
    fireEvent.click(screen.getByTestId("print-list"));
    const view = await screen.findByTestId("list-print");
    const headers = within(view)
      .getAllByRole("columnheader")
      .map((h) => h.textContent);
    expect(headers).toEqual([
      "Code",
      "Name",
      "Bin",
      "Stock",
      "Minimum",
      "Maximum",
      "Reorder",
      "Unit cost",
      "Last movement",
      "Available",
    ]);
    expect(view.textContent).toContain("1,500 L");
    vi.restoreAllMocks();
  });

  it("a technician reads the list without the manager's actions; an operator is turned away", async () => {
    const tech = await createRig(3501, { role: "technician", systemWrites: true });
    const { system } = tech.stand;
    await testkit.pushAccepted(tech.authority, system, [
      await system.op("part", system.newId(), "create", part()),
    ]);
    tech.clock.advance(1000);
    await tech.loop.syncNow();
    render(<tech.App path="/parts">{ROUTES}</tech.App>);
    expect(await screen.findByRole("link", { name: "Bearing 6205-2RS" }, SLOW)).toBeTruthy();
    expect(screen.queryByRole("link", { name: "Add part" })).toBeNull();
    expect(screen.queryByRole("link", { name: "Import CSV" })).toBeNull();
    cleanup();
    clearSessionToken();

    const operator = await createRig(3502, { role: "operator" });
    render(<operator.App path="/parts">{ROUTES}</operator.App>);
    expect(await screen.findByText("Technicians and up", {}, SLOW)).toBeTruthy();
    expect(screen.queryByRole("heading", { level: 1, name: "Parts" })).toBeNull();
  });
});

describe("/parts/:id — the long page (contracts §35)", { timeout: 60_000 }, () => {
  it("shows the bin and the stock, receives and adjusts, lists the movements with the running stock", async () => {
    const rig = await createRig(3510, { role: "manager", systemWrites: true });
    const room = await storeroom(rig);
    const bearing = await write(rig, "part", "create", part());
    await write(
      rig,
      "inventory_movement",
      "append",
      movement(bearing, room, 10, "receipt", { unit_cost_at: 12.5, note: "Opening stock" }),
    );
    render(<rig.App path={`/parts/${bearing}`}>{ROUTES}</rig.App>);
    expect(await screen.findByRole("heading", { level: 1, name: "Bearing 6205-2RS" })).toBeTruthy();
    expect(screen.getByTestId("part-code").textContent).toBe("P-0007");
    expect(screen.getByTestId("part-bin").textContent).toBe("A-01");
    const stock = screen.getByTestId("part-stock");
    expect(stock.textContent).toContain("10 pc");
    expect(stock.textContent).toContain("min 4 pc");
    expect(screen.getByText("SKF")).toBeTruthy();
    expect(screen.getByText("6205-2RS1")).toBeTruthy();
    expect(screen.getByTestId("part-cost").textContent).toContain("12.50");
    expect(screen.getByText(/Storeroom · Site 1/)).toBeTruthy();
    const qr = await screen.findByRole("img", { name: "QR code of Bearing 6205-2RS" });
    expect(qr.getAttribute("data-qr")).toBe(formatPartQr(bearing, INSTANCE));
    expect(screen.getByRole("link", { name: "Print label" }).getAttribute("href")).toBe(
      `/parts/labels?ids=${bearing}`,
    );
    expect(screen.getByRole("link", { name: "Edit" }).getAttribute("href")).toBe(
      `/parts/${bearing}/edit`,
    );

    // Receive 5 at 11.9
    fireEvent.click(screen.getByTestId("part-receive"));
    const receive = screen.getByTestId("receive-sheet");
    fireEvent.change(within(receive).getByLabelText(/^Quantity/), { target: { value: "5" } });
    fireEvent.change(within(receive).getByLabelText(/^Unit cost/), { target: { value: "11,90" } });
    expect(screen.getByTestId("movement-preview").textContent).toContain("Stock after: 15 pc");
    fireEvent.click(within(receive).getByRole("button", { name: "Receive" }));
    await waitFor(
      () => expect(screen.getByTestId("part-stock").textContent).toContain("15 pc"),
      SLOW,
    );
    await serverHas(rig, () => movementsOf(rig).length === 2);
    const received = movementsOf(rig).find((m) => m.fields.delta === 5);
    expect(received?.fields).toMatchObject({
      reason: "receipt",
      unit_cost_at: 11.9,
      part_id: bearing,
      storeroom_id: room,
      by: rig.person.actor_id,
    });

    // Adjust to a count of 12 (a delta of -3), the note is required; a moment later
    rig.clock.advance(60_000);
    fireEvent.click(screen.getByTestId("part-adjust"));
    const adjust = screen.getByTestId("adjust-sheet");
    fireEvent.change(within(adjust).getByLabelText(/^Counted on the shelf/), {
      target: { value: "12" },
    });
    expect(screen.getByTestId("movement-preview").textContent).toContain(
      "Change: -3 pc · stock after: 12 pc",
    );
    fireEvent.click(within(adjust).getByRole("button", { name: "Adjust" }));
    expect((await within(adjust).findByRole("alert")).textContent).toContain(
      "Say why the stock is corrected.",
    );
    fireEvent.change(within(adjust).getByLabelText(/^Note/), { target: { value: "Counted 12" } });
    fireEvent.click(within(adjust).getByRole("button", { name: "Adjust" }));
    await waitFor(
      () => expect(screen.getByTestId("part-stock").textContent).toContain("12 pc"),
      SLOW,
    );
    await serverHas(rig, () => movementsOf(rig).length === 3);
    const adjusted = movementsOf(rig).find((m) => m.fields.reason === "adjustment");
    expect(adjusted?.fields).toMatchObject({ delta: -3, note: "Counted 12", unit_cost_at: 12.5 });

    // Movements newest first with the running stock: 12, 15, 10
    const rows = within(screen.getByTestId("part-movements")).getAllByTestId("movement");
    expect(rows.map((r) => r.getAttribute("data-reason"))).toEqual([
      "adjustment",
      "receipt",
      "receipt",
    ]);
    expect(rows.map((r) => r.textContent)).toEqual([
      expect.stringContaining("Adjusted"),
      expect.stringContaining("+5 pc"),
      expect.stringContaining("Opening stock"),
    ]);
    expect(
      rows.map((r) => (r.querySelector(".moves__running") as HTMLElement).textContent),
    ).toEqual(["12 pc", "15 pc", "10 pc"]);
  });

  it("lists the compatible machines; a manager adds and removes one", async () => {
    const rig = await createRig(3511, { role: "manager", systemWrites: true });
    const bearing = await write(rig, "part", "create", part());
    const press = await write(rig, "asset", "create", {
      site_id: SITE_1,
      name: "Press",
      code: "PR-1",
    });
    const oven = await write(rig, "asset", "create", {
      site_id: SITE_1,
      name: "Oven",
      code: "OV-1",
    });
    await write(rig, "part_compatibility", "create", {
      site_id: SITE_1,
      part_id: bearing,
      asset_id: press,
    });
    render(<rig.App path={`/parts/${bearing}`}>{ROUTES}</rig.App>);
    const fits = await screen.findByTestId("part-fits");
    expect(within(fits).getByRole("link", { name: /Press/ }).getAttribute("href")).toBe(
      `/assets/${press}`,
    );
    fireEvent.click(within(fits).getByRole("button", { name: "Add machine…" }));
    fireEvent.change(within(fits).getByLabelText("Machine"), { target: { value: oven } });
    fireEvent.click(within(fits).getByRole("button", { name: "Add" }));
    expect(await within(fits).findByRole("link", { name: /Oven/ }, SLOW)).toBeTruthy();
    await serverHas(
      rig,
      () =>
        [...rig.authority.store.scan("part_compatibility")].filter((c) => !c.fields.deleted_at)
          .length === 2,
    );
    fireEvent.click(within(fits).getByRole("button", { name: "Remove Press" }));
    await waitFor(
      () => expect(within(fits).queryByRole("link", { name: /Press/ })).toBeNull(),
      SLOW,
    );
    await serverHas(
      rig,
      () =>
        [...rig.authority.store.scan("part_compatibility")].filter((c) => !c.fields.deleted_at)
          .length === 1,
    );
  });

  it("a technician reads the page without Receive, Adjust, Edit or Add machine", async () => {
    const rig = await createRig(3512, { role: "technician", systemWrites: true });
    const { system } = rig.stand;
    const id = system.newId();
    await testkit.pushAccepted(rig.authority, system, [
      await system.op("part", id, "create", part()),
    ]);
    rig.clock.advance(1000);
    await rig.loop.syncNow();
    render(<rig.App path={`/parts/${id}`}>{ROUTES}</rig.App>);
    expect(await screen.findByRole("heading", { level: 1, name: "Bearing 6205-2RS" })).toBeTruthy();
    expect(screen.queryByTestId("part-receive")).toBeNull();
    expect(screen.queryByTestId("part-adjust")).toBeNull();
    expect(screen.queryByRole("link", { name: "Edit" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Add machine…" })).toBeNull();
    expect(screen.getByRole("link", { name: "Print label" })).toBeTruthy();
  });
});

describe("form, labels, import and the asset page (contracts §35)", { timeout: 60_000 }, () => {
  it("creates a part without a code (the server numbers it) and edits with a patch", async () => {
    const rig = await createRig(3520, { role: "manager", systemWrites: true });
    render(<rig.App path="/parts/new">{ROUTES}</rig.App>);
    const form = await screen.findByTestId("part-form", {}, SLOW);
    fireEvent.change(within(form).getByLabelText(/^Name/), {
      target: { value: "Heater cartridge" },
    });
    fireEvent.change(within(form).getByLabelText(/^Bin/), { target: { value: "B-01" } });
    fireEvent.change(within(form).getByLabelText(/^Unit cost/), { target: { value: "66" } });
    fireEvent.change(within(form).getByLabelText(/^Minimum/), { target: { value: "-1" } });
    fireEvent.click(within(form).getByRole("button", { name: "Add part" }));
    expect((await within(form).findByText("Cannot be negative.")).textContent).toBeTruthy();
    fireEvent.change(within(form).getByLabelText(/^Minimum/), { target: { value: "2" } });
    fireEvent.click(within(form).getByRole("button", { name: "Add part" }));
    expect(
      await screen.findByRole("heading", { level: 1, name: "Heater cartridge" }, SLOW),
    ).toBeTruthy();
    await waitFor(() => expect(screen.getByTestId("part-code").textContent).toBe("P-0001"), SLOW);
    const created = partsOf(rig)[0];
    expect(created?.fields).toMatchObject({
      name: "Heater cartridge",
      bin: "B-01",
      unit: "pc",
      unit_cost: 66,
      min_qty: 2,
      code: "P-0001",
    });
    expect("description" in (created?.fields ?? {})).toBe(false);

    // Edit: only the minimum changes
    fireEvent.click(screen.getByRole("link", { name: "Edit" }));
    const edit = await screen.findByTestId("part-form", {}, SLOW);
    fireEvent.change(within(edit).getByLabelText(/^Minimum/), { target: { value: "5" } });
    fireEvent.click(within(edit).getByRole("button", { name: "Save" }));
    await waitFor(
      () => expect(screen.getByTestId("part-stock").textContent).toContain("min 5 pc"),
      SLOW,
    );
    await serverHas(rig, () => partsOf(rig)[0]?.fields.min_qty === 5);
    const update = rig.authority.log
      .filter((e) => e.op.entity === "part" && e.op.kind === "update")
      .at(-1);
    // `_base` is op metadata (contracts §1), not a field
    expect(
      Object.keys(update?.op.payload ?? {})
        .filter((k) => !k.startsWith("_"))
        .sort(),
    ).toEqual(["min_qty", "updated_at"]);
  });

  it("contracts §67.1: a unit cost keeps up to four decimal places, as typed; five are refused", async () => {
    const rig = await createRig(3524, { role: "manager", systemWrites: true });
    await storeroom(rig);
    render(<rig.App path="/parts/new">{ROUTES}</rig.App>);
    const form = await screen.findByTestId("part-form", {}, SLOW);
    fireEvent.change(within(form).getByLabelText(/^Name/), { target: { value: "Washer M4" } });
    fireEvent.change(within(form).getByLabelText(/^Unit cost/), { target: { value: "0,03512" } });
    fireEvent.click(within(form).getByRole("button", { name: "Add part" }));
    expect(await within(form).findByText("Up to 4 decimal places.")).toBeTruthy();
    expect(partsOf(rig)).toHaveLength(0);
    fireEvent.change(within(form).getByLabelText(/^Unit cost/), { target: { value: "0.035" } });
    fireEvent.click(within(form).getByRole("button", { name: "Add part" }));
    expect(await screen.findByRole("heading", { level: 1, name: "Washer M4" }, SLOW)).toBeTruthy();
    await serverHas(rig, () => partsOf(rig).length === 1);
    expect(partsOf(rig)[0]?.fields.unit_cost).toBe(0.035);
    // the screen shows the price as stored, not rounded to the cent
    const cost = screen.getByTestId("part-cost").textContent ?? "";
    expect(cost).toContain("0.035");
    expect(cost).not.toContain("0.04");

    // Receive: the cost field refuses a fifth place on the field itself, keeps four as typed
    fireEvent.click(screen.getByTestId("part-receive"));
    const receive = screen.getByTestId("receive-sheet");
    fireEvent.change(within(receive).getByLabelText(/^Quantity/), { target: { value: "100" } });
    fireEvent.change(within(receive).getByLabelText(/^Unit cost/), {
      target: { value: "0.03511" },
    });
    fireEvent.click(within(receive).getByRole("button", { name: "Receive" }));
    expect(await within(receive).findByText("Up to 4 decimal places.")).toBeTruthy();
    expect(
      within(receive)
        .getByLabelText(/^Unit cost/)
        .getAttribute("aria-invalid"),
    ).toBe("true");
    fireEvent.change(within(receive).getByLabelText(/^Unit cost/), { target: { value: "0.0351" } });
    fireEvent.click(within(receive).getByRole("button", { name: "Receive" }));
    await serverHas(rig, () => movementsOf(rig).length === 1);
    expect(movementsOf(rig)[0]?.fields).toMatchObject({ delta: 100, unit_cost_at: 0.0351 });
  });

  it("contracts §72: the maximum in the form (never below the minimum), Reorder and «Over max» on the page, whole numbers for pieces", async () => {
    const rig = await createRig(3526, { role: "manager", systemWrites: true });
    await storeroom(rig);
    render(<rig.App path="/parts/new">{ROUTES}</rig.App>);
    const form = await screen.findByTestId("part-form", {}, SLOW);
    // the unit offers the common units and stays free text
    const unit = within(form).getByTestId("part-unit");
    const listId = unit.getAttribute("list") ?? "";
    const options = [...(document.getElementById(listId)?.querySelectorAll("option") ?? [])];
    expect(options.map((o) => o.getAttribute("value"))).toContain("pair");
    fireEvent.change(within(form).getByLabelText(/^Name/), { target: { value: "V-belt A42" } });
    fireEvent.change(within(form).getByLabelText(/^Minimum/), { target: { value: "10" } });
    fireEvent.change(within(form).getByLabelText(/^Maximum/), { target: { value: "5" } });
    fireEvent.click(within(form).getByRole("button", { name: "Add part" }));
    expect(await within(form).findByText("The maximum is below the minimum.")).toBeTruthy();
    fireEvent.change(within(form).getByLabelText(/^Maximum/), { target: { value: "50.5" } });
    fireEvent.click(within(form).getByRole("button", { name: "Add part" }));
    expect(await within(form).findByText("Whole numbers only for pc.")).toBeTruthy();
    expect(partsOf(rig)).toHaveLength(0);
    fireEvent.change(within(form).getByLabelText(/^Maximum/), { target: { value: "50" } });
    fireEvent.click(within(form).getByRole("button", { name: "Add part" }));
    expect(await screen.findByRole("heading", { level: 1, name: "V-belt A42" }, SLOW)).toBeTruthy();
    await serverHas(rig, () => partsOf(rig)[0]?.fields.max_qty === 50);
    const id = partsOf(rig)[0]?.entity_id ?? "";
    expect(screen.getByTestId("part-max").textContent).toBe("50 pc");
    // on hand 0 ≤ min 10: order 50 to reach the maximum
    expect(screen.getByTestId("part-reorder").textContent).toBe("Reorder 50 pc");
    // a receipt of 4 pieces: 46 to order; a fraction of a piece is refused
    fireEvent.click(screen.getByTestId("part-receive"));
    let receive = screen.getByTestId("receive-sheet");
    fireEvent.change(within(receive).getByLabelText(/^Quantity/), { target: { value: "4.5" } });
    fireEvent.click(within(receive).getByRole("button", { name: "Receive" }));
    expect(await within(receive).findByText("Whole numbers only for pc.")).toBeTruthy();
    fireEvent.change(within(receive).getByLabelText(/^Quantity/), { target: { value: "4" } });
    fireEvent.click(within(receive).getByRole("button", { name: "Receive" }));
    await waitFor(
      () => expect(screen.getByTestId("part-reorder").textContent).toBe("Reorder 46 pc"),
      SLOW,
    );
    expect(screen.queryByTestId("part-over-max")).toBeNull();
    // 60 more: 64 on hand, over the maximum, nothing to reorder
    fireEvent.click(await screen.findByTestId("part-receive", {}, SLOW));
    receive = screen.getByTestId("receive-sheet");
    fireEvent.change(within(receive).getByLabelText(/^Quantity/), { target: { value: "60" } });
    fireEvent.click(within(receive).getByRole("button", { name: "Receive" }));
    await waitFor(
      () => expect(screen.getByTestId("part-over-max").textContent).toBe("Over max"),
      SLOW,
    );
    await serverHas(
      rig,
      () => movementsOf(rig).filter((m) => m.fields.part_id === id).length === 2,
    );
    expect(screen.queryByTestId("part-reorder")).toBeNull();
    expect(screen.getByTestId("part-stock").textContent).toContain("max 50 pc");
  });

  it("labels: 30 per Letter sheet with the bin on the right, one per page at 50 × 25 mm", async () => {
    const rig = await createRig(3521, { role: "manager", systemWrites: true });
    for (let i = 1; i <= 31; i++) {
      await rig.node.localWrite({
        entity: "part",
        kind: "create",
        payload: {
          site_id: SITE_1,
          name: `Part ${i}`,
          code: `SP-${i}`,
          bin: `A-${String(i).padStart(2, "0")}`,
        },
      });
    }
    await rig.loop.syncNow();
    await rig.loop.syncNow();
    rig.clock.advance(1000);
    render(<rig.App path="/parts/labels">{ROUTES}</rig.App>);
    await waitFor(() => expect(screen.getAllByTestId("label-sheet")).toHaveLength(2), SLOW);
    const [first, second] = screen.getAllByTestId("label-sheet");
    expect(within(first as HTMLElement).getAllByTestId("label")).toHaveLength(30);
    expect(within(second as HTMLElement).getAllByTestId("label")).toHaveLength(1);
    const label = within(first as HTMLElement).getAllByTestId("label")[0] as HTMLElement;
    expect(label.textContent).toContain("SP-1");
    expect(within(label).getByTestId("label-bin").textContent).toContain("A-01");
    expect(label.querySelector("svg")).toBeTruthy();
    expect(screen.getByTestId("label-summary").textContent).toContain(
      "31 labels · 2 Letter sheets",
    );
    fireEvent.click(screen.getByRole("button", { name: "50 × 25 mm (thermal)" }));
    expect(screen.getAllByTestId("label-sheet")).toHaveLength(31);
  });

  it("imports parts from pasted CSV: categories, compatibility and the opening stock", async () => {
    const rig = await createRig(3522, { role: "manager", systemWrites: true });
    const room = await storeroom(rig);
    const press = await write(rig, "asset", "create", {
      site_id: SITE_1,
      name: "Press",
      code: "PR-1",
    });
    await write(rig, "part", "create", part({ code: "P-0001", name: "Old bearing" }));
    render(<rig.App path="/parts/import">{ROUTES}</rig.App>);
    const csv = [
      "código;nombre;fabricante;unidad;costo;mínimo;ubicación;categoría;compatibles;existencias",
      "P-0002;Sello 40x62x7;Freudenberg;pc;6,40;4;A-05;Sellos;PR-1;8",
      ";Grasa alimentaria;Klüber;cartucho;28;2;C-08;Lubricantes;;",
      "P-0001;Repetido;;;;;;;;",
      "P-0009;Máquina desconocida;;;;;;;NOPE;1",
    ].join("\n");
    fireEvent.change(await screen.findByLabelText("Or paste the rows", {}, SLOW), {
      target: { value: csv },
    });
    fireEvent.click(screen.getByRole("button", { name: "Read the pasted rows" }));
    const mapping = await screen.findByTestId("csv-mapping");
    expect(
      (within(mapping).getByLabelText("Field for existencias") as HTMLSelectElement).value,
    ).toBe("stock");
    expect(screen.getByTestId("import-ready").textContent).toBe("2 ready to import");
    expect(screen.getByTestId("import-problems").textContent).toBe("2 with problems (skipped)");
    expect(screen.getByTestId("import-new-categories").textContent).toBe("2 new categories");
    expect(screen.getByTestId("import-receipts").textContent).toBe("1 opening stock");
    const preview = screen.getByTestId("import-preview");
    expect(preview.textContent).toContain(
      "A part with the code P-0001 already exists on this site.",
    );
    expect(preview.textContent).toContain("No machine with the code NOPE on this site.");
    fireEvent.click(screen.getByRole("button", { name: "Import 2 parts" }));
    const summary = await screen.findByTestId("import-summary", {}, SLOW);
    await waitFor(
      () =>
        expect(within(summary).getByTestId("import-server").textContent).toBe(
          "The server has confirmed everything.",
        ),
      SLOW,
    );
    const seal = partsOf(rig).find((p) => p.fields.code === "P-0002");
    expect(seal?.fields).toMatchObject({
      name: "Sello 40x62x7",
      unit_cost: 6.4,
      min_qty: 4,
      bin: "A-05",
    });
    const grease = partsOf(rig).find((p) => p.fields.name === "Grasa alimentaria");
    expect(grease?.fields.code).toBe("P-0003"); // numbered by the authority, skipping the taken ones
    const categories = [...rig.authority.store.scan("category")].filter(
      (c) => c.fields.applies_to === "part",
    );
    expect(categories.map((c) => c.fields.name).sort()).toEqual(["Lubricantes", "Sellos"]);
    expect(seal?.fields.category_id).toBe(
      categories.find((c) => c.fields.name === "Sellos")?.entity_id,
    );
    const compat = [...rig.authority.store.scan("part_compatibility")];
    expect(compat).toHaveLength(1);
    expect(compat[0]?.fields).toMatchObject({ part_id: seal?.entity_id, asset_id: press });
    const receipts = movementsOf(rig);
    expect(receipts).toHaveLength(1);
    expect(receipts[0]?.fields).toMatchObject({
      part_id: seal?.entity_id,
      storeroom_id: room,
      delta: 8,
      reason: "adjustment",
      note: "Opening stock",
      unit_cost_at: 6.4,
    });
  });

  it("the asset page lists the compatible parts with their stock; a manager adds one by search", async () => {
    const rig = await createRig(3523, { role: "manager", systemWrites: true });
    const room = await storeroom(rig);
    const press = await write(rig, "asset", "create", {
      site_id: SITE_1,
      name: "Press",
      code: "PR-1",
    });
    const bearing = await write(rig, "part", "create", part());
    const seal = await write(
      rig,
      "part",
      "create",
      part({ name: "Seal 40x62x7", code: "P-0002", bin: "A-05" }),
    );
    await write(rig, "part_compatibility", "create", {
      site_id: SITE_1,
      part_id: bearing,
      asset_id: press,
    });
    await write(rig, "inventory_movement", "append", movement(bearing, room, 2, "receipt"));
    render(<rig.App path={`/assets/${press}`}>{ROUTES}</rig.App>);
    const section = await screen.findByTestId("asset-parts", {}, SLOW);
    const list = within(section).getByTestId("asset-parts-list");
    expect(
      within(list)
        .getByRole("link", { name: /Bearing 6205-2RS/ })
        .getAttribute("href"),
    ).toBe(`/parts/${bearing}`);
    const stock = within(list).getByTestId("part-stock");
    expect(stock.textContent).toContain("2 pc");
    expect(stock.getAttribute("data-level")).toBe("stop"); // below the minimum of 4
    fireEvent.click(within(section).getByRole("button", { name: "Add part…" }));
    fireEvent.change(within(section).getByLabelText("Find a part"), { target: { value: "seal" } });
    fireEvent.click(within(section).getByRole("button", { name: "Add" }));
    expect(await within(list).findByRole("link", { name: /Seal 40x62x7/ }, SLOW)).toBeTruthy();
    await serverHas(rig, () =>
      [...rig.authority.store.scan("part_compatibility")].some(
        (c) => c.fields.part_id === seal && c.fields.asset_id === press,
      ),
    );
  });
});
