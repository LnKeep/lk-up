// Several storerooms per site on the web (contracts §100): Settings → Storerooms adds one below the
// default (the default never changes), refuses a taken code and the removal of the default or of a
// storeroom with stock, removes an empty one; the part page's Stock by storeroom, Transfer… as one
// `writeMany` of the out half and the in half, the act-storeroom select of Receive…, a storeroom's
// own limits with its lamp and Reorder; Use a part… from a chosen storeroom; the parts list
// narrowed to one storeroom; Reports → Stock value and its CSV. Against the in-process authority
// on the real matrix and invariants.

import { PersistentClientNode } from "@lkup/db-client";
import { defaultStoreroomOf, type StockByPart, valueByStoreroom } from "@lkup/schema";
import { type LocalWrite, testkit } from "@lkup/sync";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import fc from "fast-check";
import { Route, Routes } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { activateLocale } from "../i18n.ts";
import { clearSessionToken } from "../lib/session.ts";
import { stockValueTable, stockValueTotals } from "../lib/storerooms.ts";
import { PartDetailPage } from "../pages/PartDetailPage.tsx";
import { PartsPage } from "../pages/PartsPage.tsx";
import { ReportsPage } from "../pages/ReportsPage.tsx";
import { StoreroomsPage } from "../pages/settings/StoreroomsPage.tsx";
import { WorkOrderDetailPage } from "../pages/WorkOrderDetailPage.tsx";
import { createRig, type Rig, SITE_1, seedWorkOrder } from "./sync-rig.tsx";

const INSTANCE = "01J9Z3M4Q8R2T6V0W5X7Y9ZHNT";
const SLOW = { timeout: 10_000 };

