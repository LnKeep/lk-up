// Purchase orders in the app (contracts §103), against the in-process authority on the real
// matrix: a manager starts a draft for a vendor, adds a line (the price from the part's own cost,
// the part naming that vendor) and the parts to reorder (the vendor's offer and its minimum
// order), submits over the site's threshold (a request and `submitted`, one writeMany), approves
// (the fact with the total, `approved`), marks it sent, receives a part of one line (one writeMany
// of the receipt and `partly_received`), then the rest with one line over — refused until «Receive
// more than ordered» is ticked — and the order is `received`; the invoice with its difference; the
// list's filter «Drafted by the server». A technician drafts and submits below the threshold
// (straight to `approved`) and never sees Approve, Mark sent or Receive….

import { PersistentClientNode } from "@lkup/db-client";
import { type LocalWrite, testkit } from "@lkup/sync";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { Route, Routes } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { activateLocale } from "../i18n.ts";
import { poReceiveWrites, purchasingData, spendOf, spendTable } from "../lib/purchasing.ts";
import { clearSessionToken } from "../lib/session.ts";
import { PurchaseOrderPage } from "../pages/PurchaseOrderPage.tsx";
import { PurchaseOrdersPage } from "../pages/PurchaseOrdersPage.tsx";
import { createRig, type Rig, SITE_1 } from "./sync-rig.tsx";

const SLOW = { timeout: 10_000 };

