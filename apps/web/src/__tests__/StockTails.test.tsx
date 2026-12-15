// Stock and purchasing tails (contracts §109) against the in-process authority: the parts list's
// Available column and Reorder everything below min — one `writeMany` of a draft per vendor and its
// lines, the parts without a vendor listed apart, a second press with nothing left to order; the
// work order's Reserved line saying when a short part may arrive (nothing on order, a draft, an
// ordered PO with its date) and nothing once the PO is received, the receipt linking its PO on the
// part page; Reserve for a work order… from the part page; Use the BOM… from a second storeroom.
// Scan an empty box → Reorder (contracts §145): the quantity the auto-PO would order were the box
// empty, one `writeMany` onto the day's derived ids, counted once (already on order), the open draft
// of the vendor joined, a minimum order and a count unit, the act room's own limits, the reasons it
// orders nothing, offline, and no block without `?from=scan` or for a viewer.

import { PersistentClientNode } from "@lkup/db-client";
import { instantOf, pmZone, storeroomIdBelow, wallOf } from "@lkup/schema";
import { derivedUlid, type LocalWrite, testkit } from "@lkup/sync";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { Route, Routes } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { activateLocale } from "../i18n.ts";
import { clearSessionToken } from "../lib/session.ts";
import { PartDetailPage } from "../pages/PartDetailPage.tsx";
import { PartsPage } from "../pages/PartsPage.tsx";
import { WorkOrderDetailPage } from "../pages/WorkOrderDetailPage.tsx";
import { createRig, type Rig, SITE_1, seedWorkOrder } from "./sync-rig.tsx";

const SLOW = { timeout: 10_000 };

