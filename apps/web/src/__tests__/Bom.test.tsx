// The machine's bill of materials (contracts §80): the asset page's Bill of materials section —
// the lines with their quantity, the stock here, the costs and the total, then «Also fits»; a
// manager edits a quantity inline (§72's whole-number rule), puts a fitting part on the BOM (its
// row takes the quantity, never a second row), Add to BOM… a new part, Remove from BOM (back to
// «fits»); a technician only reads. The part page's Compatible machines show the quantity. On a
// work order, Use the BOM… prefills every line, takes what is ticked in one `writeMany`, and each
// movement equals what a single «Use a part…» writes for the same part and quantity (a property
// over random picks, and the two screens compared). All against the in-process authority.

import { PersistentClientNode } from "@lkup/db-client";
import { type LocalWrite, testkit } from "@lkup/sync";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import fc from "fast-check";
import { Route, Routes } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { activateLocale } from "../i18n.ts";
import { bomColumns, bomFileName, bomTotalRow, bomUseWrites, machineBom } from "../lib/bom.ts";
import { listCsvRecords } from "../lib/list-csv.ts";
import { consumptionWrite, movementWrite, type PartData } from "../lib/parts.tsx";
import { clearSessionToken } from "../lib/session.ts";
import { AssetDetailPage } from "../pages/AssetDetailPage.tsx";
import { PartDetailPage } from "../pages/PartDetailPage.tsx";
import { WorkOrderDetailPage } from "../pages/WorkOrderDetailPage.tsx";
import { createRig, type Rig, SITE_1, seedWorkOrder } from "./sync-rig.tsx";

const INSTANCE = "01J9Z3M4Q8R2T6V0W5X7Y9ZHNT";
const SLOW = { timeout: 10_000 };

const files = vi.hoisted(() => ({ saved: [] as string[] }));
vi.mock("../lib/download.ts", async (original) => ({
  ...(await original<typeof import("../lib/download.ts")>()),
  saveBlob: async (_blob: Blob, name: string) => {
    files.saved.push(name);
    return "downloaded";
  },
}));

const ROUTES = (
  <Routes>
    <Route path="/assets/:id" element={<AssetDetailPage />} />
    <Route path="/parts/:id" element={<PartDetailPage />} />
    <Route path="/work-orders/:id" element={<WorkOrderDetailPage />} />
  </Routes>
);

async function seed(rig: Rig, ops: Array<Promise<Awaited<ReturnType<testkit.TestNode["op"]>>>>) {
  const { system } = rig.stand;
  await testkit.pushAccepted(rig.authority, system, await Promise.all(ops));
  rig.clock.advance(1000);
  await rig.loop.syncNow();
}

async function serverHas(check: () => boolean): Promise<void> {
  await waitFor(() => {
    window.dispatchEvent(new Event("online"));
    expect(check()).toBe(true);
  }, SLOW);
}

function liveCompat(rig: Rig) {
  return [...rig.authority.store.scan("part_compatibility")].filter(
    (s) => s.cls === "editable" && s.fields.deleted_at == null,
  );
}

interface Plant {
  room: string;
  machine: string;
  bearing: string;
  hose: string;
  seal: string;
  belt: string;
  /** The compatibility rows: the bearing ×2 and the hose ×2.5 m on the BOM, the seal only fits. */
  rows: { bearing: string; hose: string; seal: string };
}

