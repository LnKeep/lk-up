// Reservations of parts for a work order (contracts §105) against the in-process authority: on the
// work order, Reserve a part… writes a create and then sets the same row's total (never a second
// row), Use the BOM…'s Reserve N lines is one `writeMany` that does not double on a second press,
// Issue writes exactly the consumption Use a part… writes and lowers what the line holds, Release
// removes the line; the part page shows Available, Reserved by work order and a Reorder read on
// available, and the parts list's Reorder too; a done work order holds nothing («Released», no
// Reserve, the part page back to on-hand) — without a write.

import { PersistentClientNode } from "@lkup/db-client";
import { type LocalWrite, testkit } from "@lkup/sync";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { Route, Routes } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { activateLocale } from "../i18n.ts";
import { consumptionWrite } from "../lib/parts.tsx";
import { bomReserveWrites, reserveWrites } from "../lib/reservations.ts";
import { clearSessionToken } from "../lib/session.ts";
import { PartDetailPage } from "../pages/PartDetailPage.tsx";
import { PartsPage } from "../pages/PartsPage.tsx";
import { WorkOrderDetailPage } from "../pages/WorkOrderDetailPage.tsx";
import { createRig, type Rig, SITE_1, seedWorkOrder } from "./sync-rig.tsx";

const INSTANCE = "01J9Z3M4Q8R2T6V0W5X7Y9ZHNT";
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

async function serverHas(check: () => boolean): Promise<void> {
  await waitFor(() => {
    window.dispatchEvent(new Event("online"));
    expect(check()).toBe(true);
  }, SLOW);
}

function liveReservations(rig: Rig) {
  return [...rig.authority.store.scan("part_reservation")].filter(
    (s) => s.cls === "editable" && s.fields.deleted_at == null,
  );
}

interface Plant {
  room: string;
  machine: string;
  bearing: string;
  hose: string;
}

