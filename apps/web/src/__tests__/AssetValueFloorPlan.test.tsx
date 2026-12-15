// The asset's value and the floor plan in the app (contracts §102), against the in-process
// authority on the real matrix: a manager fills Purchase and value on the asset form (one update,
// the numbers as numbers), the asset page shows the current value and the maintenance so far, an
// operator sees no money; Reports lists the asset in Assets value; the location page draws the
// pins with the asset's lamp, Enter on a pin opens the asset, a manager moves a pin with the arrow
// keys and removes it, a technician gets no Edit pins.

import { testkit } from "@lkup/sync";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { Route, Routes } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { activateLocale } from "../i18n.ts";
import { clearSessionToken } from "../lib/session.ts";
import { AssetDetailPage } from "../pages/AssetDetailPage.tsx";
import { AssetFormPage } from "../pages/AssetFormPage.tsx";
import { LocationDetailPage } from "../pages/LocationDetailPage.tsx";
import { ReportsPage } from "../pages/ReportsPage.tsx";
import { createRig, type Rig, SITE_1, seedWorkOrder } from "./sync-rig.tsx";

const { pushAccepted } = testkit;
const SLOW = { timeout: 10_000 };
const DAY = 86_400_000;
const PLAN_SHA = "a".repeat(64);

function renderAt(rig: Rig, path: string) {
  return render(
    <rig.App path={path}>
      <Routes>
        <Route path="/assets/:id" element={<AssetDetailPage />} />
        <Route path="/assets/:id/edit" element={<AssetFormPage />} />
        <Route path="/locations/:id" element={<LocationDetailPage />} />
        <Route path="/reports" element={<ReportsPage />} />
      </Routes>
    </rig.App>,
  );
}

async function seed(
  rig: Rig,
  entity: string,
  payload: Record<string, unknown>,
  kind: "create" | "append" = "create",
): Promise<string> {
  const { system } = rig.stand;
  const id = system.newId();
  await pushAccepted(rig.authority, system, [await system.op(entity, id, kind, payload)]);
  rig.clock.advance(1000);
  await rig.loop.syncNow();
  return id;
}

function fields(rig: Rig, entity: string, id: string): Record<string, unknown> {
  const s = rig.authority.store.get(entity, id);
  return s ? { ...s.fields } : {};
}

/** A day 380 days ago: twelve whole months used in any zone. */
function yearAndHalfMonthAgo(): string {
  return new Date(Date.now() - 380 * DAY).toISOString().slice(0, 10);
}

beforeEach(async () => {
  await activateLocale("en");
  vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(null, { status: 404 }));
});
afterEach(() => {
  vi.restoreAllMocks();
  clearSessionToken();
});