const ROUTES = (
  <Routes>
    <Route path="/purchase-orders" element={<PurchaseOrdersPage />} />
    <Route path="/purchase-orders/:id" element={<PurchaseOrderPage />} />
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

function live(rig: Rig, entity: string) {
  return [...rig.authority.store.scan(entity)].filter(
    (r) => r.cls === "editable" && r.fields.deleted_at == null,
  );
}

function rows(rig: Rig, entity: string) {
  return [...rig.authority.store.scan(entity)].filter(
    (r) => r.cls === "row" && r.retracted_by === null && r.fields.retracts == null,
  );
}

interface Plant {
  room: string;
  vendor: string;
  belt: string;
  bearing: string;
}

/** A storeroom, a vendor, a belt naming it (cost 2.5) and a bearing with its offer (1.9, min 25). */
async function plant(rig: Rig, threshold: number | null): Promise<Plant> {
  const { system } = rig.stand;
  const room = system.newId();
  const vendor = system.newId();
  const belt = system.newId();
  const bearing = system.newId();
  await seed(rig, [
    system.op("storeroom", room, "create", { site_id: SITE_1, name: "Storeroom", code: "MAIN" }),
    system.op("vendor", vendor, "create", { site_id: SITE_1, name: "Valley Supply" }),
  ]);
  await seed(rig, [
    system.op("part", belt, "create", {
      site_id: SITE_1,
      name: "V-belt A42",
      code: "P-0001",
      unit: "pc",
      unit_cost: 2.5,
      min_qty: 2,
      vendor_id: vendor,
    }),
    system.op("part", bearing, "create", {
      site_id: SITE_1,
      name: "Bearing 6204",
      code: "P-0002",
      unit: "pc",
      min_qty: 5,
      max_qty: 10,
    }),
  ]);
  await seed(rig, [
    system.op("vendor_part", system.newId(), "create", {
      site_id: SITE_1,
      part_id: bearing,
      vendor_id: vendor,
      unit_price: 1.9,
      vendor_part_no: "VS-6204",
      min_order_qty: 25,
      preferred: true,
    }),
    ...(threshold === null
      ? []
      : [
          system.op("org", testkit.ORG_ID, "update", {
            settings: { purchasing: { [SITE_1]: { approval_over: threshold } } },
          }),
        ]),
  ]);
  return { room, vendor, belt, bearing };
}

beforeEach(async () => {
  await activateLocale("en");
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  clearSessionToken();
});

describe("purchase orders (contracts §103)", { timeout: 90_000 }, () => {
  it("a manager: draft, lines, Submit over the threshold, Approve, sent, partial and full receipt, the invoice", async () => {
    const rig = await createRig(10301, { role: "manager", systemWrites: true });
    const p = await plant(rig, 50);
    render(<rig.App path="/purchase-orders">{ROUTES}</rig.App>);
    fireEvent.click(await screen.findByTestId("po-new", {}, SLOW));
    const form = await screen.findByTestId("po-new-form");
    expect((within(form).getByTestId("po-new-vendor") as HTMLSelectElement).value).toBe(p.vendor);
    fireEvent.click(within(form).getByTestId("po-new-save"));
    await screen.findByTestId("po-page", {}, SLOW);
    await serverHas(() => live(rig, "purchase_order").length === 1);
    const poId = live(rig, "purchase_order")[0]?.entity_id as string;

    // a line: the belt, its price from the part's own cost (it names the vendor)
    fireEvent.click(await screen.findByTestId("po-add-line", {}, SLOW));
    const lineForm = await screen.findByTestId("po-line-form");
    fireEvent.change(within(lineForm).getByTestId("po-line-part-select"), {
      target: { value: p.belt },
    });
    expect((within(lineForm).getByTestId("po-line-price") as HTMLInputElement).value).toBe("2.5");
    fireEvent.change(within(lineForm).getByTestId("po-line-qty-input"), {
      target: { value: "1.5" },
    });
    fireEvent.click(within(lineForm).getByTestId("po-line-save"));
    expect(await within(lineForm).findByText("Whole numbers only for pc.")).toBeTruthy();
    fireEvent.change(within(lineForm).getByTestId("po-line-qty-input"), {
      target: { value: "10" },
    });
    fireEvent.click(within(lineForm).getByTestId("po-line-save"));
    await serverHas(() => live(rig, "purchase_order_line").length === 1);
    // the parts to reorder from this vendor: the bearing (0 ≤ 5 → 10, raised to 25 by the offer)
    fireEvent.click(await screen.findByTestId("po-add-reorder", {}, SLOW));
    await serverHas(() => live(rig, "purchase_order_line").length === 2);
    const lines = live(rig, "purchase_order_line").map((l) => l.fields);
    expect(
      lines.map((l) => [l.part_id, l.qty, l.unit_price, l.vendor_part_no ?? null]).sort(),
    ).toEqual(
      [
        [p.belt, 10, 2.5, null],
        [p.bearing, 25, 1.9, "VS-6204"],
      ].sort(),
    );
    // total 25 + 47.50 = 72.50 over 50: Submit asks
    await waitFor(
      () => expect(screen.getByTestId("po-needs-approval").dataset.needs).toBe("yes"),
      SLOW,
    );
    const many = vi.spyOn(PersistentClientNode.prototype, "localWriteMany");
    fireEvent.click(screen.getByTestId("po-submit"));
    await waitFor(() => expect(many).toHaveBeenCalledTimes(1), SLOW);
    expect(((many.mock.calls[0]?.[0] ?? []) as LocalWrite[]).map((w) => w.entity)).toEqual([
      "po_approval",
      "purchase_order",
    ]);
    await serverHas(() => live(rig, "purchase_order")[0]?.fields.status === "submitted");
    fireEvent.click(await screen.findByTestId("po-approve", {}, SLOW));
    await serverHas(() => live(rig, "purchase_order")[0]?.fields.status === "approved");
    expect(
      rows(rig, "po_approval").map((r) => [r.fields.decision, r.fields.amount ?? null]),
    ).toEqual([
      ["requested", null],
      ["approved", 72.5],
    ]);
    fireEvent.click(await screen.findByTestId("po-mark-sent", {}, SLOW));
    await serverHas(() => live(rig, "purchase_order")[0]?.fields.status === "sent");
    expect(typeof live(rig, "purchase_order")[0]?.fields.sent_at).toBe("number");

    // receive 4 of the 10 belts, none of the bearings: one writeMany, partly received
    many.mockClear();
    fireEvent.click(await screen.findByTestId("po-receive", {}, SLOW));
    let sheet = await screen.findByTestId("po-receive-sheet");
    const qtyOf = (part: string) => {
      const line = live(rig, "purchase_order_line").find((l) => l.fields.part_id === part);
      return within(sheet)
        .getAllByTestId("po-receive-qty")
        .find((i) => i.dataset.line === line?.entity_id) as HTMLInputElement;
    };
    expect(qtyOf(p.belt).value).toBe("10");
    fireEvent.change(qtyOf(p.belt), { target: { value: "4" } });
    fireEvent.change(qtyOf(p.bearing), { target: { value: "0" } });
    fireEvent.click(within(sheet).getByTestId("po-receive-save"));
    await waitFor(() => expect(many).toHaveBeenCalledTimes(1), SLOW);
    const first = (many.mock.calls[0]?.[0] ?? []) as LocalWrite[];
    expect(first.map((w) => [w.entity, w.payload.delta ?? w.payload.status])).toEqual([
      ["inventory_movement", 4],
      ["purchase_order", "partly_received"],
    ]);
    expect(first[0]?.payload).toMatchObject({
      reason: "receipt",
      storeroom_id: p.room,
      unit_cost_at: 2.5,
      part_id: p.belt,
    });
    await serverHas(() => live(rig, "purchase_order")[0]?.fields.status === "partly_received");

    // the rest: 7 belts (one over) and the 25 bearings — refused until the tick
    many.mockClear();
    fireEvent.click(await screen.findByTestId("po-receive", {}, SLOW));
    sheet = await screen.findByTestId("po-receive-sheet");
    expect(qtyOf(p.belt).value).toBe("6");
    fireEvent.change(qtyOf(p.belt), { target: { value: "7" } });
    expect(within(sheet).getByTestId("po-receive-over-line").textContent).toBe(
      "1 pc more than ordered",
    );
    fireEvent.click(within(sheet).getByTestId("po-receive-save"));
    expect(within(sheet).getByTestId("po-receive-problem").textContent).toContain(
      "More than ordered",
    );
    expect(many).not.toHaveBeenCalled();
    fireEvent.click(within(sheet).getByTestId("po-receive-over"));
    fireEvent.click(within(sheet).getByTestId("po-receive-save"));
    await waitFor(() => expect(many).toHaveBeenCalledTimes(1), SLOW);
    await serverHas(() => live(rig, "purchase_order")[0]?.fields.status === "received");
    const receipts = rows(rig, "inventory_movement").filter((m) => m.fields.po_line_id != null);
    expect(receipts.map((m) => [m.fields.delta, m.fields.over_receipt ?? null]).sort()).toEqual(
      [
        [4, null],
        [7, true],
        [25, null],
      ].sort(),
    );
    // the stock is the receipts: 11 belts, 25 bearings in the line's storeroom
    const stock = (part: string) =>
      rows(rig, "inventory_movement")
        .filter((m) => m.fields.part_id === part && m.fields.storeroom_id === p.room)
        .reduce((s, m) => s + Number(m.fields.delta), 0);
    expect([stock(p.belt), stock(p.bearing)]).toEqual([11, 25]);

    // the invoice; 27.50 + 47.50 received = 75.00, invoiced 80.00
    const invoice = await screen.findByTestId("po-invoice", {}, SLOW);
    fireEvent.change(within(invoice).getByTestId("po-invoice-no"), { target: { value: "INV-9" } });
    fireEvent.change(within(invoice).getByTestId("po-invoice-amount"), {
      target: { value: "80" },
    });
    fireEvent.click(within(invoice).getByTestId("po-invoice-save"));
    await serverHas(() => live(rig, "purchase_order")[0]?.fields.invoice_no === "INV-9");
    expect(live(rig, "purchase_order")[0]?.fields.invoice_amount).toBe(80);
    expect((await screen.findByTestId("po-invoice-diff", {}, SLOW)).textContent).toBe(
      "Invoice $5.00 over the received value",
    );
    expect(poId).toBeTruthy();
  });

  it("a technician drafts and submits below the threshold: approved at once; no manager's buttons", async () => {
    const rig = await createRig(10302, { role: "technician", systemWrites: true });
    const p = await plant(rig, 500);
    const { system } = rig.stand;
    const po = system.newId();
    await seed(rig, [
      system.op("purchase_order", po, "create", {
        site_id: SITE_1,
        vendor_id: p.vendor,
        status: "draft",
      }),
    ]);
    await seed(rig, [
      system.op("purchase_order_line", system.newId(), "create", {
        site_id: SITE_1,
        purchase_order_id: po,
        part_id: p.belt,
        storeroom_id: p.room,
        qty: 4,
        unit_price: 2.5,
      }),
    ]);
    render(<rig.App path={`/purchase-orders/${po}`}>{ROUTES}</rig.App>);
    await screen.findByTestId("po-page", {}, SLOW);
    expect(screen.queryByTestId("po-approve")).toBeNull();
    expect((await screen.findByTestId("po-needs-approval", {}, SLOW)).dataset.needs).toBe("no");
    fireEvent.click(screen.getByTestId("po-submit"));
    await serverHas(
      () =>
        live(rig, "purchase_order").find((r) => r.entity_id === po)?.fields.status === "approved",
    );
    await waitFor(
      () => expect(screen.getByTestId("po-page").dataset.status).toBe("approved"),
      SLOW,
    );
    expect(screen.queryByTestId("po-mark-sent")).toBeNull();
    expect(screen.queryByTestId("po-receive")).toBeNull();
    expect(screen.queryByTestId("po-add-line")).toBeNull();
    expect(rows(rig, "po_approval")).toEqual([]);
  });

  it("the list: the server's drafts by the filter, the count, the row's total", async () => {
    const rig = await createRig(10303, { role: "manager", systemWrites: true });
    const p = await plant(rig, null);
    const { system } = rig.stand;
    const mine = system.newId();
    const auto = system.newId();
    await seed(rig, [
      system.op("purchase_order", mine, "create", { site_id: SITE_1, vendor_id: p.vendor }),
      system.op("purchase_order", auto, "create", {
        site_id: SITE_1,
        vendor_id: p.vendor,
        status: "draft",
        auto: true,
      }),
    ]);
    await seed(rig, [
      system.op("purchase_order_line", system.newId(), "create", {
        site_id: SITE_1,
        purchase_order_id: auto,
        part_id: p.bearing,
        storeroom_id: p.room,
        qty: 25,
        unit_price: 1.9,
      }),
    ]);
    render(<rig.App path="/purchase-orders?auto=yes">{ROUTES}</rig.App>);
    await waitFor(
      () => expect(screen.getByTestId("po-count").textContent).toBe("1 purchase order"),
      SLOW,
    );
    expect(screen.getByTestId("po-row-total").textContent).toBe("$47.50");
    expect(screen.getAllByTestId("po-row-auto")).toHaveLength(1);
  });
});

describe("purchasing helpers (contracts §103.6, §103.10)", () => {
  const state = (entity: string, id: string, fields: Record<string, unknown>) => ({
    cls: "editable" as const,
    entity,
    entity_id: id,
    fields,
    _clocks: {},
  });
  const row = (id: string, fields: Record<string, unknown>) => ({
    cls: "row" as const,
    entity: "inventory_movement",
    entity_id: id,
    fields: { retracts: null, ...fields },
    retracted_by: null,
    hlc: "",
    op_id: id,
    actor_id: "A",
  });
  const data = purchasingData(
    [
      state("purchase_order", "PO1", {
        site_id: "S1",
        vendor_id: "V1",
        number: "PO-1",
        status: "sent",
      }),
      state("purchase_order", "PO2", {
        site_id: "S1",
        vendor_id: "V2",
        number: "PO-2",
        status: "sent",
      }),
    ] as never,
    [
      state("purchase_order_line", "L1", {
        purchase_order_id: "PO1",
        site_id: "S1",
        part_id: "P1",
        storeroom_id: "R1",
        qty: 10,
        unit_price: 2.5,
      }),
      state("purchase_order_line", "L2", {
        purchase_order_id: "PO2",
        site_id: "S1",
        part_id: "P2",
        storeroom_id: "R1",
        qty: 4,
        unit_price: null,
      }),
    ] as never,
    [],
    [
      row("M1", {
        po_line_id: "L1",
        site_id: "S1",
        delta: 4,
        reason: "receipt",
        unit_cost_at: 2.5,
        at: Date.UTC(2026, 8, 30, 12),
      }),
      row("M2", {
        po_line_id: "L1",
        site_id: "S1",
        delta: 6,
        reason: "receipt",
        unit_cost_at: 2.5,
        at: Date.UTC(2026, 9, 2, 12),
      }),
      row("M3", {
        po_line_id: "L2",
        site_id: "S1",
        delta: 4,
        reason: "receipt",
        unit_cost_at: null,
        at: Date.UTC(2026, 9, 2, 12),
      }),
      row("M4", {
        site_id: "S1",
        delta: 9,
        reason: "receipt",
        unit_cost_at: 1,
        at: Date.UTC(2026, 9, 2, 12),
      }),
    ] as never,
  );

  it("received figures and the state per PO; receive writes the status once all is in", () => {
    const po1 = data.byId.get("PO1");
    expect(po1?.received.get("L1")).toBe(10);
    expect(po1?.receiveState).toBe("full");
    expect(po1?.receivedValue).toBe(25);
    const po2 = data.byId.get("PO2");
    if (!po2) throw new Error("no PO2");
    const writes = poReceiveWrites(po2, [{ line: po2.lines[0] as never, qty: 1 }], 5);
    expect(writes.map((w) => w.entity)).toEqual(["inventory_movement", "purchase_order"]);
    expect(writes[0]?.payload).toMatchObject({ over_receipt: true, po_line_id: "L2", delta: 1 });
    expect(writes[1]?.payload).toEqual({ status: "received" });
  });

  it("spend by vendor and by month in the period, receipts without a price counted", () => {
    const spend = spendOf(
      data,
      Date.UTC(2026, 8, 1),
      Date.UTC(2026, 10, 1),
      new Set(["S1"]),
      "UTC",
      (id) => ({ V1: "Valley", V2: "World" })[id] ?? "",
    );
    expect(spend.total).toBe(25);
    expect(spend.receipts).toBe(3);
    expect(spend.withoutPrice).toBe(1);
    expect(
      spendTable(spend.byVendor, { first: "Vendor", pos: "POs", value: "Value", total: "Total" }),
    ).toEqual({
      columns: ["Vendor", "POs", "Value"],
      rows: [
        ["Valley", "1", "25.00"],
        ["World", "1", "0.00"],
        ["Total", "", "25.00"],
      ],
    });
    expect(spend.byMonth.map((r) => [r.key, r.pos, r.value])).toEqual([
      ["2026-09", 1, 10],
      ["2026-10", 2, 15],
    ]);
  });
});
