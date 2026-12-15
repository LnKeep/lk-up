// Nested PM on the web (contracts §98.2): the schedule form's **Absorbs** offers the shorter
// calendar schedules of the same asset only; ticking one and saving writes one update with
// `absorbs_ids`; the PM list shows «absorbed by Monthly service» on the absorbed one; a technician
// sees no form.

import { testkit } from "@lkup/sync";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { Route, Routes } from "react-router";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { activateLocale } from "../i18n.ts";
import { clearSessionToken } from "../lib/session.ts";
import { endOfDayMs } from "../lib/wo-form.ts";
import { PmPage } from "../pages/PmPage.tsx";
import { PmSchedulePage } from "../pages/PmSchedulePage.tsx";
import { createRig, type Rig, SITE_1 } from "./sync-rig.tsx";

const { pushAccepted } = testkit;

function renderAt(rig: Rig, path: string) {
  return render(
    <rig.App path={path}>
      <Routes>
        <Route path="/pm" element={<PmPage />} />
        <Route path="/pm/:id" element={<PmSchedulePage />} />
      </Routes>
    </rig.App>,
  );
}

/** Two assets; on the first a monthly, a weekly and a yearly schedule; on the second a weekly. */
async function seed(rig: Rig) {
  const { system } = rig.stand;
  const conveyor = system.newId();
  const press = system.newId();
  const ids = {
    monthly: system.newId(),
    weekly: system.newId(),
    yearly: system.newId(),
    pressWeekly: system.newId(),
  };
  const schedule = (id: string, title: string, asset: string, unit: string) =>
    system.op("pm_schedule", id, "create", {
      site_id: SITE_1,
      asset_id: asset,
      title,
      interval_count: 1,
      interval_unit: unit,
      start_at: endOfDayMs("2026-10-05", "UTC"),
    });
  await pushAccepted(rig.authority, system, [
    await system.op("asset", conveyor, "create", { site_id: SITE_1, name: "Conveyor 3" }),
    await system.op("asset", press, "create", { site_id: SITE_1, name: "Press 1" }),
    await schedule(ids.monthly, "Monthly service", conveyor, "month"),
    await schedule(ids.weekly, "Weekly lube", conveyor, "week"),
    await schedule(ids.yearly, "Yearly overhaul", conveyor, "year"),
    await schedule(ids.pressWeekly, "Press weekly", press, "week"),
  ]);
  rig.clock.advance(1000);
  await rig.loop.syncNow();
  return ids;
}

describe("nested PM on the web (contracts §98.2)", () => {
  beforeEach(async () => {
    await activateLocale("en");
  });
  afterEach(() => {
    clearSessionToken();
  });

  it("Absorbs offers the shorter schedules of the asset; saving writes absorbs_ids; the list says «absorbed by»", async () => {
    const rig = await createRig(980, "manager");
    const ids = await seed(rig);
    const view = renderAt(rig, `/pm/${ids.monthly}`);
    const form = await screen.findByRole("form", { name: "PM schedule" });
    const field = within(form).getByTestId("pm-absorbs");
    const options = within(field).getAllByTestId("pm-absorbs-option");
    expect(options.map((o) => o.textContent)).toEqual(["Weekly lube"]);
    fireEvent.click(within(field).getByLabelText("Weekly lube"));
    fireEvent.click(within(form).getByRole("button", { name: "Save changes" }));
    expect(await within(form).findByText("Saved.")).toBeTruthy();
    await waitFor(() =>
      expect(rig.authority.store.get("pm_schedule", ids.monthly)?.fields.absorbs_ids).toEqual([
        ids.weekly,
      ]),
    );
    const updates = rig.authority.log.filter(
      (e) => e.op.entity_id === ids.monthly && e.op.kind === "update",
    );
    expect(updates).toHaveLength(1);
    expect(Object.keys(updates[0]?.op.payload ?? {}).filter((k) => !k.startsWith("_"))).toEqual(
      expect.arrayContaining(["absorbs_ids"]),
    );
    view.unmount();

    // the yearly may absorb the monthly and the weekly
    const yearly = renderAt(rig, `/pm/${ids.yearly}`);
    const yForm = await screen.findByRole("form", { name: "PM schedule" });
    expect(
      within(within(yForm).getByTestId("pm-absorbs"))
        .getAllByTestId("pm-absorbs-option")
        .map((o) => o.textContent),
    ).toEqual(["Monthly service", "Weekly lube"]);
    yearly.unmount();

    renderAt(rig, "/pm");
    const marks = await screen.findAllByTestId("pm-absorbed-by");
    expect(marks.map((m) => m.textContent)).toEqual(["absorbed by Monthly service"]);
    const row = marks[0]?.closest("tr");
    expect(row && within(row).getByText("Weekly lube")).toBeTruthy();
  });

  it("the weekly offers nothing to absorb", async () => {
    const rig = await createRig(981, "manager");
    const ids = await seed(rig);
    renderAt(rig, `/pm/${ids.weekly}`);
    const form = await screen.findByRole("form", { name: "PM schedule" });
    expect(within(form).getByTestId("pm-absorbs-none").textContent).toBe(
      "No shorter schedule of this asset to absorb.",
    );
  });
});