describe("the asset's value (contracts §102.3, §102.4)", { timeout: 60_000 }, () => {
  it("a manager fills Purchase and value; the page shows the value and the maintenance so far", async () => {
    const rig = await createRig(10230, "manager");
    const press = await seed(rig, "asset", { site_id: SITE_1, name: "Press", code: "A-0101" });
    // a done work order of the press: 90 min at 40 / h and 250 of other costs
    const wo = await seedWorkOrder(rig, { title: "Belt", asset_id: press, status: "done" });
    await seed(
      rig,
      "labor_entry",
      {
        site_id: SITE_1,
        work_order_id: wo,
        person_id: rig.person.actor_id,
        minutes: 90,
        rate_at: 40,
        worked_on: Date.now(),
        by: rig.stand.system.actor.actor_id,
        at: Date.now(),
      },
      "append",
    );
    await seed(
      rig,
      "additional_cost",
      {
        site_id: SITE_1,
        work_order_id: wo,
        amount: 250,
        label: "Crane",
        by: rig.stand.system.actor.actor_id,
        at: Date.now(),
      },
      "append",
    );
    const bought = yearAndHalfMonthAgo();
    const view = renderAt(rig, `/assets/${press}/edit`);
    const form = await screen.findByTestId("asset-form", {}, SLOW);
    fireEvent.change(within(form).getByTestId("asset-purchase-cost"), {
      target: { value: "1200,005" },
    });
    fireEvent.change(within(form).getByTestId("asset-expected-life"), { target: { value: "0" } });
    fireEvent.click(within(form).getByRole("button", { name: "Save" }));
    expect(await within(form).findByText("Up to 2 decimal places.")).toBeTruthy();
    expect(within(form).getByText("A whole number of months from 1 to 1200.")).toBeTruthy();
    fireEvent.change(within(form).getByTestId("asset-purchase-cost"), {
      target: { value: "1 200,00" },
    });
    fireEvent.change(within(form).getByTestId("asset-expected-life"), { target: { value: "24" } });
    fireEvent.change(within(form).getByTestId("asset-purchase-date"), {
      target: { value: bought },
    });
    fireEvent.click(within(form).getByRole("button", { name: "Save" }));
    await rig.loop.syncNow();
    await waitFor(
      () =>
        expect(fields(rig, "asset", press)).toMatchObject({
          purchase_cost: 1200,
          purchase_date: bought,
          expected_life_months: 24,
        }),
      SLOW,
    );
    view.unmount();

    renderAt(rig, `/assets/${press}`);
    const section = await screen.findByTestId("asset-value", {}, SLOW);
    expect(within(section).getByTestId("asset-value-cost").textContent).toBe("$1,200.00");
    expect(within(section).getByTestId("asset-current-value").textContent).toContain("$600.00");
    expect(within(section).getByTestId("asset-current-value").textContent).toContain(
      "12 of 24 months used",
    );
    const spent = within(section).getByTestId("asset-maintenance").textContent ?? "";
    expect(spent).toContain("$310.00");
    expect(spent).toContain("26% of the purchase cost");
    expect(spent).toContain("Labour $60.00 · Parts $0.00 · Other $250.00");
  });

  it("an operator sees no money; a technician without the facts is told what to add", async () => {
    const op = await createRig(10231, "operator");
    const asset = await seed(op, "asset", {
      site_id: SITE_1,
      name: "Oven",
      purchase_cost: 900,
      purchase_date: "2025-01-01",
      expected_life_months: 60,
    });
    const first = renderAt(op, `/assets/${asset}`);
    await screen.findByTestId("asset", {}, SLOW);
    expect(screen.queryByTestId("asset-value")).toBeNull();
    first.unmount();

    const tech = await createRig(10232, "technician");
    const bare = await seed(tech, "asset", { site_id: SITE_1, name: "Saw" });
    renderAt(tech, `/assets/${bare}`);
    const section = await screen.findByTestId("asset-value", {}, SLOW);
    expect(within(section).getByTestId("asset-value-missing").textContent).toContain(
      "Add the purchase cost, date and expected life to see the current value.",
    );
    expect(within(section).queryByRole("link", { name: "Edit" })).toBeNull();
  });

  it("Reports: the Assets value block lists the assets with the three facts, the others as the gap", async () => {
    const rig = await createRig(10233, "manager");
    await seed(rig, "asset", {
      site_id: SITE_1,
      name: "Press",
      code: "A-0201",
      purchase_cost: 1200,
      purchase_date: yearAndHalfMonthAgo(),
      expected_life_months: 24,
    });
    await seed(rig, "asset", { site_id: SITE_1, name: "Lathe", code: "A-0202" });
    renderAt(rig, "/reports");
    const block = await screen.findByTestId("report-asset-value", {}, SLOW);
    await waitFor(() => expect(within(block).getByText("A-0201 · Press")).toBeTruthy(), SLOW);
    const row = within(block).getByText("A-0201 · Press").closest("tr");
    expect(row?.textContent).toContain("1200.00");
    expect(row?.textContent).toContain("600.00");
    expect(within(block).queryByText(/Lathe/)).toBeNull();
    expect(within(block).getByTestId("report-note").textContent).toContain(
      "1 asset has no purchase cost, date or expected life and is left out",
    );
  });
});