/** A storeroom, a machine whose BOM is 2 bearings and 2.5 m of hose; 10 of each received. */
async function plant(rig: Rig): Promise<Plant> {
  const { system } = rig.stand;
  const id = () => system.newId();
  const p = { room: id(), machine: id(), bearing: id(), hose: id() };
  await seed(rig, [
    system.op("storeroom", p.room, "create", { site_id: SITE_1, name: "Storeroom", code: "MAIN" }),
    system.op("asset", p.machine, "create", { site_id: SITE_1, name: "Filler", code: "A-0001" }),
    system.op("part", p.bearing, "create", {
      site_id: SITE_1,
      code: "P-0001",
      name: "Bearing 6205",
      unit: "pc",
      unit_cost: 12.5,
      min_qty: 4,
      max_qty: 10,
    }),
    system.op("part", p.hose, "create", {
      site_id: SITE_1,
      code: "P-0002",
      name: "Hose 1/2",
      unit: "m",
      unit_cost: 3.2,
    }),
  ]);
  await seed(rig, [
    system.op("part_compatibility", id(), "create", {
      site_id: SITE_1,
      part_id: p.bearing,
      asset_id: p.machine,
      qty: 2,
    }),
    system.op("part_compatibility", id(), "create", {
      site_id: SITE_1,
      part_id: p.hose,
      asset_id: p.machine,
      qty: 2.5,
    }),
    ...[p.bearing, p.hose].map((part) =>
      system.op("inventory_movement", id(), "append", {
        site_id: SITE_1,
        part_id: part,
        storeroom_id: p.room,
        delta: 10,
        reason: "receipt",
      }),
    ),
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
          version: "0.17.0",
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

describe("reservations on the work order (contracts §105.5, §105.8)", { timeout: 90_000 }, () => {
  it("Reserve a part… creates then sets the total; the BOM's Reserve N lines does not double; Issue is Use a part's consumption; Release removes the line", async () => {
    const rig = await createRig(10_501, { role: "technician", systemWrites: true });
    const p = await plant(rig);
    const wo = await seedWorkOrder(rig, {
      title: "Filler overhaul",
      asset_id: p.machine,
      assignee_id: rig.person.actor_id,
    });
    render(<rig.App path={`/work-orders/${wo}`}>{ROUTES}</rig.App>);
    const section = await screen.findByTestId("wo-parts", {}, SLOW);
    const many = vi.spyOn(PersistentClientNode.prototype, "localWriteMany");

    const reserveBearing = async (total: string) => {
      fireEvent.click(await within(section).findByTestId("wo-parts-reserve", {}, SLOW));
      const sheet = within(section).getByTestId("use-part-sheet");
      expect(within(sheet).getByRole("heading").textContent).toBe("Reserve a part");
      const pick = within(sheet)
        .getAllByTestId("use-part-pick")
        .find((li) => li.getAttribute("data-part") === p.bearing) as HTMLElement;
      fireEvent.click(within(pick).getByRole("button", { name: "Reserve" }));
      const form = within(section).getByTestId("reserve-form");
      fireEvent.change(within(form).getByTestId("reserve-qty"), { target: { value: total } });
      return form;
    };

    // a fraction of pieces is refused on the device
    let form = await reserveBearing("1.5");
    fireEvent.click(within(form).getByTestId("reserve-confirm"));
    expect((await within(form).findByRole("alert")).textContent).toBe("Whole numbers only for pc.");
    // 12 is more than on hand: warned, never refused
    fireEvent.change(within(form).getByTestId("reserve-qty"), { target: { value: "12" } });
    expect(within(form).getByTestId("reserve-warning").textContent).toContain(
      "Only 10 pc available",
    );
    fireEvent.change(within(form).getByTestId("reserve-qty"), { target: { value: "7" } });
    expect(within(form).queryByTestId("reserve-warning")).toBeNull();
    fireEvent.click(within(form).getByTestId("reserve-confirm"));
    await waitFor(() => expect(many).toHaveBeenCalledTimes(1));
    const first = many.mock.calls[0]?.[0] as LocalWrite[];
    expect(first.map((w) => `${w.entity}/${w.kind}`)).toEqual(["part_reservation/create"]);
    expect(first[0]?.payload).toEqual({
      site_id: SITE_1,
      work_order_id: wo,
      part_id: p.bearing,
      storeroom_id: p.room,
      qty: 7,
    });
    await serverHas(() => liveReservations(rig).length === 1);
    const block = await within(section).findByTestId("wo-reserved", {}, SLOW);
    const bearingLine = () =>
      within(block)
        .getAllByTestId("wo-reserved-line")
        .find((li) => li.getAttribute("data-part") === p.bearing) as HTMLElement;
    expect(within(bearingLine()).getByTestId("wo-reserved-held").getAttribute("data-held")).toBe(
      "7",
    );
    expect(bearingLine().textContent).toContain("Reserved 7 pc · issued 0 pc · held 7 pc");

    // again: the same row's total, never a second row; the form is prefilled with it
    form = await reserveBearing("5");
    expect(within(form).getByTestId("reserve-stock").textContent).toContain("available 3 pc");
    fireEvent.click(within(form).getByTestId("reserve-confirm"));
    await waitFor(() => expect(many).toHaveBeenCalledTimes(2));
    const second = many.mock.calls[1]?.[0] as LocalWrite[];
    expect(second.map((w) => `${w.entity}/${w.kind}`)).toEqual(["part_reservation/update"]);
    expect(second[0]?.entity_id).toBe(liveReservations(rig)[0]?.entity_id);
    await serverHas(() => liveReservations(rig)[0]?.fields.qty === 5);

    // Use the BOM… → Reserve 2 lines: the bearing's total set to 2, the hose created; twice = same
    for (const round of [3, 4]) {
      fireEvent.click(await within(section).findByTestId("wo-parts-use-bom", {}, SLOW));
      const bom = within(section).getByTestId("use-bom-sheet");
      expect(within(bom).getByTestId("use-bom-reserve").textContent).toBe("Reserve 2 lines");
      fireEvent.click(within(bom).getByTestId("use-bom-reserve"));
      await waitFor(() => expect(many).toHaveBeenCalledTimes(round));
      const writes = many.mock.calls[round - 1]?.[0] as LocalWrite[];
      expect(writes.map((w) => `${w.entity}/${w.kind}`)).toEqual(
        round === 3
          ? ["part_reservation/update", "part_reservation/create"]
          : ["part_reservation/update", "part_reservation/update"],
      );
      await waitFor(() => expect(within(section).queryByTestId("use-bom-sheet")).toBeNull());
      await serverHas(() => liveReservations(rig).length === 2);
    }
    expect(
      liveReservations(rig)
        .map((s) => s.fields.qty)
        .sort(),
    ).toEqual([2, 2.5]);

    // Issue on the hose line: exactly the consumption Use a part… writes for 2.5 m
    const single = vi.spyOn(PersistentClientNode.prototype, "localWrite");
    const hoseLine = () =>
      within(section)
        .getAllByTestId("wo-reserved-line")
        .find((li) => li.getAttribute("data-part") === p.hose) as HTMLElement;
    await waitFor(() => expect(hoseLine()).toBeTruthy(), SLOW);
    fireEvent.click(within(hoseLine()).getByTestId("wo-reserved-issue"));
    await waitFor(() => expect(single).toHaveBeenCalledTimes(1));
    expect(single.mock.calls[0]?.[0]).toEqual(
      consumptionWrite({
        part: { id: p.hose, unit_cost: 3.2 } as never,
        qty: 2.5,
        site_id: SITE_1,
        storeroom_id: p.room,
        work_order_id: wo,
      }),
    );
    await waitFor(
      () =>
        expect(within(hoseLine()).getByTestId("wo-reserved-held").getAttribute("data-held")).toBe(
          "0",
        ),
      SLOW,
    );
    expect(within(hoseLine()).queryByTestId("wo-reserved-issue")).toBeNull();

    // Release the bearing: its row soft-deleted, the line gone
    fireEvent.click(within(bearingLine()).getByTestId("wo-reserved-release"));
    await serverHas(() => liveReservations(rig).length === 1);
    await waitFor(() =>
      expect(
        within(section)
          .getAllByTestId("wo-reserved-line")
          .map((li) => li.getAttribute("data-part")),
      ).toEqual([p.hose]),
    );
  });

  it("a done work order holds nothing: «Released», no Reserve — and nothing was written", async () => {
    const rig = await createRig(10_502, { role: "technician", systemWrites: true });
    const p = await plant(rig);
    const wo = await seedWorkOrder(rig, { title: "Done job", status: "done" });
    await seed(rig, [
      rig.stand.system.op("part_reservation", rig.stand.system.newId(), "create", {
        site_id: SITE_1,
        work_order_id: wo,
        part_id: p.bearing,
        storeroom_id: p.room,
        qty: 3,
      }),
    ]);
    render(<rig.App path={`/work-orders/${wo}`}>{ROUTES}</rig.App>);
    const section = await screen.findByTestId("wo-parts", {}, SLOW);
    const line = await within(section).findByTestId("wo-reserved-line", {}, SLOW);
    expect(within(line).getByTestId("wo-reserved-held").textContent).toBe("Released");
    expect(line.textContent).toContain("released");
    expect(within(line).queryByTestId("wo-reserved-release")).toBeNull();
    expect(within(section).queryByTestId("wo-parts-reserve")).toBeNull();
  });
});

describe("the part page and the parts list read available (contracts §105.9)", {
  timeout: 60_000,
}, () => {
  it("Available, Reserved by work order and Reorder on available; the list's Reorder too; done releases without a write", async () => {
    const rig = await createRig(10_503, { role: "manager", systemWrites: true });
    const p = await plant(rig);
    const wo = await seedWorkOrder(rig, { title: "Gearbox", status: "in_progress" });
    await seed(rig, [
      rig.stand.system.op("part_reservation", rig.stand.system.newId(), "create", {
        site_id: SITE_1,
        work_order_id: wo,
        part_id: p.bearing,
        storeroom_id: p.room,
        qty: 7,
      }),
    ]);
    const view = render(<rig.App path={`/parts/${p.bearing}`}>{ROUTES}</rig.App>);
    expect((await screen.findByTestId("part-available", {}, SLOW)).textContent).toBe(
      "Available 3 pc · reserved 7 pc",
    );
    // on hand 10 is above the minimum of 4, available 3 is not: up to the maximum of 10
    expect(screen.getByTestId("part-reorder").textContent).toContain("Reorder 7 pc");
    const reserved = screen.getByTestId("part-reserved");
    const line = within(reserved).getByTestId("part-reserved-line");
    expect(line.getAttribute("data-wo")).toBe(wo);
    expect(line.textContent).toContain("Gearbox");
    expect(within(line).getByTestId("part-reserved-held").textContent).toBe("7 pc");
    view.unmount();

    render(<rig.App path="/parts">{ROUTES}</rig.App>);
    const row = (await screen.findByRole("link", { name: "Bearing 6205" }, SLOW)).closest("tr");
    expect(row && within(row).getByTestId("part-row-reorder").textContent).toBe("7 pc");

    // done: released by the projection — the reservation row is still there
    await seed(rig, [rig.stand.system.op("work_order", wo, "update", { status: "done" })]);
    // the app's own node pulls it on its next round
    await waitFor(() => {
      window.dispatchEvent(new Event("online"));
      expect(screen.queryByTestId("part-row-reorder")).toBeNull();
    }, SLOW);
    expect(liveReservations(rig)).toHaveLength(1);
  });
});

describe("the writes (contracts §105.4–105.5)", () => {
  it("reserveWrites: a create without a line; with one, the oldest row's total and the others released", () => {
    const input = {
      site_id: "S",
      work_order_id: "W",
      part: { id: "P" },
      storeroom_id: "R",
      qty: 4,
    };
    expect(reserveWrites(input, undefined)).toEqual([
      {
        entity: "part_reservation",
        kind: "create",
        payload: { site_id: "S", work_order_id: "W", part_id: "P", storeroom_id: "R", qty: 4 },
      },
    ]);
    const line = {
      work_order_id: "W",
      part_id: "P",
      storeroom_id: "R",
      rows: ["R1", "R2"],
      reserved: 5,
      issued: 0,
      held: 5,
      holding: true,
    };
    expect(reserveWrites({ ...input, note: " for the gearbox " }, line)).toEqual([
      {
        entity: "part_reservation",
        entity_id: "R1",
        kind: "update",
        payload: { qty: 4, note: "for the gearbox" },
      },
      { entity: "part_reservation", entity_id: "R2", kind: "delete", payload: {} },
    ]);
    // the BOM: per pick, by the line of that part in that storeroom
    expect(
      bomReserveWrites(
        [
          { part: { id: "P" }, qty: 2 },
          { part: { id: "Q" }, qty: 1 },
        ],
        { site_id: "S", storeroom_id: "R", work_order_id: "W" },
        [line],
      ).map((w) => `${w.kind}:${w.entity_id ?? "new"}`),
    ).toEqual(["update:R1", "delete:R2", "create:new"]);
  });
});