/** The storeroom, a machine with two BOM lines and a fitting seal, a belt not on the machine. */
async function plant(rig: Rig): Promise<Plant> {
  const { system } = rig.stand;
  const id = () => system.newId();
  const p = {
    room: id(),
    machine: id(),
    bearing: id(),
    hose: id(),
    seal: id(),
    belt: id(),
    rows: { bearing: id(), hose: id(), seal: id() },
  };
  const part = (pid: string, extra: Record<string, unknown>) =>
    system.op("part", pid, "create", { site_id: SITE_1, unit: "pc", ...extra });
  const fit = (row: string, pid: string, qty: number | null) =>
    system.op("part_compatibility", row, "create", {
      site_id: SITE_1,
      part_id: pid,
      asset_id: p.machine,
      ...(qty === null ? {} : { qty }),
    });
  await seed(rig, [
    system.op("storeroom", p.room, "create", { site_id: SITE_1, name: "Storeroom", code: "MAIN" }),
    system.op("asset", p.machine, "create", {
      site_id: SITE_1,
      name: "Rotary filler",
      code: "A-0001",
    }),
    part(p.bearing, { code: "P-0001", name: "Bearing 6205", unit_cost: 12.5, bin: "A-01" }),
    part(p.hose, { code: "P-0002", name: "Hose 1/2", unit: "m", unit_cost: 3.2 }),
    part(p.seal, { code: "P-0003", name: "Seal 40x62", unit_cost: 6.4 }),
    part(p.belt, { code: "P-0004", name: "Belt A42" }),
  ]);
  await seed(rig, [
    fit(p.rows.bearing, p.bearing, 2),
    fit(p.rows.hose, p.hose, 2.5),
    fit(p.rows.seal, p.seal, null),
    system.op("inventory_movement", id(), "append", {
      site_id: SITE_1,
      part_id: p.bearing,
      storeroom_id: p.room,
      delta: 1,
      reason: "receipt",
      unit_cost_at: 12.5,
    }),
    system.op("inventory_movement", id(), "append", {
      site_id: SITE_1,
      part_id: p.hose,
      storeroom_id: p.room,
      delta: 10,
      reason: "receipt",
    }),
  ]);
  return p;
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

describe("the asset's Bill of materials (contracts §80.2)", { timeout: 60_000 }, () => {
  it("lines with quantity, stock, costs and the total, then Also fits; a manager edits, adds and removes — one row per pair", async () => {
    const rig = await createRig(8020, { role: "manager", systemWrites: true });
    const p = await plant(rig);
    render(<rig.App path={`/assets/${p.machine}`}>{ROUTES}</rig.App>);
    const section = await screen.findByTestId("asset-parts", {}, SLOW);
    expect(within(section).getByRole("heading", { name: "Bill of materials" })).toBeTruthy();
    const bom = await within(section).findByTestId("asset-bom", {}, SLOW);
    const lines = () => within(bom).getAllByTestId("asset-bom-line");
    expect(lines().map((li) => li.getAttribute("data-part"))).toEqual([p.bearing, p.hose]);
    const [bearing, hose] = lines() as [HTMLElement, HTMLElement];
    expect(within(bearing).getByTestId("asset-bom-qty").textContent).toBe("2 pc");
    expect(within(bearing).getByTestId("part-stock").textContent).toContain("1 pc");
    expect(within(bearing).getByTestId("asset-bom-line-cost").textContent).toBe("$25.00");
    expect(within(hose).getByTestId("asset-bom-qty").textContent).toBe("2.5 m");
    expect(within(hose).getByTestId("asset-bom-line-cost").textContent).toBe("$8.00");
    expect(within(section).getByTestId("asset-bom-total").textContent).toContain("$33.00");
    const also = within(section).getByTestId("asset-parts-list");
    expect(within(also).getByRole("link", { name: /Seal 40x62/ })).toBeTruthy();
    expect(section.textContent).toContain("Also fits");

    // the bearing's quantity: 1.5 refused for pieces, 3 saved on the same row
    fireEvent.click(within(bearing).getByTestId("asset-bom-edit"));
    const form = within(bearing).getByTestId("bom-qty-form");
    const input = within(form).getByTestId("bom-qty") as HTMLInputElement;
    expect(input.value).toBe("2");
    fireEvent.change(input, { target: { value: "1.5" } });
    fireEvent.click(within(form).getByTestId("bom-qty-save"));
    expect((await within(form).findByRole("alert")).textContent).toBe("Whole numbers only for pc.");
    fireEvent.change(input, { target: { value: "3" } });
    fireEvent.click(within(form).getByTestId("bom-qty-save"));
    await serverHas(
      () => rig.authority.store.get("part_compatibility", p.rows.bearing)?.fields.qty === 3,
    );
    await waitFor(() =>
      expect(within(lines()[0] as HTMLElement).getByTestId("asset-bom-qty").textContent).toBe(
        "3 pc",
      ),
    );

    // the fitting seal goes on the BOM: its row takes the quantity, no second row
    fireEvent.click(within(also).getByRole("button", { name: "Add Seal 40x62 to the BOM" }));
    const sealForm = within(also).getByTestId("bom-qty-form");
    fireEvent.change(within(sealForm).getByTestId("bom-qty"), { target: { value: "4" } });
    fireEvent.click(within(sealForm).getByTestId("bom-qty-save"));
    await serverHas(
      () => rig.authority.store.get("part_compatibility", p.rows.seal)?.fields.qty === 4,
    );
    await waitFor(() => expect(lines()).toHaveLength(3));
    expect(within(section).queryByTestId("asset-parts-list")).toBeNull();

    // Add to BOM… a part not on the machine: a new row with its quantity
    fireEvent.click(within(section).getByTestId("asset-bom-add"));
    const adding = within(section).getByTestId("asset-parts-add");
    // what is on the BOM already is not offered
    expect(
      within(adding)
        .getAllByTestId("bom-pick")
        .map((li) => li.getAttribute("data-part")),
    ).toEqual([p.belt]);
    fireEvent.click(within(adding).getByRole("button", { name: "Choose" }));
    fireEvent.change(within(adding).getByTestId("bom-qty"), { target: { value: "2" } });
    fireEvent.click(within(adding).getByTestId("bom-qty-save"));
    await serverHas(() =>
      liveCompat(rig).some((c) => c.fields.part_id === p.belt && c.fields.qty === 2),
    );
    await waitFor(() => expect(lines()).toHaveLength(4));

    // Remove from BOM: the hose goes back to «fits», the row stays
    const hoseLine = lines().find((li) => li.getAttribute("data-part") === p.hose) as HTMLElement;
    fireEvent.click(within(hoseLine).getByTestId("asset-bom-edit"));
    fireEvent.click(within(hoseLine).getByRole("button", { name: "Remove from BOM" }));
    await serverHas(
      () => rig.authority.store.get("part_compatibility", p.rows.hose)?.fields.qty === null,
    );
    await waitFor(() =>
      expect(
        within(within(section).getByTestId("asset-parts-list")).getByRole("link", {
          name: /Hose 1\/2/,
        }),
      ).toBeTruthy(),
    );
    // one live row per part and machine throughout
    const pairs = liveCompat(rig).map((c) => `${c.fields.part_id}|${c.fields.asset_id}`);
    expect(new Set(pairs).size).toBe(pairs.length);
    expect(pairs).toHaveLength(4);
  });

  it("a technician reads the BOM without the buttons; the part page shows the quantity per machine", async () => {
    const rig = await createRig(8021, { role: "technician", systemWrites: true });
    const p = await plant(rig);
    render(<rig.App path={`/assets/${p.machine}`}>{ROUTES}</rig.App>);
    const section = await screen.findByTestId("asset-parts", {}, SLOW);
    expect(await within(section).findAllByTestId("asset-bom-line", {}, SLOW)).toHaveLength(2);
    expect(within(section).queryByTestId("asset-bom-edit")).toBeNull();
    expect(within(section).queryByTestId("asset-bom-add")).toBeNull();
    expect(within(section).getByTestId("asset-bom-export")).toBeTruthy();
  });

  it("the part page's Compatible machines carry the BOM quantity", async () => {
    const rig = await createRig(8022, { role: "manager", systemWrites: true });
    const p = await plant(rig);
    render(<rig.App path={`/parts/${p.hose}`}>{ROUTES}</rig.App>);
    const fits = await screen.findByTestId("part-fits", {}, SLOW);
    expect((await within(fits).findByTestId("part-fits-qty", {}, SLOW)).textContent).toBe(
      "BOM 2.5 m",
    );
  });
});

describe("the BOM as a table (contracts §80.4)", () => {
  it("the CSV cells are plain numbers with the unit in its own column; the printed ones carry the unit", () => {
    const part = (id: string, unit: string, unit_cost: number | null) => ({
      id,
      site_id: SITE_1,
      code: id.toUpperCase(),
      name: `Part ${id}`,
      description: null,
      manufacturer: null,
      manufacturer_part_no: null,
      unit,
      unit_cost,
      min_qty: null,
      max_qty: null,
      bin: null,
      category_id: null,
      photo_blob_sha: null,
    });
    const compat = (id: string, partId: string, qty: number | null) => ({
      id,
      site_id: SITE_1,
      part_id: partId,
      asset_id: "m",
      note: id === "c1" ? "Drive side" : null,
      qty,
    });
    const parts = [part("p-2", "m", 0.035), part("p-1", "pc", null), part("p-3", "pc", 1)];
    const data = {
      compat: [compat("c1", "p-2", 1200), compat("c2", "p-1", 3), compat("c3", "p-3", null)],
      partById: new Map(parts.map((x) => [x.id, x])),
      stockAt: () => 5,
    } as unknown as PartData;
    const bom = machineBom(data, "m", SITE_1);
    expect(bom.lines.map((l) => l.part.id)).toEqual(["p-1", "p-2"]);
    expect(bom.alsoFits.map((l) => l.part.id)).toEqual(["p-3"]);
    expect(bom.total).toEqual({ cost: 42, incomplete: true });
    const words = {
      code: "Code",
      part: "Part",
      qty: "Quantity",
      unit: "Unit",
      stock: "Stock",
      unitCost: "Unit cost",
      lineCost: "Line cost",
      note: "Note",
    };
    const columns = bomColumns(words, "en-US", "USD");
    expect(listCsvRecords(columns, bom.lines)).toEqual([
      ["Code", "Part", "Quantity", "Unit", "Stock", "Unit cost", "Line cost", "Note"],
      ["P-1", "Part p-1", "3", "pc", "5", "", "", ""],
      ["P-2", "Part p-2", "1200", "m", "5", "0.035", "42.00", "Drive side"],
    ]);
    const printed = columns.filter((c) => !c.csvOnly).map((c) => c.text(bom.lines[1] as never));
    expect(printed).toEqual([
      "P-2",
      "Part p-2",
      "1,200 m",
      "5 m",
      "$0.035",
      "$42.00",
      "Drive side",
    ]);
  });
});

describe("the BOM's files (contracts §80.4)", { timeout: 60_000 }, () => {
  it("CSV, PDF and Excel are named lkup-bom-<machine code>-<date>; the PDF ends with the Total line, the Excel keeps only the lines", async () => {
    files.saved.length = 0;
    const sent: Array<{ columns: Array<{ label: string }>; rows: string[][] }> = [];
    const before = vi.mocked(globalThis.fetch).getMockImplementation();
    vi.mocked(globalThis.fetch).mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("/api/print/table.")) {
        sent.push(JSON.parse(String(init?.body)));
        // what the server names it: the list and the date, without the machine
        return new Response(new Blob(["x"]), {
          status: 200,
          headers: { "content-disposition": 'attachment; filename="lkup-bom-2026-10-02.pdf"' },
        });
      }
      return before ? before(input, init) : new Response(null, { status: 404 });
    });
    const rig = await createRig(8030, { role: "manager", systemWrites: true });
    const p = await plant(rig);
    render(<rig.App path={`/assets/${p.machine}`}>{ROUTES}</rig.App>);
    const section = await screen.findByTestId("asset-parts", {}, SLOW);
    const exportBar = await within(section).findByTestId("asset-bom-export", {}, SLOW);
    fireEvent.click(within(exportBar).getByTestId("bom-csv"));
    fireEvent.click(within(exportBar).getByTestId("bom-pdf"));
    await waitFor(() => expect(files.saved).toHaveLength(2), SLOW);
    fireEvent.click(within(exportBar).getByTestId("bom-xlsx"));
    await waitFor(() => expect(files.saved).toHaveLength(3), SLOW);
    expect(files.saved).toEqual([
      expect.stringMatching(/^lkup-bom-A-0001-\d{4}-\d{2}-\d{2}\.csv$/),
      expect.stringMatching(/^lkup-bom-A-0001-\d{4}-\d{2}-\d{2}\.pdf$/),
      expect.stringMatching(/^lkup-bom-A-0001-\d{4}-\d{2}-\d{2}\.xlsx$/),
    ]);
    const [pdf, xlsx] = sent as [(typeof sent)[number], (typeof sent)[number]];
    // the printed columns; the last row says Total under the line cost: 2 × 12.50 + 2.5 × 3.20
    expect(pdf.columns.map((c) => c.label)).toEqual([
      "Code",
      "Part",
      "Quantity",
      "Stock",
      "Unit cost",
      "Line cost",
      "Note",
    ]);
    expect(pdf.rows).toHaveLength(3);
    expect(pdf.rows.at(-1)).toEqual(["", "Total", "", "", "", "$33.00", ""]);
    // the Excel file is the CSV's table: the lines only, no row to sum twice
    expect(xlsx.rows).toHaveLength(2);
  });

  it("a part without a unit cost marks the Total as partial, as the section does", () => {
    const words = { total: "Total", uncounted: "A part without a unit cost is not counted." };
    const columns = bomColumns(
      {
        code: "Code",
        part: "Part",
        qty: "Quantity",
        unit: "Unit",
        stock: "Stock",
        unitCost: "Unit cost",
        lineCost: "Line cost",
        note: "Note",
      },
      "en-US",
      "USD",
    );
    expect(bomTotalRow(columns, { cost: 42, incomplete: true }, words, "en-US", "USD")).toEqual([
      "",
      "Total",
      "",
      "",
      "",
      "$42.00+",
      words.uncounted,
    ]);
    expect(bomFileName(null, "2026-10-02", "pdf")).toBe("lkup-bom-machine-2026-10-02.pdf");
    expect(bomFileName("A 01/2", "2026-10-02", "xlsx")).toBe("lkup-bom-A-01-2-2026-10-02.xlsx");
  });
});