const ROUTES = (
  <Routes>
    <Route path="/parts" element={<PartsPage />} />
    <Route path="/parts/:id" element={<PartDetailPage />} />
    <Route path="/work-orders/:id" element={<WorkOrderDetailPage />} />
    <Route path="/settings/storerooms" element={<StoreroomsPage />} />
    <Route path="/reports" element={<ReportsPage />} />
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

function rooms(rig: Rig) {
  return [...rig.authority.store.scan("storeroom")]
    .filter((r) => r.cls === "editable" && r.fields.deleted_at == null)
    .map((r) => ({
      id: r.entity_id,
      site_id: String(r.fields.site_id),
      name: String(r.fields.name),
      code: String(r.fields.code),
    }));
}

/** Σ live delta per storeroom of a part on the authority. */
function roomStock(rig: Rig, partId: string): Record<string, number> {
  const out: Record<string, number> = {};
  for (const m of rig.authority.store.scan("inventory_movement")) {
    if (m.cls !== "row" || m.retracted_by !== null || m.fields.retracts != null) continue;
    if (m.fields.part_id !== partId) continue;
    const room = String(m.fields.storeroom_id);
    out[room] = (out[room] ?? 0) + Number(m.fields.delta);
  }
  return out;
}

interface Plant {
  main: string;
  part: string;
}

/** The site's default storeroom (the server's), a second one below it, a part with 10 in main. */
async function plant(rig: Rig): Promise<Plant> {
  const { system } = rig.stand;
  const main = system.newId();
  const part = system.newId();
  await seed(rig, [
    system.op("storeroom", main, "create", { site_id: SITE_1, name: "Storeroom", code: "MAIN" }),
    system.op("part", part, "create", {
      site_id: SITE_1,
      name: "Bearing 6204",
      code: "P-0042",
      unit: "pc",
      unit_cost: 2.5,
      min_qty: 4,
    }),
  ]);
  await seed(rig, [
    system.op("inventory_movement", system.newId(), "append", {
      site_id: SITE_1,
      part_id: part,
      storeroom_id: main,
      delta: 10,
      reason: "receipt",
    }),
  ]);
  return { main, part };
}

beforeEach(async () => {
  await activateLocale("en");
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url.endsWith("/api/health")) {
      return new Response(
        JSON.stringify({
          version: "0.16.0",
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
  cleanup();
  vi.restoreAllMocks();
  clearSessionToken();
});

/** Adds a storeroom through Settings → Storerooms; returns its id. */
async function addRoom(rig: Rig, name: string, code: string): Promise<string> {
  const before = new Set(rooms(rig).map((r) => r.id));
  const page = await screen.findByTestId("storerooms-page", {}, SLOW);
  fireEvent.click(await within(page).findByTestId("storeroom-add", {}, SLOW));
  const form = within(page).getByTestId("storeroom-form");
  fireEvent.change(within(form).getByTestId("storeroom-name"), { target: { value: name } });
  fireEvent.change(within(form).getByTestId("storeroom-code"), { target: { value: code } });
  fireEvent.click(within(form).getByTestId("storeroom-save"));
  await serverHas(() => rooms(rig).some((r) => !before.has(r.id)));
  const added = rooms(rig).find((r) => !before.has(r.id));
  if (!added) throw new Error("no storeroom added");
  return added.id;
}

describe("storerooms (contracts §100)", { timeout: 60_000 }, () => {
  it("Settings → Storerooms: adds below the default, refuses a taken code, keeps the default and one with stock, removes an empty one", async () => {
    const rig = await createRig(10001, { role: "manager", systemWrites: true });
    const p = await plant(rig);
    render(<rig.App path="/settings/storerooms">{ROUTES}</rig.App>);
    const page = await screen.findByTestId("storerooms-page", {}, SLOW);
    // a taken code is refused on the device
    fireEvent.click(await within(page).findByTestId("storeroom-add", {}, SLOW));
    const form = within(page).getByTestId("storeroom-form");
    fireEvent.change(within(form).getByTestId("storeroom-name"), { target: { value: "Crib" } });
    fireEvent.change(within(form).getByTestId("storeroom-code"), { target: { value: " main " } });
    fireEvent.click(within(form).getByTestId("storeroom-save"));
    expect(form.textContent).toContain("Another storeroom of this site has this code.");
    fireEvent.click(within(form).getByRole("button", { name: "Cancel" }));

    const crib = await addRoom(rig, "Line 2 crib", "L2");
    const van = await addRoom(rig, "Van", "");
    // both sort below the server's, which stays the default
    expect(defaultStoreroomOf(rooms(rig), SITE_1)?.id).toBe(p.main);
    expect(crib < p.main && van < p.main).toBe(true);
    // the code from the name when none is typed
    expect(rooms(rig).find((r) => r.id === van)?.code).toBe("VAN");
    await waitFor(() =>
      expect(
        within(page)
          .getAllByTestId("storeroom-row")
          .map((r) => r.textContent),
      ).toEqual([expect.stringContaining("Storeroom"), "Line 2 crib", "Van"]),
    );
    expect(within(page).getAllByTestId("storeroom-default")).toHaveLength(1);
    // the default: Remove says why and offers nothing
    const rowOf = (id: string) =>
      within(page)
        .getAllByTestId("storeroom-row")
        .find((r) => r.getAttribute("data-room") === id)
        ?.closest("tr") as HTMLElement;
    fireEvent.click(within(rowOf(p.main)).getByTestId("storeroom-remove"));
    const dialog = await screen.findByTestId("storeroom-remove-dialog");
    expect(within(dialog).getByTestId("storeroom-remove-why").textContent).toBe(
      "The default storeroom stays: old phones and the server use it.",
    );
    expect(within(dialog).queryByRole("button", { name: "Remove" })).toBeNull();
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    // an empty one goes
    fireEvent.click(within(rowOf(van)).getByTestId("storeroom-remove"));
    const dialog2 = await screen.findByTestId("storeroom-remove-dialog");
    fireEvent.click(within(dialog2).getByRole("button", { name: "Remove" }));
    await serverHas(() => !rooms(rig).some((r) => r.id === van));
    // the value column: 10 × 2.50 in the default
    expect(within(rowOf(p.main)).getByTestId("storeroom-value").textContent).toContain("25.00");
  });

  it("the part page: Transfer… is one writeMany of two halves; Stock by storeroom, the act storeroom, a storeroom's own limits", async () => {
    const rig = await createRig(10002, { role: "manager", systemWrites: true });
    const p = await plant(rig);
    render(<rig.App path="/settings/storerooms">{ROUTES}</rig.App>);
    const crib = await addRoom(rig, "Line 2 crib", "L2");
    cleanup();
    render(<rig.App path={`/parts/${p.part}`}>{ROUTES}</rig.App>);
    const section = await screen.findByTestId("part-rooms", {}, SLOW);
    const lines = () =>
      within(section)
        .getAllByTestId("part-room")
        .map((li) => [
          li.getAttribute("data-room"),
          within(li).getByTestId("part-room-qty").getAttribute("data-qty"),
        ]);
    await waitFor(() =>
      expect(lines()).toEqual([
        [p.main, "10"],
        [crib, "0"],
      ]),
    );
    // Transfer 3 to the crib: more than the source holds is refused first
    fireEvent.click(within(section).getByTestId("part-transfer"));
    const sheet = within(section).getByTestId("transfer-sheet");
    expect((within(sheet).getByTestId("transfer-from") as HTMLSelectElement).value).toBe(p.main);
    expect((within(sheet).getByTestId("transfer-to") as HTMLSelectElement).value).toBe(crib);
    fireEvent.change(within(sheet).getByLabelText(/^Quantity/), { target: { value: "11" } });
    fireEvent.click(within(sheet).getByRole("button", { name: "Transfer" }));
    expect(sheet.textContent).toContain("Only 10 pc in that storeroom.");
    const many = vi.spyOn(PersistentClientNode.prototype, "localWriteMany");
    fireEvent.change(within(sheet).getByLabelText(/^Quantity/), { target: { value: "3" } });
    fireEvent.click(within(sheet).getByRole("button", { name: "Transfer" }));
    await waitFor(() => expect(many).toHaveBeenCalledTimes(1), SLOW);
    const ops = many.mock.calls[0]?.[0] as LocalWrite[];
    expect(ops.map((o) => [o.payload.storeroom_id, o.payload.delta, o.payload.reason])).toEqual([
      [p.main, -3, "transfer"],
      [crib, 3, "transfer"],
    ]);
    expect(ops[0]?.payload.transfer_id).toBe(ops[1]?.payload.transfer_id);
    await serverHas(() => roomStock(rig, p.part)[crib] === 3);
    expect(roomStock(rig, p.part)).toEqual({ [p.main]: 7, [crib]: 3 });
    await waitFor(() =>
      expect(lines()).toEqual([
        [p.main, "7"],
        [crib, "3"],
      ]),
    );
    expect(within(section).getByTestId("part-rooms-total").textContent).toContain("10 pc");
    // the site total is unchanged: the head's stock still 10
    expect(screen.getAllByTestId("part-stock")[0]?.textContent).toContain("10 pc");

    // Receive… into the crib through the act-storeroom select
    fireEvent.change(screen.getByTestId("part-act-room"), { target: { value: crib } });
    fireEvent.click(screen.getByTestId("part-receive"));
    const receive = screen.getByTestId("receive-sheet");
    fireEvent.change(within(receive).getByLabelText(/^Quantity/), { target: { value: "2" } });
    fireEvent.click(within(receive).getByRole("button", { name: "Receive" }));
    await serverHas(() => roomStock(rig, p.part)[crib] === 5);

    // the crib's own limits: min 6, max 12 → its lamp red and Reorder 7
    const cribLine = () =>
      within(section)
        .getAllByTestId("part-room")
        .find((li) => li.getAttribute("data-room") === crib) as HTMLElement;
    fireEvent.click(within(cribLine()).getByTestId("part-room-limits"));
    const limits = within(cribLine()).getByTestId("room-limits-sheet");
    fireEvent.change(within(limits).getByLabelText(/^Minimum/), { target: { value: "6" } });
    fireEvent.change(within(limits).getByLabelText(/^Maximum/), { target: { value: "5" } });
    fireEvent.click(within(limits).getByRole("button", { name: "Save" }));
    expect(limits.textContent).toContain("The maximum is below the minimum.");
    fireEvent.change(within(limits).getByLabelText(/^Maximum/), { target: { value: "12" } });
    fireEvent.click(within(limits).getByRole("button", { name: "Save" }));
    await serverHas(() =>
      [...rig.authority.store.scan("part_storeroom_limits")].some(
        (r) => r.fields.storeroom_id === crib && r.fields.min_qty === 6,
      ),
    );
    await waitFor(() =>
      expect(within(cribLine()).getByTestId("part-room-reorder").textContent).toBe("Reorder 7 pc"),
    );
    expect(within(cribLine()).getByTestId("part-stock").getAttribute("data-level")).toBe("stop");
    // the movements name their storeroom now
    expect(screen.getAllByTestId("movement-room").length).toBeGreaterThan(0);
  });

  it("Use a part… takes from the chosen storeroom; the parts list narrows to one storeroom; Stock value and its CSV", async () => {
    const rig = await createRig(10003, { role: "manager", systemWrites: true });
    const p = await plant(rig);
    render(<rig.App path="/settings/storerooms">{ROUTES}</rig.App>);
    const crib = await addRoom(rig, "Line 2 crib", "L2");
    // 4 to the crib, as a manager does it on the part page
    const id = "01K6TRANSFER0000000000000A";
    await seed(rig, [
      rig.stand.system.op("inventory_movement", rig.stand.system.newId(), "append", {
        site_id: SITE_1,
        part_id: p.part,
        storeroom_id: p.main,
        delta: -4,
        reason: "transfer",
        transfer_id: id,
      }),
    ]);
    await seed(rig, [
      rig.stand.system.op("inventory_movement", rig.stand.system.newId(), "append", {
        site_id: SITE_1,
        part_id: p.part,
        storeroom_id: crib,
        delta: 4,
        reason: "transfer",
        transfer_id: id,
      }),
    ]);
    cleanup();
    const wo = await seedWorkOrder(rig, { title: "Line 2 gearbox" });
    render(<rig.App path={`/work-orders/${wo}`}>{ROUTES}</rig.App>);
    const used = await screen.findByTestId("wo-parts", {}, SLOW);
    fireEvent.click(await within(used).findByTestId("wo-parts-use", {}, SLOW));
    fireEvent.change(within(used).getByTestId("use-part-search"), { target: { value: "6204" } });
    const pick = within(within(used).getByTestId("use-part-matches")).getAllByTestId(
      "use-part-pick",
    )[0] as HTMLElement;
    fireEvent.click(within(pick).getByRole("button", { name: "Use" }));
    const form = within(used).getByTestId("use-part-form");
    const select = within(form).getByTestId("use-part-room") as HTMLSelectElement;
    expect(select.value).toBe(p.main);
    expect([...select.options].map((o) => o.text)).toEqual([
      "Storeroom (MAIN) — default",
      "Line 2 crib (L2)",
    ]);
    fireEvent.change(select, { target: { value: crib } });
    expect(form.textContent).toContain("Stock now 4 pc");
    fireEvent.click(within(form).getByTestId("use-part-confirm"));
    await serverHas(() => roomStock(rig, p.part)[crib] === 3);
    expect(roomStock(rig, p.part)).toEqual({ [p.main]: 6, [crib]: 3 });
    cleanup();

    // the parts list at the site, then narrowed to the crib
    render(<rig.App path={`/parts?site=${SITE_1}`}>{ROUTES}</rig.App>);
    const roomFilter = (await screen.findByTestId("parts-room", {}, SLOW)) as HTMLSelectElement;
    const stockCell = () => screen.getAllByTestId("part-stock")[0]?.textContent ?? "";
    await waitFor(() => expect(stockCell()).toContain("9 pc"));
    fireEvent.change(roomFilter, { target: { value: crib } });
    await waitFor(() => expect(stockCell()).toContain("3 pc"));
    cleanup();

    // Contracts §186.4: below 900 px the Storeroom select is in the Filter sheet, not above the bar
    (globalThis as { matchMedia?: unknown }).matchMedia = (query: string) => ({
      matches: query.includes("max-width"),
      media: query,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    });
    render(<rig.App path={`/parts?site=${SITE_1}`}>{ROUTES}</rig.App>);
    fireEvent.click(await screen.findByTestId("filter-button", {}, SLOW));
    expect(screen.getAllByTestId("parts-room")).toHaveLength(1);
    expect(
      within(screen.getByRole("dialog", { name: "Filters" })).getByTestId("parts-room"),
    ).toBeTruthy();
    (globalThis as { matchMedia?: unknown }).matchMedia = undefined;
    cleanup();

    // Reports → Stock value: a line per storeroom and the total, the CSV
    const saved: Array<{ name: string; blob: Blob }> = [];
    const blobs = new Map<string, Blob>();
    URL.createObjectURL = vi.fn((blob: Blob) => {
      const href = `blob:value-${blobs.size}`;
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
    render(<rig.App path="/reports">{ROUTES}</rig.App>);
    const block = await screen.findByTestId("report-stock-value", {}, SLOW);
    const rows = () =>
      within(block)
        .getAllByRole("row")
        .slice(1)
        .map((r) => [...r.querySelectorAll("td")].map((td) => td.textContent));
    await waitFor(() => expect(rows()).toHaveLength(3));
    expect(rows()[0]?.slice(1)).toEqual(["Storeroom (MAIN)", "1", "0", "15.00"]);
    expect(rows()[1]?.slice(1)).toEqual(["Line 2 crib (L2)", "1", "0", "7.50"]);
    // one part in two storerooms: each line counts it, the total counts it once (contracts §113.3)
    expect(rows()[2]?.slice(2)).toEqual(["1", "0", "22.50"]);
    expect(within(block).getByTestId("report-note").textContent).toBe(
      "Based on 1 part with stock on hand.",
    );
    fireEvent.click(within(block).getByRole("button", { name: "Export as CSV" }));
    await waitFor(() => expect(saved).toHaveLength(1));
    expect(saved[0]?.name).toMatch(/^lkup-report-stock-value-\d{4}-\d\d-\d\d\.csv$/);
    const text = new TextDecoder().decode(
      new Uint8Array(await (saved[0] as { blob: Blob }).blob.arrayBuffer()).subarray(3),
    );
    const lines = text.split("\r\n");
    expect(lines[0]).toBe("Site,Storeroom,Parts in stock,Without a cost,Value");
    expect(lines[3]).toBe("Total,,1,0,22.50");
  });

  it("stockValueTable: a removed storeroom is marked, money to the cent, a total line of the given totals", () => {
    const table = stockValueTable(
      [
        {
          storeroom_id: "a",
          site_id: "s",
          name: "Main",
          code: "MAIN",
          deleted: false,
          default: true,
          parts_in_stock: 2,
          without_cost: 1,
          value: 10.1,
        },
        {
          storeroom_id: "b",
          site_id: "s",
          name: "Old crib",
          code: "OC",
          deleted: true,
          default: false,
          parts_in_stock: 1,
          without_cost: 0,
          value: 0.2,
        },
      ],
      () => "Plant",
      {
        site: "Site",
        storeroom: "Storeroom",
        parts: "Parts",
        withoutCost: "No cost",
        value: "Value",
        total: "Total",
        removed: "removed",
      },
      // one of the parts is in both storerooms: two distinct parts, not three
      { parts_in_stock: 2, without_cost: 1 },
    );
    expect(table.rows).toEqual([
      ["Plant", "Main (MAIN)", "2", "1", "10.10"],
      ["Plant", "Old crib (OC) · removed", "1", "0", "0.20"],
      ["Total", "", "2", "1", "10.30"],
    ]);
  });
});

describe("Stock value counts a part once (contracts §113.3)", () => {
  const parts = [
    { id: "p", unit_cost: 2.5 },
    { id: "q", unit_cost: null },
    { id: "r", unit_cost: 1 },
  ];
  const stockOf = (rows: Array<[string, string, number]>): StockByPart => {
    const out: StockByPart = new Map();
    for (const [part, room, qty] of rows) {
      const byRoom = out.get(part) ?? new Map<string, number>();
      byRoom.set(room, qty);
      out.set(part, byRoom);
    }
    return out;
  };

  it("a part held in several storerooms is one part; stock at or below zero is not held; without-cost parts count once too", () => {
    const stock = stockOf([
      ["p", "main", 6],
      ["p", "crib", 3],
      ["q", "main", 5],
      ["q", "crib", 2],
      ["r", "main", 0],
      ["r", "crib", -2],
    ]);
    const rooms = ["main", "crib"];
    const lines = valueByStoreroom(parts, stock, rooms);
    // the lines keep their own counts: main has p and q, the crib p and q
    expect(lines.get("main")).toMatchObject({ parts_in_stock: 2, without_cost: 1 });
    expect(lines.get("crib")).toMatchObject({ parts_in_stock: 2, without_cost: 1 });
    expect(stockValueTotals(parts, stock, rooms)).toEqual({ parts_in_stock: 2, without_cost: 1 });
    // narrowed to one storeroom it is that storeroom's own count
    expect(stockValueTotals(parts, stock, ["crib"])).toEqual({
      parts_in_stock: 2,
      without_cost: 1,
    });
    expect(stockValueTotals(parts, stock, [])).toEqual({ parts_in_stock: 0, without_cost: 0 });
  });

  it("property: the total is the number of distinct parts held anywhere, between the largest line and the sum of the lines, and the sum when no part is in two rooms", () => {
    const ROOMS = ["a", "b", "c"];
    const arbStock = fc.array(
      fc.record({
        cost: fc.option(fc.double({ min: 0, max: 50, noNaN: true }), { nil: null }),
        qty: fc.tuple(
          ...ROOMS.map(() => fc.option(fc.integer({ min: -3, max: 6 }), { nil: null })),
        ),
      }),
      { maxLength: 12 },
    );
    fc.assert(
      fc.property(arbStock, fc.subarray(ROOMS), (specs, chosen) => {
        const items = specs.map((x, i) => ({ id: `p${i}`, unit_cost: x.cost }));
        const stock: StockByPart = new Map();
        specs.forEach((x, i) => {
          const byRoom = new Map<string, number>();
          x.qty.forEach((q, r) => {
            if (q !== null) byRoom.set(ROOMS[r] as string, q);
          });
          stock.set(`p${i}`, byRoom);
        });
        const lines = [...valueByStoreroom(items, stock, chosen).values()];
        const total = stockValueTotals(items, stock, chosen);
        const heldIn = (id: string) =>
          chosen.filter((room) => (stock.get(id)?.get(room) ?? 0) > 0).length;
        const distinct = items.filter((p) => heldIn(p.id) > 0).length;
        const noCost = items.filter((p) => heldIn(p.id) > 0 && p.unit_cost === null).length;
        expect(total).toEqual({ parts_in_stock: distinct, without_cost: noCost });
        const sum = lines.reduce((n, l) => n + l.parts_in_stock, 0);
        expect(total.parts_in_stock).toBeLessThanOrEqual(sum);
        expect(total.parts_in_stock).toBeGreaterThanOrEqual(
          Math.max(0, ...lines.map((l) => l.parts_in_stock)),
        );
        if (items.every((p) => heldIn(p.id) <= 1)) expect(total.parts_in_stock).toBe(sum);
      }),
    );
  });
});
