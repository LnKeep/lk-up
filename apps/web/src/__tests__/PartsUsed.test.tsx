// Consumption from a work order (contracts §36): the Parts used section of the work order page —
// Use a part… with the machine's compatible parts first and a search over the site's parts, the
// quantity (whole pieces), the warning when the replica's stock would go negative (never a
// refusal), the lines with their cost, the totals and the parts cost, Return… bounded by what the
// work order holds; nothing for an operator. From the part page, Use in a work order… lists the
// person's own open work orders first. A `stock_negative` notification opens the part. All against
// the in-process authority on the real matrix, the storeroom written by the stand's system.

import { testkit } from "@lkup/sync";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { Route, Routes } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { activateLocale } from "../i18n.ts";
import { clearSessionToken } from "../lib/session.ts";
import { NotificationsPage } from "../pages/NotificationsPage.tsx";
import { PartDetailPage } from "../pages/PartDetailPage.tsx";
import { WorkOrderDetailPage } from "../pages/WorkOrderDetailPage.tsx";
import { createRig, type Rig, SITE_1, seedWorkOrder } from "./sync-rig.tsx";

const INSTANCE = "01J9Z3M4Q8R2T6V0W5X7Y9ZHNT";
/** Writes sign ops and touch the database: give the server more than a second. */
const SLOW = { timeout: 10_000 };

const ROUTES = (
  <Routes>
    <Route path="/work-orders/:id" element={<WorkOrderDetailPage />} />
    <Route path="/parts/:id" element={<PartDetailPage />} />
    <Route path="/notifications" element={<NotificationsPage />} />
  </Routes>
);

/** Records written by the stand's system (the server, or a manager the test is not). */
async function seed(rig: Rig, ops: Array<Promise<Awaited<ReturnType<testkit.TestNode["op"]>>>>) {
  const { system } = rig.stand;
  await testkit.pushAccepted(rig.authority, system, await Promise.all(ops));
  rig.clock.advance(1000);
  await rig.loop.syncNow();
}

function part(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    site_id: SITE_1,
    name: "Bearing 6205-2RS",
    code: "P-0007",
    unit: "pc",
    unit_cost: 12.5,
    min_qty: 2,
    bin: "A-01",
    ...extra,
  };
}

function movementsOf(rig: Rig) {
  return [...rig.authority.store.scan("inventory_movement")].filter((s) => s.cls === "row");
}

/** The section writes through the provider's own node: wake its loop and wait for the server. */
async function serverHas(check: () => boolean): Promise<void> {
  await waitFor(() => {
    window.dispatchEvent(new Event("online"));
    expect(check()).toBe(true);
  }, SLOW);
}

interface Plant {
  room: string;
  bearing: string;
  seal: string;
  machine: string;
}