describe("Use the BOM… on a work order (contracts §80.3)", { timeout: 60_000 }, () => {
  it("every line ticked with its quantity, the short one flagged; Use writes the ticked lines in one writeMany, each as a single Use a part would", async () => {
    const rig = await createRig(8030, { role: "technician", systemWrites: true });
    const p = await plant(rig);
    const wo = await seedWorkOrder(rig, {
      title: "Filler overhaul",
      asset_id: p.machine,
      assignee_id: rig.person.actor_id,
    });
    render(<rig.App path={`/work-orders/${wo}`}>{ROUTES}</rig.App>);
    const section = await screen.findByTestId("wo-parts", {}, SLOW);

    // first a single Use a part… of 2 bearings: the op it writes is the reference
    const single = vi.spyOn(PersistentClientNode.prototype, "localWrite");
    fireEvent.click(await within(section).findByTestId("wo-parts-use", {}, SLOW));
    const sheet = within(section).getByTestId("use-part-sheet");
    const pick = within(sheet)
      .getAllByTestId("use-part-pick")
      .find((li) => li.getAttribute("data-part") === p.bearing) as HTMLElement;
    fireEvent.click(within(pick).getByRole("button", { name: "Use" }));
    const form = within(section).getByTestId("use-part-form");
    fireEvent.change(within(form).getByTestId("use-part-qty"), { target: { value: "2" } });
    fireEvent.click(within(form).getByTestId("use-part-confirm"));
    await waitFor(() => expect(single).toHaveBeenCalledTimes(1));
    const reference = single.mock.calls[0]?.[0] as LocalWrite;
    single.mockRestore();

    // Use the BOM…: both lines ticked with the BOM's quantities; the bearing is short now
    fireEvent.click(await within(section).findByTestId("wo-parts-use-bom", {}, SLOW));
    const bomSheet = within(section).getByTestId("use-bom-sheet");
    const rows = within(bomSheet).getAllByTestId("use-bom-line");
    expect(rows.map((li) => li.getAttribute("data-part"))).toEqual([p.bearing, p.hose]);
    const [bearing, hose] = rows as [HTMLElement, HTMLElement];
    expect((within(bearing).getByTestId("use-bom-qty") as HTMLInputElement).value).toBe("2");
    expect((within(hose).getByTestId("use-bom-qty") as HTMLInputElement).value).toBe("2.5");
    expect(bearing.getAttribute("data-short")).toBe("true"); // −1 after the single use
    expect(hose.getAttribute("data-short")).toBe("false");
    expect(within(bomSheet).getByTestId("use-bom-warning")).toBeTruthy();
    expect(within(bomSheet).getByTestId("use-bom-confirm").textContent).toBe("Use 2 lines");
    // a fraction of pieces is refused on its line; untick nothing yet
    fireEvent.change(within(bearing).getByTestId("use-bom-qty"), { target: { value: "0.5" } });
    fireEvent.click(within(bomSheet).getByTestId("use-bom-confirm"));
    expect((await within(bearing).findByRole("alert")).textContent).toBe(
      "Whole numbers only for pc.",
    );
    // untick the hose, take 2 bearings
    fireEvent.change(within(bearing).getByTestId("use-bom-qty"), { target: { value: "2" } });
    fireEvent.click(within(hose).getByTestId("use-bom-tick"));
    expect(within(bomSheet).getByTestId("use-bom-confirm").textContent).toBe("Use 1 line");
    fireEvent.click(within(hose).getByTestId("use-bom-tick"));
    fireEvent.change(within(hose).getByTestId("use-bom-qty"), { target: { value: "1,5" } });
    const many = vi.spyOn(PersistentClientNode.prototype, "localWriteMany");
    fireEvent.click(within(bomSheet).getByTestId("use-bom-confirm"));
    await waitFor(() => expect(many).toHaveBeenCalledTimes(1));
    const inputs = many.mock.calls[0]?.[0] as LocalWrite[];
    expect(inputs.map((i) => `${i.entity}/${i.kind}`)).toEqual([
      "inventory_movement/append",
      "inventory_movement/append",
    ]);
    // the bearing's movement is exactly the single Use a part's
    expect(inputs[0]).toEqual(reference);
    expect(inputs[1]?.payload).toEqual({
      site_id: SITE_1,
      part_id: p.hose,
      storeroom_id: p.room,
      delta: -1.5,
      reason: "consumption",
      work_order_id: wo,
      unit_cost_at: 3.2,
    });
    await waitFor(() => expect(within(section).queryByTestId("use-bom-sheet")).toBeNull());
    await serverHas(
      () =>
        [...rig.authority.store.scan("inventory_movement")].filter(
          (m) => m.cls === "row" && m.fields.reason === "consumption",
        ).length === 3,
    );
    await waitFor(() => expect(within(section).getAllByTestId("wo-parts-line")).toHaveLength(3));
  });

  it("no BOM lines on the machine: no Use the BOM…", async () => {
    const rig = await createRig(8031, { role: "technician", systemWrites: true });
    const p = await plant(rig);
    const other = rig.stand.system.newId();
    await seed(rig, [
      rig.stand.system.op("asset", other, "create", { site_id: SITE_1, name: "Oven", code: "A-9" }),
    ]);
    const wo = await seedWorkOrder(rig, { title: "Oven check", asset_id: other });
    render(<rig.App path={`/work-orders/${wo}`}>{ROUTES}</rig.App>);
    const section = await screen.findByTestId("wo-parts", {}, SLOW);
    expect(await within(section).findByTestId("wo-parts-use", {}, SLOW)).toBeTruthy();
    expect(within(section).queryByTestId("wo-parts-use-bom")).toBeNull();
    expect(p.machine).not.toBe(other);
  });

  it("property: the BOM's movements equal N single «Use a part» writes, in the lines' order", () => {
    fc.assert(
      fc.property(
        fc.array(
          fc.record({
            id: fc.stringMatching(/^[0-9A-Z]{26}$/),
            unit_cost: fc.option(
              fc.integer({ min: 0, max: 99_999 }).map((c) => c / 100),
              {
                nil: null,
              },
            ),
            qty: fc.oneof(
              fc.integer({ min: 1, max: 50 }),
              fc.double({ min: 0.001, max: 99, noNaN: true }),
            ),
          }),
          { maxLength: 12 },
        ),
        (lines) => {
          const where = { site_id: SITE_1, storeroom_id: "ROOM", work_order_id: "WO" };
          const picks = lines.map((l) => ({
            part: { id: l.id, unit_cost: l.unit_cost },
            qty: l.qty,
          }));
          const writes = bomUseWrites(picks, where);
          expect(writes).toEqual(
            picks.map((pk) => consumptionWrite({ part: pk.part, qty: pk.qty, ...where })),
          );
          // and that is §36's movement, field for field
          expect(writes).toEqual(
            picks.map((pk) =>
              movementWrite({
                site_id: SITE_1,
                part_id: pk.part.id,
                storeroom_id: "ROOM",
                delta: -pk.qty,
                reason: "consumption",
                work_order_id: "WO",
                unit_cost_at: pk.part.unit_cost,
              }),
            ),
          );
        },
      ),
    );
  });
});