const ROUTES = (
  <Routes>
    <Route path="/parts" element={<PartsPage />} />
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

/** Waits for the page, waking the app's own sync loop (data seeded after the render). */
async function appShows(check: () => void): Promise<void> {
  await waitFor(() => {
    window.dispatchEvent(new Event("online"));
    check();
  }, SLOW);
}

async function serverHas(check: () => boolean): Promise<void> {
  await waitFor(() => {
    window.dispatchEvent(new Event("online"));
    expect(check()).toBe(true);
  }, SLOW);
}

function live(rig: Rig, entity: string) {
  return [...rig.authority.store.scan(entity)].filter(
    (s) => s.cls === "editable" && s.fields.deleted_at == null,
  );
}

interface Plant {
  room: string;
  valley: string;
  world: string;
  /** min 4 max 10, 5 on hand, World's preferred offer at 2.5. */
  belt: string;
  /** min 2 max 6, none on hand, names Valley (cost 1.25). */
  seal: string;
  /** min 1, none on hand, no vendor. */
  rag: string;
}

async function plant(rig: Rig): Promise<Plant> {
  const { system } = rig.stand;
  const id = () => system.newId();
  const p = { room: id(), valley: id(), world: id(), belt: id(), seal: id(), rag: id() };
  await seed(rig, [
    system.op("storeroom", p.room, "create", { site_id: SITE_1, name: "Storeroom", code: "MAIN" }),
    system.op("vendor", p.valley, "create", { site_id: SITE_1, name: "Valley Supply" }),
    system.op("vendor", p.world, "create", { site_id: null, name: "World Belts" }),
  ]);
  const part = (pid: string, code: string, name: string, extra: Record<string, unknown>) =>
    system.op("part", pid, "create", { site_id: SITE_1, code, name, unit: "pc", ...extra });
  await seed(rig, [
    part(p.belt, "P-0001", "Belt A42", { min_qty: 4, max_qty: 10, unit_cost: 3 }),
    part(p.seal, "P-0002", "Seal 40x62", {
      min_qty: 2,
      max_qty: 6,
      unit_cost: 1.25,
      vendor_id: p.valley,
    }),
    part(p.rag, "P-0003", "Rag", { min_qty: 1 }),
  ]);
  await seed(rig, [
    system.op("vendor_part", id(), "create", {
      site_id: SITE_1,
      part_id: p.belt,
      vendor_id: p.world,
      unit_price: 2.5,
      vendor_part_no: "WB-A42",
      preferred: true,
    }),
    system.op("inventory_movement", id(), "append", {
      site_id: SITE_1,
      part_id: p.belt,
      storeroom_id: p.room,
      delta: 5,
      reason: "receipt",
    }),
  ]);
  return p;
}

async function reserve(rig: Rig, p: Plant, wo: string, partId: string, qty: number) {
  const { system } = rig.stand;
  await seed(rig, [
    system.op("part_reservation", system.newId(), "create", {
      site_id: SITE_1,
      work_order_id: wo,
      part_id: partId,
      storeroom_id: p.room,
      qty,
    }),
  ]);
}

beforeEach(async () => {
  await activateLocale("en");
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  clearSessionToken();
});

describe("stock and purchasing tails (contracts §109)", { timeout: 90_000 }, () => {
  it("the Available column and Reorder everything below min: one writeMany of a draft per vendor; without a vendor apart; again nothing", async () => {
    const rig = await createRig(10_901, { role: "manager", systemWrites: true });
    const p = await plant(rig);
    const wo = await seedWorkOrder(rig, { title: "Conveyor" });
    // the work order holds 3 of the belt's 5: available 2 ≤ 4 → order 8 (back to 10)
    await reserve(rig, p, wo, p.belt, 3);
    render(<rig.App path="/parts">{ROUTES}</rig.App>);
    const rowOf = async (code: string) => {
      const cell = await screen.findByText(code, {}, SLOW);
      return cell.closest("tr") as HTMLElement;
    };
    await waitFor(async () => {
      const belt = await rowOf("P-0001");
      expect(within(belt).getByTestId("part-row-available").textContent).toBe("2 pc");
      expect(within(belt).getByTestId("part-row-reorder").textContent).toBe("8 pc");
    }, SLOW);
    const many = vi.spyOn(PersistentClientNode.prototype, "localWriteMany");
    fireEvent.click(screen.getByTestId("parts-reorder-all"));
    const sheet = await screen.findByTestId("reorder-all-sheet");
    const groups = within(sheet).getAllByTestId("reorder-all-group");
    expect(groups.map((g) => g.getAttribute("data-vendor")).sort()).toEqual(
      [p.valley, p.world].sort(),
    );
    const lineOf = (partId: string) =>
      within(sheet)
        .getAllByTestId("reorder-all-line")
        .find((l) => l.getAttribute("data-part") === partId) as HTMLElement;
    expect(lineOf(p.belt).getAttribute("data-qty")).toBe("8");
    expect(lineOf(p.seal).getAttribute("data-qty")).toBe("6");
    const apart = within(sheet).getByTestId("reorder-all-novendor");
    expect(
      within(apart)
        .getAllByTestId("reorder-all-novendor-line")
        .map((l) => l.getAttribute("data-part")),
    ).toEqual([p.rag]);
    fireEvent.click(within(sheet).getByTestId("reorder-all-confirm"));
    await waitFor(() => expect(many).toHaveBeenCalledTimes(1));
    const writes = many.mock.calls[0]?.[0] as LocalWrite[];
    expect(writes.map((w) => `${w.entity}/${w.kind}`)).toEqual([
      "purchase_order/create",
      "purchase_order_line/create",
      "purchase_order/create",
      "purchase_order_line/create",
    ]);
    const byVendor = new Map(
      writes
        .filter((w) => w.entity === "purchase_order")
        .map((w) => [w.payload.vendor_id as string, w.entity_id as string]),
    );
    const lineFor = (partId: string) =>
      writes.find((w) => w.entity === "purchase_order_line" && w.payload.part_id === partId)
        ?.payload;
    expect(lineFor(p.belt)).toMatchObject({
      purchase_order_id: byVendor.get(p.world),
      storeroom_id: p.room,
      qty: 8,
      unit_price: 2.5,
      vendor_part_no: "WB-A42",
    });
    expect(lineFor(p.seal)).toMatchObject({
      purchase_order_id: byVendor.get(p.valley),
      qty: 6,
      unit_price: 1.25,
    });
    await serverHas(() => live(rig, "purchase_order").length === 2);
    expect(within(sheet).getAllByTestId("reorder-all-po")).toHaveLength(2);
    // again: the drafts are on order — nothing to create, the rag still apart
    fireEvent.click(within(sheet).getByTestId("reorder-all-close"));
    fireEvent.click(await screen.findByTestId("parts-reorder-all"));
    const again = await screen.findByTestId("reorder-all-sheet");
    expect(within(again).queryByTestId("reorder-all-group")).toBeNull();
    expect(within(again).queryByTestId("reorder-all-confirm")).toBeNull();
    expect(within(again).getByTestId("reorder-all-novendor")).toBeTruthy();
  });

  it("a short reservation says when it may arrive; received, nothing; the receipt links its PO", async () => {
    const rig = await createRig(10_902, { role: "manager", systemWrites: true });
    const p = await plant(rig);
    const { system } = rig.stand;
    const wo = await seedWorkOrder(rig, { title: "Conveyor" });
    // 5 on hand, 8 reserved: 3 short, nothing on order
    await reserve(rig, p, wo, p.belt, 8);
    render(<rig.App path={`/work-orders/${wo}`}>{ROUTES}</rig.App>);
    const block = await screen.findByTestId("wo-reserved", {}, SLOW);
    expect((await within(block).findByTestId("wo-reserved-short")).textContent).toBe(
      "3 pc short · nothing on order",
    );
    // a draft names the belt
    const po = system.newId();
    const line = system.newId();
    await seed(rig, [
      system.op("purchase_order", po, "create", {
        site_id: SITE_1,
        vendor_id: p.world,
        status: "draft",
      }),
    ]);
    await seed(rig, [
      system.op("purchase_order_line", line, "create", {
        site_id: SITE_1,
        purchase_order_id: po,
        part_id: p.belt,
        storeroom_id: p.room,
        qty: 8,
        unit_price: 2.5,
      }),
    ]);
    const number = String(rig.authority.store.get("purchase_order", po)?.fields.number);
    await appShows(() => {
      const eta = within(block).getByTestId("wo-reserved-eta");
      expect(eta.getAttribute("data-kind")).toBe("draft");
      expect(eta.textContent).toBe(`In draft ${number} — not ordered yet`);
    });
    // approved with a delivery date: the ETA
    await seed(rig, [
      system.op("purchase_order", po, "update", { status: "approved", expected_on: "2026-10-12" }),
    ]);
    await appShows(() =>
      expect(within(block).getByTestId("wo-reserved-eta").textContent).toBe(
        `ETA Oct 12, 2026 · ${number}`,
      ),
    );
    expect(within(block).getByTestId("wo-reserved-eta-po").getAttribute("href")).toBe(
      `/purchase-orders/${po}`,
    );
    // received: 13 on hand covers the 8 held — no ETA
    const receipt = system.newId();
    await seed(rig, [
      system.op("inventory_movement", receipt, "append", {
        site_id: SITE_1,
        part_id: p.belt,
        storeroom_id: p.room,
        delta: 8,
        reason: "receipt",
        unit_cost_at: 2.5,
        po_line_id: line,
        note: number,
      }),
    ]);
    await appShows(() => expect(within(block).queryByTestId("wo-reserved-eta")).toBeNull());
    expect(within(block).queryByTestId("wo-reserved-short")).toBeNull();
    cleanup();
    // the part page: the receipt's PO is a link
    render(<rig.App path={`/parts/${p.belt}`}>{ROUTES}</rig.App>);
    const link = await screen.findByTestId("movement-po", {}, SLOW);
    expect(link.textContent).toBe(number);
    expect(link.getAttribute("href")).toBe(`/purchase-orders/${po}`);
  });

  it("the part page's Reserved by work order says when a short reservation may arrive, as the work order does (contracts §114.2)", async () => {
    const rig = await createRig(10_904, { role: "manager", systemWrites: true });
    const p = await plant(rig);
    const { system } = rig.stand;
    const wo = await seedWorkOrder(rig, { title: "Conveyor" });
    // 5 on hand, 8 reserved: 3 short
    await reserve(rig, p, wo, p.belt, 8);
    render(<rig.App path={`/parts/${p.belt}`}>{ROUTES}</rig.App>);
    const block = await screen.findByTestId("part-reserved", {}, SLOW);
    const lineFor = (id: string) =>
      within(block)
        .getAllByTestId("part-reserved-line")
        .find((l) => l.getAttribute("data-wo") === id) as HTMLElement;
    // nothing on order
    await appShows(() => {
      expect(within(lineFor(wo)).getByTestId("part-reserved-short").textContent).toBe(
        "3 pc short · nothing on order",
      );
    });
    // a draft names the belt
    const po = system.newId();
    const poLine = system.newId();
    await seed(rig, [
      system.op("purchase_order", po, "create", {
        site_id: SITE_1,
        vendor_id: p.world,
        status: "draft",
      }),
    ]);
    await seed(rig, [
      system.op("purchase_order_line", poLine, "create", {
        site_id: SITE_1,
        purchase_order_id: po,
        part_id: p.belt,
        storeroom_id: p.room,
        qty: 8,
        unit_price: 2.5,
      }),
    ]);
    const number = String(rig.authority.store.get("purchase_order", po)?.fields.number);
    await appShows(() => {
      const eta = within(lineFor(wo)).getByTestId("part-reserved-eta");
      expect(eta.getAttribute("data-kind")).toBe("draft");
      expect(eta.textContent).toBe(`In draft ${number} — not ordered yet`);
    });
    // approved with a delivery date: the same ETA the work order shows, linking the PO
    await seed(rig, [
      system.op("purchase_order", po, "update", { status: "approved", expected_on: "2026-10-12" }),
    ]);
    await appShows(() =>
      expect(within(lineFor(wo)).getByTestId("part-reserved-eta").textContent).toBe(
        `ETA Oct 12, 2026 · ${number}`,
      ),
    );
    expect(within(lineFor(wo)).getByTestId("part-reserved-eta-po").getAttribute("href")).toBe(
      `/purchase-orders/${po}`,
    );
    // received: 13 on hand cover the 8 held — nothing short, no ETA
    await seed(rig, [
      system.op("inventory_movement", system.newId(), "append", {
        site_id: SITE_1,
        part_id: p.belt,
        storeroom_id: p.room,
        delta: 8,
        reason: "receipt",
        unit_cost_at: 2.5,
        po_line_id: poLine,
        note: number,
      }),
    ]);
    await appShows(() => expect(within(block).queryByTestId("part-reserved-eta")).toBeNull());
    expect(within(block).queryByTestId("part-reserved-short")).toBeNull();
  });

  it("Reserve for a work order… from the part page: a create of the act storeroom's line, then its total", async () => {
    const rig = await createRig(10_903, { role: "technician", systemWrites: true });
    const p = await plant(rig);
    const wo = await seedWorkOrder(rig, {
      title: "Conveyor belt swap",
      assignee_id: rig.person.actor_id,
    });
    render(<rig.App path={`/parts/${p.belt}`}>{ROUTES}</rig.App>);
    const many = vi.spyOn(PersistentClientNode.prototype, "localWriteMany");
    const reserveOnce = async (qty: string) => {
      fireEvent.click(await screen.findByTestId("part-reserve", {}, SLOW));
      const sheet = await screen.findByTestId("reserve-wo-sheet");
      fireEvent.click(within(sheet).getByTestId("reserve-wo-next"));
      expect(within(sheet).getByRole("alert").textContent).toBe("Choose a work order.");
      fireEvent.change(within(sheet).getByTestId("reserve-wo-select"), { target: { value: wo } });
      fireEvent.click(within(sheet).getByTestId("reserve-wo-next"));
      const form = await screen.findByTestId("reserve-form");
      fireEvent.change(within(form).getByTestId("reserve-qty"), { target: { value: qty } });
      fireEvent.click(within(form).getByTestId("reserve-confirm"));
    };
    await reserveOnce("4");
    await waitFor(() => expect(many).toHaveBeenCalledTimes(1));
    expect(((many.mock.calls[0]?.[0] ?? []) as LocalWrite[])[0]).toMatchObject({
      entity: "part_reservation",
      kind: "create",
      payload: {
        site_id: SITE_1,
        work_order_id: wo,
        part_id: p.belt,
        storeroom_id: p.room,
        qty: 4,
      },
    });
    await serverHas(() => live(rig, "part_reservation").length === 1);
    await waitFor(
      () => expect(screen.getByTestId("part-available").textContent).toContain("Available 1 pc"),
      SLOW,
    );
    await reserveOnce("2");
    await waitFor(() => expect(many).toHaveBeenCalledTimes(2));
    expect(((many.mock.calls[1]?.[0] ?? []) as LocalWrite[]).map((w) => w.kind)).toEqual([
      "update",
    ]);
    await serverHas(() => live(rig, "part_reservation")[0]?.fields.qty === 2);
  });

  it("Use the BOM… from a second storeroom: Use and Reserve act on the chosen one", async () => {
    const rig = await createRig(10_904, { role: "manager", systemWrites: true });
    const p = await plant(rig);
    const { system } = rig.stand;
    const crib = storeroomIdBelow(p.room);
    const machine = system.newId();
    await seed(rig, [
      system.op("storeroom", crib, "create", { site_id: SITE_1, name: "Line 2 crib", code: "L2" }),
      system.op("asset", machine, "create", { site_id: SITE_1, name: "Filler", code: "A-0001" }),
    ]);
    await seed(rig, [
      system.op("part_compatibility", system.newId(), "create", {
        site_id: SITE_1,
        part_id: p.belt,
        asset_id: machine,
        qty: 2,
      }),
      system.op("inventory_movement", system.newId(), "append", {
        site_id: SITE_1,
        part_id: p.belt,
        storeroom_id: crib,
        delta: 1,
        reason: "receipt",
      }),
    ]);
    const wo = await seedWorkOrder(rig, { title: "Filler belts", asset_id: machine });
    render(<rig.App path={`/work-orders/${wo}`}>{ROUTES}</rig.App>);
    const section = await screen.findByTestId("wo-parts", {}, SLOW);
    const many = vi.spyOn(PersistentClientNode.prototype, "localWriteMany");
    fireEvent.click(await within(section).findByTestId("wo-parts-use-bom", {}, SLOW));
    const bom = within(section).getByTestId("use-bom-sheet");
    const room = within(bom).getByTestId("use-bom-room") as HTMLSelectElement;
    expect(room.value).toBe(p.room);
    const line = () => within(bom).getByTestId("use-bom-line");
    // the default holds 5: not short; the crib holds 1: short of 2
    expect(line().getAttribute("data-short")).toBe("false");
    fireEvent.change(room, { target: { value: crib } });
    expect(line().getAttribute("data-short")).toBe("true");
    fireEvent.click(within(bom).getByTestId("use-bom-reserve"));
    await waitFor(() => expect(many).toHaveBeenCalledTimes(1));
    expect(((many.mock.calls[0]?.[0] ?? []) as LocalWrite[])[0]?.payload).toMatchObject({
      part_id: p.belt,
      storeroom_id: crib,
      qty: 2,
    });
    await waitFor(() => expect(within(section).queryByTestId("use-bom-sheet")).toBeNull());
    fireEvent.click(await within(section).findByTestId("wo-parts-use-bom", {}, SLOW));
    const again = within(section).getByTestId("use-bom-sheet");
    fireEvent.change(within(again).getByTestId("use-bom-room"), { target: { value: crib } });
    fireEvent.click(within(again).getByTestId("use-bom-confirm"));
    await waitFor(() => expect(many).toHaveBeenCalledTimes(2));
    expect(((many.mock.calls[1]?.[0] ?? []) as LocalWrite[])[0]?.payload).toMatchObject({
      part_id: p.belt,
      storeroom_id: crib,
      reason: "consumption",
      delta: -2,
      work_order_id: wo,
    });
  });

  it("Merge duplicates…: the duplicate's offer and what its reservation holds move to the kept part", async () => {
    const rig = await createRig(10_905, { role: "manager", systemWrites: true });
    const p = await plant(rig);
    const { system } = rig.stand;
    const dup = system.newId();
    await seed(rig, [
      system.op("part", dup, "create", {
        site_id: SITE_1,
        code: "P-0009",
        name: "Belt A42 (dup)",
        unit: "pc",
      }),
    ]);
    const offer = system.newId();
    await seed(rig, [
      system.op("vendor_part", offer, "create", {
        site_id: SITE_1,
        part_id: dup,
        vendor_id: p.valley,
        unit_price: 2.75,
      }),
    ]);
    const wo = await seedWorkOrder(rig, { title: "Belt swap" });
    await reserve(rig, p, wo, dup, 2);
    render(<rig.App path={`/parts/${p.belt}`}>{ROUTES}</rig.App>);
    fireEvent.click(await screen.findByTestId("part-merge", {}, SLOW));
    const sheet = screen.getByTestId("merge-sheet");
    fireEvent.change(within(sheet).getByTestId("merge-search"), { target: { value: "dup" } });
    const candidate = await within(sheet).findByTestId("merge-candidate", {}, SLOW);
    fireEvent.click(within(candidate).getByRole("button", { name: "Pick" }));
    const counts = within(sheet).getByTestId("merge-counts").textContent;
    expect(counts).toContain("1 vendor offer");
    expect(counts).toContain("1 reservation");
    const many = vi.spyOn(PersistentClientNode.prototype, "localWriteMany");
    fireEvent.click(within(sheet).getByTestId("merge-confirm"));
    await waitFor(() => expect(many).toHaveBeenCalledTimes(1), SLOW);
    expect(
      ((many.mock.calls[0]?.[0] ?? []) as LocalWrite[]).map((o) => `${o.entity}/${o.kind}`),
    ).toEqual([
      "part/update",
      "vendor_part/update",
      "part_reservation/create",
      "part_reservation/delete",
      "part/delete",
    ]);
    await serverHas(() => rig.authority.store.get("part", dup)?.fields.deleted_at != null);
    expect(rig.authority.store.get("vendor_part", offer)?.fields.part_id).toBe(p.belt);
    expect(
      live(rig, "part_reservation").map((r) => [r.fields.part_id, r.fields.qty, r.fields.note]),
    ).toEqual([[p.belt, 2, "Merged from P-0009"]]);
  });
});

// ----- contracts §145: scan an empty box → Reorder -----

interface Shelf {
  room: string;
  world: string;
  /** min 4, max 10, 6 on hand, World's preferred offer at 2.5 (WB-A42). */
  belt: string;
  offer: string;
}

async function shelf(
  rig: Rig,
  opts: {
    moq?: number;
    vendor?: boolean;
    min?: number | null;
    extra?: Record<string, unknown>;
  } = {},
): Promise<Shelf> {
  const { system } = rig.stand;
  const id = () => system.newId();
  const p = { room: id(), world: id(), belt: id(), offer: id() };
  await seed(rig, [
    system.op("storeroom", p.room, "create", { site_id: SITE_1, name: "Storeroom", code: "MAIN" }),
    system.op("vendor", p.world, "create", { site_id: null, name: "World Belts" }),
  ]);
  const min = opts.min === undefined ? 4 : opts.min;
  await seed(rig, [
    system.op("part", p.belt, "create", {
      site_id: SITE_1,
      code: "P-0001",
      name: "Belt A42",
      unit: "pc",
      ...(min === null ? {} : { min_qty: min, max_qty: 10 }),
      ...(opts.extra ?? {}),
    }),
  ]);
  await seed(rig, [
    ...(opts.vendor === false
      ? []
      : [
          system.op("vendor_part", p.offer, "create", {
            site_id: SITE_1,
            part_id: p.belt,
            vendor_id: p.world,
            unit_price: 2.5,
            vendor_part_no: "WB-A42",
            preferred: true,
            ...(opts.moq === undefined ? {} : { min_order_qty: opts.moq }),
          }),
        ]),
    system.op("inventory_movement", id(), "append", {
      site_id: SITE_1,
      part_id: p.belt,
      storeroom_id: p.room,
      delta: 6,
      reason: "receipt",
    }),
  ]);
  return p;
}

/** The ids two phones propose today, worked out here from the contract's keys (the site's zone). */
async function derivedToday(rig: Rig, vendor: string, part: string, room: string, at = Date.now()) {
  const tz = rig.authority.store.get("site", SITE_1);
  const zone = pmZone(
    typeof tz?.fields.timezone === "string"
      ? tz.fields.timezone
      : Intl.DateTimeFormat().resolvedOptions().timeZone,
  );
  const w = wallOf(at, zone);
  const day = `${String(w.y).padStart(4, "0")}-${String(w.mo).padStart(2, "0")}-${String(w.d).padStart(2, "0")}`;
  const start = instantOf({ y: w.y, mo: w.mo, d: w.d, h: 0, mi: 0, s: 0, ms: 0 }, zone);
  return {
    po: await derivedUlid(start, `scan-po|${SITE_1}|${vendor}|${day}`),
    line: await derivedUlid(start, `scan-reorder|${SITE_1}|${part}|${room}|${day}`),
  };
}

const scanPath = (id: string) => `/parts/${id}?from=scan`;

describe("scan an empty box → Reorder (contracts §145)", { timeout: 90_000 }, () => {
  it("orders what the auto-PO would for an empty box: one writeMany on the day's derived ids, then Already on order", async () => {
    const rig = await createRig(14_501, { role: "technician", systemWrites: true });
    const p = await shelf(rig);
    render(<rig.App path={scanPath(p.belt)}>{ROUTES}</rig.App>);
    const block = await screen.findByTestId("part-scan-reorder", {}, SLOW);
    // 6 on hand, min 4, max 10: the records say fine, the empty box says 10
    await waitFor(() => expect(block.getAttribute("data-state")).toBe("ready"), SLOW);
    expect(within(block).getByTestId("part-scan-reorder-what").textContent).toBe(
      "Box empty? This orders 10 pc from World Belts.",
    );
    const many = vi.spyOn(PersistentClientNode.prototype, "localWriteMany");
    const before = await derivedToday(rig, p.world, p.belt, p.room);
    fireEvent.click(within(block).getByTestId("part-scan-reorder-button"));
    await waitFor(() => expect(many).toHaveBeenCalledTimes(1));
    const after = await derivedToday(rig, p.world, p.belt, p.room);
    const writes = many.mock.calls[0]?.[0] as LocalWrite[];
    expect(writes.map((w) => `${w.entity}/${w.kind}`)).toEqual([
      "purchase_order/create",
      "purchase_order_line/create",
    ]);
    // the day's ids (a run across midnight may meet either day's)
    expect([before.po, after.po]).toContain(writes[0]?.entity_id);
    expect([before.line, after.line]).toContain(writes[1]?.entity_id);
    expect(writes[0]?.payload).toEqual({ site_id: SITE_1, vendor_id: p.world, status: "draft" });
    expect(writes[1]?.payload).toEqual({
      site_id: SITE_1,
      purchase_order_id: writes[0]?.entity_id,
      part_id: p.belt,
      storeroom_id: p.room,
      qty: 10,
      unit_price: 2.5,
      vendor_part_no: "WB-A42",
      note: "Empty box — scanned",
    });
    const done = await within(block).findByTestId("part-scan-reorder-done", {}, SLOW);
    expect(done.textContent).toBe(
      "New draft purchase order for World Belts: 10 pc. A manager sends it.",
    );
    expect(done.getAttribute("role")).toBe("status");
    expect(done.getAttribute("data-po")).toBe(writes[0]?.entity_id);
    expect(block.getAttribute("data-state")).toBe("done");
    expect(within(block).queryByTestId("part-scan-reorder-button")).toBeNull();
    // no stock movement was written
    expect(writes.some((w) => w.entity === "inventory_movement")).toBe(false);
    await serverHas(
      () =>
        live(rig, "purchase_order").length === 1 && live(rig, "purchase_order_line").length === 1,
    );
    expect(live(rig, "purchase_order")[0]?.fields.auto).toBeUndefined();
    // opened again from a scan: counted once
    cleanup();
    const po = writes[0]?.entity_id as string;
    const number = String(rig.authority.store.get("purchase_order", po)?.fields.number);
    render(<rig.App path={scanPath(p.belt)}>{ROUTES}</rig.App>);
    const again = await screen.findByTestId("part-scan-reorder", {}, SLOW);
    await appShows(() => {
      expect(again.getAttribute("data-state")).toBe("on_order");
      expect(within(again).getByTestId("part-scan-reorder-onorder").textContent).toBe(
        `Already on order: ${number} · Draft · 10 pc to come.`,
      );
    });
    expect(within(again).getByTestId("part-scan-reorder-po").getAttribute("href")).toBe(
      `/purchase-orders/${po}`,
    );
    expect(within(again).queryByTestId("part-scan-reorder-button")).toBeNull();
  });

  it("an open draft of the vendor takes only the line; an approved PO with 3 to come is on order; received in full, Reorder is back", async () => {
    const rig = await createRig(14_502, { role: "technician", systemWrites: true });
    const p = await shelf(rig);
    const { system } = rig.stand;
    const po = system.newId();
    await seed(rig, [
      system.op("purchase_order", po, "create", {
        site_id: SITE_1,
        vendor_id: p.world,
        status: "draft",
      }),
    ]);
    const number = String(rig.authority.store.get("purchase_order", po)?.fields.number);
    render(<rig.App path={scanPath(p.belt)}>{ROUTES}</rig.App>);
    const block = await screen.findByTestId("part-scan-reorder", {}, SLOW);
    const many = vi.spyOn(PersistentClientNode.prototype, "localWriteMany");
    fireEvent.click(await within(block).findByTestId("part-scan-reorder-button", {}, SLOW));
    await waitFor(() => expect(many).toHaveBeenCalledTimes(1));
    const writes = many.mock.calls[0]?.[0] as LocalWrite[];
    expect(writes.map((w) => `${w.entity}/${w.kind}`)).toEqual(["purchase_order_line/create"]);
    expect(writes[0]?.payload).toMatchObject({ purchase_order_id: po, qty: 10, part_id: p.belt });
    expect((await within(block).findByTestId("part-scan-reorder-done", {}, SLOW)).textContent).toBe(
      `Added to draft ${number} for World Belts: 10 pc. A manager sends it.`,
    );
    const line = String(writes[0]?.entity_id);
    await serverHas(() => live(rig, "purchase_order_line").length === 1);
    cleanup();
    // approved, 5 of the 10 received: 5 to come
    await seed(rig, [system.op("purchase_order", po, "update", { status: "approved" })]);
    await seed(rig, [
      system.op("inventory_movement", system.newId(), "append", {
        site_id: SITE_1,
        part_id: p.belt,
        storeroom_id: p.room,
        delta: 7,
        reason: "receipt",
        po_line_id: line,
      }),
    ]);
    render(<rig.App path={scanPath(p.belt)}>{ROUTES}</rig.App>);
    const onOrder = await screen.findByTestId("part-scan-reorder", {}, SLOW);
    await appShows(() =>
      expect(within(onOrder).getByTestId("part-scan-reorder-onorder").textContent).toBe(
        `Already on order: ${number} · Approved · 3 pc to come.`,
      ),
    );
    cleanup();
    // the rest arrives: not on order any more, the button is back
    await seed(rig, [
      system.op("inventory_movement", system.newId(), "append", {
        site_id: SITE_1,
        part_id: p.belt,
        storeroom_id: p.room,
        delta: 3,
        reason: "receipt",
        po_line_id: line,
      }),
    ]);
    render(<rig.App path={scanPath(p.belt)}>{ROUTES}</rig.App>);
    const back = await screen.findByTestId("part-scan-reorder", {}, SLOW);
    await appShows(() => expect(back.getAttribute("data-state")).toBe("ready"));
    expect(within(back).getByTestId("part-scan-reorder-button")).toBeTruthy();
  });

  it("the offer's minimum order raises it; a count unit is whole", async () => {
    const rig = await createRig(14_503, { role: "technician", systemWrites: true });
    const p = await shelf(rig, { moq: 12 });
    const { system } = rig.stand;
    render(<rig.App path={scanPath(p.belt)}>{ROUTES}</rig.App>);
    const what = async () =>
      (await screen.findByTestId("part-scan-reorder-what", {}, SLOW)).textContent;
    await appShows(() =>
      expect(screen.getByTestId("part-scan-reorder-what").textContent).toContain("12 pc"),
    );
    expect(await what()).toBe("Box empty? This orders 12 pc from World Belts.");
    // 12.5 pc minimum: a count unit rounds up
    await seed(rig, [system.op("vendor_part", p.offer, "update", { min_order_qty: 12.5 })]);
    await appShows(() =>
      expect(screen.getByTestId("part-scan-reorder-what").textContent).toContain("13 pc"),
    );
  });

  it("the act storeroom's own limits decide; a room without a row finds the site covered by the others", async () => {
    const rig = await createRig(14_504, { role: "technician", systemWrites: true });
    const p = await shelf(rig);
    const { system } = rig.stand;
    const crib = storeroomIdBelow(p.room);
    await seed(rig, [
      system.op("storeroom", crib, "create", { site_id: SITE_1, name: "Line 2 crib", code: "L2" }),
    ]);
    render(<rig.App path={scanPath(p.belt)}>{ROUTES}</rig.App>);
    const block = await screen.findByTestId("part-scan-reorder", {}, SLOW);
    await appShows(() => expect(within(block).getByTestId("part-scan-reorder-what")).toBeTruthy());
    // the crib has no row of its own and the default room holds 6 > min 4: nothing to order
    const room = (await screen.findByTestId("part-act-room")) as HTMLSelectElement;
    fireEvent.change(room, { target: { value: crib } });
    await waitFor(() => expect(block.getAttribute("data-state")).toBe("covered"));
    expect(within(block).getByTestId("part-scan-reorder-why").textContent).toBe(
      "Nothing to reorder: other storerooms here hold enough.",
    );
    // a row of its own (min 2, max 6): empty means 6, into the crib
    await seed(rig, [
      system.op("part_storeroom_limits", system.newId(), "create", {
        site_id: SITE_1,
        part_id: p.belt,
        storeroom_id: crib,
        min_qty: 2,
        max_qty: 6,
      }),
    ]);
    await appShows(() =>
      expect(within(block).getByTestId("part-scan-reorder-what").textContent).toBe(
        "Box empty? This orders 6 pc from World Belts.",
      ),
    );
    const many = vi.spyOn(PersistentClientNode.prototype, "localWriteMany");
    fireEvent.click(within(block).getByTestId("part-scan-reorder-button"));
    await waitFor(() => expect(many).toHaveBeenCalledTimes(1));
    const writes = many.mock.calls[0]?.[0] as LocalWrite[];
    expect(writes[1]?.payload).toMatchObject({ storeroom_id: crib, qty: 6 });
  });

  it("says why it orders nothing: no vendor, no minimum", async () => {
    const noVendor = await createRig(14_505, { role: "technician", systemWrites: true });
    const a = await shelf(noVendor, { vendor: false });
    render(<noVendor.App path={scanPath(a.belt)}>{ROUTES}</noVendor.App>);
    const block = await screen.findByTestId("part-scan-reorder", {}, SLOW);
    await appShows(() => expect(block.getAttribute("data-state")).toBe("no_vendor"));
    expect(within(block).getByTestId("part-scan-reorder-why").textContent).toBe(
      "No vendor for this part, so it cannot be reordered here. Ask a manager to add one.",
    );
    expect(within(block).queryByTestId("part-scan-reorder-button")).toBeNull();
    cleanup();
    const noMin = await createRig(14_506, { role: "technician", systemWrites: true });
    const b = await shelf(noMin, { min: null });
    render(<noMin.App path={scanPath(b.belt)}>{ROUTES}</noMin.App>);
    const other = await screen.findByTestId("part-scan-reorder", {}, SLOW);
    await appShows(() => expect(other.getAttribute("data-state")).toBe("no_minimum"));
    expect(within(other).getByTestId("part-scan-reorder-why").textContent).toBe(
      "This part has no minimum to reorder to. Ask a manager to set one.",
    );
  });

  it("the day's line removed by a manager: the next tap takes a fresh id and is accepted", async () => {
    const rig = await createRig(14_507, { role: "technician", systemWrites: true });
    const p = await shelf(rig);
    const { system } = rig.stand;
    render(<rig.App path={scanPath(p.belt)}>{ROUTES}</rig.App>);
    const many = vi.spyOn(PersistentClientNode.prototype, "localWriteMany");
    fireEvent.click(await screen.findByTestId("part-scan-reorder-button", {}, SLOW));
    await waitFor(() => expect(many).toHaveBeenCalledTimes(1));
    const first = many.mock.calls[0]?.[0] as LocalWrite[];
    await serverHas(() => live(rig, "purchase_order_line").length === 1);
    cleanup();
    // a manager removes the line: nothing is on order, the day's PO is still a draft
    await seed(rig, [system.op("purchase_order_line", String(first[1]?.entity_id), "delete", {})]);
    render(<rig.App path={scanPath(p.belt)}>{ROUTES}</rig.App>);
    const again = await screen.findByTestId("part-scan-reorder-button", {}, SLOW);
    await appShows(() =>
      expect(screen.getByTestId("part-scan-reorder").getAttribute("data-state")).toBe("ready"),
    );
    fireEvent.click(again);
    await waitFor(() => expect(many).toHaveBeenCalledTimes(2));
    const second = many.mock.calls[1]?.[0] as LocalWrite[];
    expect(second.map((w) => `${w.entity}/${w.kind}`)).toEqual(["purchase_order_line/create"]);
    expect(second[0]?.payload).toMatchObject({ purchase_order_id: first[0]?.entity_id });
    expect(second[0]?.entity_id).not.toBe(first[1]?.entity_id);
    await serverHas(() => live(rig, "purchase_order_line").length === 1);
    expect(live(rig, "purchase_order_line")[0]?.entity_id).toBe(second[0]?.entity_id);
  });

  it("offline it is the same write and says it waits on this phone", async () => {
    const rig = await createRig(14_508, { role: "technician", systemWrites: true });
    const p = await shelf(rig);
    render(<rig.App path={scanPath(p.belt)}>{ROUTES}</rig.App>);
    const button = await screen.findByTestId("part-scan-reorder-button", {}, SLOW);
    const online = vi.spyOn(window.navigator, "onLine", "get").mockReturnValue(false);
    window.dispatchEvent(new Event("offline"));
    rig.flags.offline = true;
    fireEvent.click(button);
    const done = await screen.findByTestId("part-scan-reorder-done", {}, SLOW);
    expect(done.textContent).toBe(
      "New draft purchase order for World Belts: 10 pc. A manager sends it. Saved on this phone; it goes to the server when the phone is online.",
    );
    // nothing reached the server yet
    expect(live(rig, "purchase_order")).toHaveLength(0);
    online.mockRestore();
    rig.flags.offline = false;
    await serverHas(() => live(rig, "purchase_order_line").length === 1);
  });

  it("no block without ?from=scan, and none for a viewer", async () => {
    const rig = await createRig(14_509, { role: "technician", systemWrites: true });
    const p = await shelf(rig);
    render(<rig.App path={`/parts/${p.belt}`}>{ROUTES}</rig.App>);
    await screen.findByTestId("part", {}, SLOW);
    expect(screen.queryByTestId("part-scan-reorder")).toBeNull();
    cleanup();
    const viewer = await createRig(14_510, { role: "viewer", systemWrites: true });
    const v = await shelf(viewer);
    render(<viewer.App path={scanPath(v.belt)}>{ROUTES}</viewer.App>);
    await screen.findByTestId("part", {}, SLOW);
    expect(screen.queryByTestId("part-scan-reorder")).toBeNull();
  });
});