/** The storeroom, a machine, a compatible bearing with one in stock and an unrelated seal. */
async function plant(rig: Rig): Promise<Plant> {
  const { system } = rig.stand;
  const room = system.newId();
  const bearing = system.newId();
  const seal = system.newId();
  const machine = system.newId();
  await seed(rig, [
    system.op("storeroom", room, "create", { site_id: SITE_1, name: "Storeroom", code: "MAIN" }),
    system.op("asset", machine, "create", {
      site_id: SITE_1,
      name: "Rotary filler",
      code: "A-0001",
    }),
    system.op("part", bearing, "create", part()),
    system.op(
      "part",
      seal,
      "create",
      part({ name: "Seal 40x62x7", code: "P-0002", bin: "A-05", unit_cost: 6.4, min_qty: null }),
    ),
    system.op("part_compatibility", system.newId(), "create", {
      site_id: SITE_1,
      part_id: bearing,
      asset_id: machine,
    }),
  ]);
  await seed(rig, [
    system.op("inventory_movement", system.newId(), "append", {
      site_id: SITE_1,
      part_id: bearing,
      storeroom_id: room,
      delta: 1,
      reason: "receipt",
      unit_cost_at: 12.5,
    }),
    system.op("inventory_movement", system.newId(), "append", {
      site_id: SITE_1,
      part_id: seal,
      storeroom_id: room,
      delta: 4,
      reason: "receipt",
      unit_cost_at: 6.4,
    }),
  ]);
  return { room, bearing, seal, machine };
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

describe("Parts used on a work order (contracts §36)", { timeout: 60_000 }, () => {
  it("Use a part…: compatible first, the warning, one consumption append; the lines, totals and parts cost; Return… bounded by what the work order holds", async () => {
    const rig = await createRig(3600, { role: "technician", systemWrites: true });
    const p = await plant(rig);
    const wo = await seedWorkOrder(rig, {
      title: "Rotor bearing noisy",
      asset_id: p.machine,
      assignee_id: rig.person.actor_id,
    });
    render(<rig.App path={`/work-orders/${wo}`}>{ROUTES}</rig.App>);
    expect(
      await screen.findByRole("heading", { level: 1, name: "Rotor bearing noisy" }),
    ).toBeTruthy();
    const section = await screen.findByTestId("wo-parts");
    expect(within(section).getByRole("heading", { name: "Parts used" })).toBeTruthy();
    expect(section.textContent).toContain("No parts taken for this work order yet.");

    // The picker: the machine's compatible bearing first, with its stock; the seal by search.
    fireEvent.click(await within(section).findByTestId("wo-parts-use", {}, SLOW));
    const sheet = within(section).getByTestId("use-part-sheet");
    const compatible = within(sheet).getByTestId("use-part-compatible");
    const picks = within(compatible).getAllByTestId("use-part-pick");
    expect(picks.map((li) => li.getAttribute("data-part"))).toEqual([p.bearing]);
    expect(within(picks[0] as HTMLElement).getByTestId("part-stock").textContent).toContain("1 pc");
    fireEvent.change(within(sheet).getByTestId("use-part-search"), { target: { value: "seal" } });
    const matches = within(sheet).getByTestId("use-part-matches");
    expect(
      within(matches)
        .getAllByTestId("use-part-pick")
        .map((li) => li.getAttribute("data-part")),
    ).toEqual([p.seal]);
    fireEvent.change(within(sheet).getByTestId("use-part-search"), { target: { value: "zzz" } });
    expect(sheet.textContent).toContain("No part of this site matches.");

    // Take the bearing: 1 by default; 1.5 is refused for pieces; 2 warns but goes through.
    fireEvent.click(within(picks[0] as HTMLElement).getByRole("button", { name: "Use" }));
    const form = within(section).getByTestId("use-part-form");
    const qty = within(form).getByTestId("use-part-qty") as HTMLInputElement;
    expect(qty.value).toBe("1");
    expect(within(section).queryByTestId("use-part-warning")).toBeNull();
    fireEvent.change(qty, { target: { value: "1.5" } });
    fireEvent.click(within(form).getByTestId("use-part-confirm"));
    expect((await within(form).findByRole("alert")).textContent).toBe("Whole numbers only for pc.");
    fireEvent.change(qty, { target: { value: "2" } });
    expect(within(form).getByTestId("use-part-warning").textContent).toContain(
      "Only 1 pc in stock",
    );
    fireEvent.change(within(form).getByLabelText(/^Note/), {
      target: { value: "Both races worn" },
    });
    fireEvent.click(within(form).getByTestId("use-part-confirm"));
    await serverHas(() => movementsOf(rig).some((m) => m.fields.reason === "consumption"));
    const used = movementsOf(rig).find((m) => m.fields.reason === "consumption");
    expect(used?.fields).toMatchObject({
      site_id: SITE_1,
      part_id: p.bearing,
      storeroom_id: p.room,
      delta: -2,
      work_order_id: wo,
      unit_cost_at: 12.5,
      note: "Both races worn",
      by: rig.person.actor_id,
    });

    // The line, the total and the parts cost (USD from the org): 2 × 12.50.
    const line = await within(section).findByTestId("wo-parts-line", {}, SLOW);
    expect(line.getAttribute("data-part")).toBe(p.bearing);
    expect(line.getAttribute("data-reason")).toBe("consumption");
    expect(line.textContent).toContain("P-0007");
    expect(line.textContent).toContain("-2 pc");
    expect(within(line).getByTestId("wo-parts-line-cost").textContent).toBe("$25.00");
    const total = within(section).getByTestId("wo-parts-total");
    expect(within(total).getByTestId("wo-parts-total-qty").textContent).toBe("2 pc");
    expect(within(total).getByTestId("wo-parts-total-cost").textContent).toBe("$25.00");
    expect(within(section).getByTestId("wo-parts-cost").textContent).toBe("$25.00");

    // Return…: 3 is more than the work order holds; 1 goes back with reason return. A second
    // later (the rig's clock stands still), so the lines keep their order.
    rig.clock.advance(1000);
    fireEvent.click(within(line).getByTestId("wo-parts-return"));
    const back = within(section).getByTestId("return-sheet");
    const backQty = within(back).getByTestId("return-qty") as HTMLInputElement;
    expect(backQty.value).toBe("2");
    fireEvent.change(backQty, { target: { value: "3" } });
    fireEvent.click(within(back).getByTestId("return-confirm"));
    expect((await within(back).findByRole("alert")).textContent).toBe(
      "This work order holds 2 pc of it; return at most that.",
    );
    fireEvent.change(backQty, { target: { value: "1" } });
    fireEvent.click(within(back).getByTestId("return-confirm"));
    await serverHas(() => movementsOf(rig).some((m) => m.fields.reason === "return"));
    const returned = movementsOf(rig).find((m) => m.fields.reason === "return");
    expect(returned?.fields).toMatchObject({
      part_id: p.bearing,
      delta: 1,
      work_order_id: wo,
      unit_cost_at: 12.5,
    });
    await waitFor(
      () => expect(within(section).getAllByTestId("wo-parts-line")).toHaveLength(2),
      SLOW,
    );
    // newest last
    const lines = within(section).getAllByTestId("wo-parts-line");
    expect(lines.map((l) => l.getAttribute("data-reason"))).toEqual(["consumption", "return"]);
    expect(lines[1]?.textContent).toContain("+1 pc");
    expect(within(section).getByTestId("wo-parts-total-qty").textContent).toBe("1 pc");
    expect(within(section).getByTestId("wo-parts-cost").textContent).toBe("$12.50");
  });

  it("contracts §67: a unit price of four places shows as stored, each line to the cent, the cost the sum of the lines", async () => {
    const rig = await createRig(3604, { role: "technician", systemWrites: true });
    const p = await plant(rig);
    const wo = await seedWorkOrder(rig, {
      title: "Washers",
      asset_id: p.machine,
      assignee_id: rig.person.actor_id,
    });
    const { system } = rig.stand;
    const used = () =>
      system.op("inventory_movement", system.newId(), "append", {
        site_id: SITE_1,
        part_id: p.seal,
        storeroom_id: p.room,
        delta: -3,
        reason: "consumption",
        work_order_id: wo,
        unit_cost_at: 0.0351,
      });
    await seed(rig, [used(), used()]);
    render(<rig.App path={`/work-orders/${wo}`}>{ROUTES}</rig.App>);
    const section = await screen.findByTestId("wo-parts");
    await waitFor(
      () => expect(within(section).getAllByTestId("wo-parts-line")).toHaveLength(2),
      SLOW,
    );
    const [line] = within(section).getAllByTestId("wo-parts-line");
    expect(line?.textContent).toContain("$0.0351");
    // 3 × 0.0351 = 0.1053 → $0.11 a line; the parts cost $0.22, not $0.21
    expect(within(line as HTMLElement).getByTestId("wo-parts-line-cost").textContent).toBe("$0.11");
    expect(within(section).getByTestId("wo-parts-cost").textContent).toBe("$0.22");
  });

  it("shows nothing to an operator, even on their own work order", async () => {
    const rig = await createRig(3601, { role: "operator", systemWrites: true });
    const p = await plant(rig);
    const wo = await seedWorkOrder(rig, {
      title: "Guard door",
      asset_id: p.machine,
      assignee_id: rig.person.actor_id,
    });
    render(<rig.App path={`/work-orders/${wo}`}>{ROUTES}</rig.App>);
    expect(await screen.findByRole("heading", { level: 1, name: "Guard door" })).toBeTruthy();
    // the timeline is there, the parts are not
    expect(await screen.findByTestId("wo-composer")).toBeTruthy();
    expect(screen.queryByTestId("wo-parts")).toBeNull();
    expect(screen.queryByText("Parts used")).toBeNull();
  });

  it("from the part page: Use in a work order… lists my open work orders first, then the site's, and writes the consumption", async () => {
    const rig = await createRig(3602, { role: "technician", systemWrites: true });
    const p = await plant(rig);
    const mine = await seedWorkOrder(rig, {
      title: "Mine: rotor bearing",
      assignee_id: rig.person.actor_id,
      status: "in_progress",
    });
    const other = await seedWorkOrder(rig, { title: "Other: sealer heaters" });
    await seedWorkOrder(rig, { title: "Finished: dock leveler", status: "done" });
    render(<rig.App path={`/parts/${p.bearing}`}>{ROUTES}</rig.App>);
    expect(await screen.findByRole("heading", { level: 1, name: "Bearing 6205-2RS" })).toBeTruthy();
    // a technician: no Receive/Adjust, but Use in a work order…
    expect(screen.queryByTestId("part-receive")).toBeNull();
    fireEvent.click(await screen.findByTestId("part-use", {}, SLOW));
    const sheet = screen.getByTestId("use-wo-sheet");
    const select = within(sheet).getByTestId("use-wo-select") as HTMLSelectElement;
    const groups = [...select.querySelectorAll("optgroup")].map((g) => [
      g.label,
      [...g.querySelectorAll("option")].map((o) => o.value),
    ]);
    expect(groups).toEqual([
      ["Assigned to me", [mine]],
      ["Other open work orders", [other]],
    ]);
    expect(select.textContent).not.toContain("Finished");
    // Contracts §137.3: the sheet opens on my only work order in progress
    expect(select.value).toBe(mine);

    // without a work order: refused in the sheet; then the other one, 2 of a stock of 1
    fireEvent.change(select, { target: { value: "" } });
    fireEvent.click(within(sheet).getByTestId("use-wo-confirm"));
    expect(within(sheet).getByRole("alert").textContent).toBe("Choose a work order.");
    fireEvent.change(select, { target: { value: other } });
    fireEvent.change(within(sheet).getByTestId("use-wo-qty"), { target: { value: "2" } });
    expect(within(sheet).getByTestId("use-part-warning").textContent).toContain(
      "Only 1 pc in stock",
    );
    fireEvent.click(within(sheet).getByTestId("use-wo-confirm"));
    await serverHas(() => movementsOf(rig).some((m) => m.fields.reason === "consumption"));
    expect(movementsOf(rig).find((m) => m.fields.reason === "consumption")?.fields).toMatchObject({
      part_id: p.bearing,
      storeroom_id: p.room,
      delta: -2,
      work_order_id: other,
      unit_cost_at: 12.5,
    });
    // the movement shows on the part page with the work order, the stock is −1 in red
    await waitFor(() => {
      const stock = screen.getByTestId("part-stock");
      expect(stock.textContent).toContain("-1 pc");
      expect(stock.getAttribute("data-negative")).toBe("true");
    }, SLOW);
    const moves = within(screen.getByTestId("part-movements")).getAllByTestId("movement");
    expect(moves[0]?.getAttribute("data-reason")).toBe("consumption");
    expect(moves[0]?.textContent).toContain("Other: sealer heaters");
  });

  it("a stock_negative notification reads the part's code and name and opens the part", async () => {
    const rig = await createRig(3603, { role: "manager", systemWrites: true });
    const p = await plant(rig);
    const { system } = rig.stand;
    await seed(rig, [
      system.op("notification", system.newId(), "create", {
        person_id: rig.person.actor_id,
        kind: "stock_negative",
        entity: "part",
        entity_id: p.bearing,
        params: {
          number: "P-0007",
          title: "Bearing 6205-2RS",
          stock: "-1",
          unit: "pc",
          minimum: "2",
          wo_number: "WO-3",
        },
        read_at: null,
      }),
    ]);
    // a second later: the newest first
    await seed(rig, [
      system.op("notification", system.newId(), "create", {
        person_id: rig.person.actor_id,
        kind: "stock_low",
        entity: "part",
        entity_id: p.seal,
        params: { number: "P-0002", title: "Seal 40x62x7", stock: "1", minimum: "2" },
        read_at: null,
      }),
    ]);
    render(<rig.App path="/notifications">{ROUTES}</rig.App>);
    const list = await screen.findByTestId("notification-list");
    const links = within(list).getAllByRole("link");
    expect(links.map((a) => a.textContent)).toEqual([
      expect.stringContaining("P-0002 Seal 40x62x7 is below its minimum: 1 of 2 in stock"),
      expect.stringContaining("Stock of P-0007 Bearing 6205-2RS is -1 after WO-3"),
    ]);
    expect(links.map((a) => a.getAttribute("href"))).toEqual([
      `/parts/${p.seal}`,
      `/parts/${p.bearing}`,
    ]);
    fireEvent.click(links[1] as HTMLElement);
    expect(await screen.findByRole("heading", { level: 1, name: "Bearing 6205-2RS" })).toBeTruthy();
  });
});