describe("the floor plan (contracts §102.6, §102.7)", { timeout: 60_000 }, () => {
  async function plant(rig: Rig) {
    const hall = await seed(rig, "location", {
      site_id: SITE_1,
      name: "Hall",
      plan_blob_sha: PLAN_SHA,
    });
    const press = await seed(rig, "asset", {
      site_id: SITE_1,
      name: "Press",
      code: "A-0301",
      location_id: hall,
    });
    const oven = await seed(rig, "asset", {
      site_id: SITE_1,
      name: "Oven",
      code: "A-0302",
      location_id: hall,
      status: "down",
    });
    const pin = await seed(rig, "floor_plan_pin", {
      site_id: SITE_1,
      location_id: hall,
      asset_id: press,
      x: 20,
      y: 30,
    });
    await seed(rig, "floor_plan_pin", {
      site_id: SITE_1,
      location_id: hall,
      asset_id: oven,
      x: 70,
      y: 60,
    });
    return { hall, press, oven, pin };
  }

  it("pins carry the asset's lamp; an open work order turns a running asset amber; Enter opens it", async () => {
    const rig = await createRig(10234, "technician");
    const p = await plant(rig);
    await seedWorkOrder(rig, { title: "Leak", asset_id: p.press, status: "in_progress" });
    renderAt(rig, `/locations/${p.hall}`);
    const plan = await screen.findByTestId("location-plan", {}, SLOW);
    await waitFor(() => expect(within(plan).getAllByTestId("plan-pin")).toHaveLength(2), SLOW);
    const press = within(plan).getByRole("button", { name: "A-0301 · Press: Open work" });
    expect(press.getAttribute("data-lamp")).toBe("warn");
    expect(press.style.left).toBe("20%");
    const oven = within(plan).getByRole("button", { name: "A-0302 · Oven: Stopped" });
    expect(oven.getAttribute("data-lamp")).toBe("stop");
    // the lamps are the Lamp component's (the tokens, so themes and colour-blind lamps follow)
    expect(oven.querySelector(".ui-lamp--stop")).toBeTruthy();
    // a technician reads the plan but edits nothing
    expect(within(plan).queryByTestId("plan-edit-pins")).toBeNull();
    fireEvent.click(press);
    expect(await screen.findByTestId("asset", {}, SLOW)).toBeTruthy();
  });

  it("a manager moves a pin with the arrow keys and removes it; a location without a plan offers Add", async () => {
    const rig = await createRig(10235, "manager");
    const p = await plant(rig);
    const bare = await seed(rig, "location", { site_id: SITE_1, name: "Yard" });
    const view = renderAt(rig, `/locations/${p.hall}`);
    const plan = await screen.findByTestId("location-plan", {}, SLOW);
    fireEvent.click(within(plan).getByTestId("plan-edit-pins"));
    const press = await within(plan).findByRole("button", { name: "A-0301 · Press: Running" });
    fireEvent.keyDown(press, { key: "ArrowRight" });
    fireEvent.keyDown(press, { key: "ArrowDown", shiftKey: true });
    await rig.loop.syncNow();
    await waitFor(
      () => expect(fields(rig, "floor_plan_pin", p.pin)).toMatchObject({ x: 21 }),
      SLOW,
    );
    fireEvent.keyDown(within(plan).getByRole("button", { name: "A-0301 · Press: Running" }), {
      key: "ArrowDown",
      shiftKey: true,
    });
    await rig.loop.syncNow();
    await waitFor(
      () => expect(fields(rig, "floor_plan_pin", p.pin)).toMatchObject({ x: 21, y: 40 }),
      SLOW,
    );
    // every asset here has a pin
    expect(within(plan).getByTestId("plan-place-asset").textContent).toContain(
      "Every asset here has a pin",
    );
    fireEvent.click(within(plan).getByTestId("plan-remove-pin"));
    await rig.loop.syncNow();
    await waitFor(
      () => expect(fields(rig, "floor_plan_pin", p.pin).deleted_at).not.toBeUndefined(),
      SLOW,
    );
    await waitFor(() => expect(within(plan).getAllByTestId("plan-pin")).toHaveLength(1), SLOW);
    view.unmount();

    renderAt(rig, `/locations/${bare}`);
    const empty = await screen.findByTestId("location-plan", {}, SLOW);
    expect(within(empty).getByTestId("plan-add").textContent).toBe("Add a floor plan…");
    expect(within(empty).queryByTestId("plan-viewport")).toBeNull();
  });
});
