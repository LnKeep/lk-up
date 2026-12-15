// The manager's home (contracts §30): the board gains Down now and Downtime · 7 days, a line
// "Done this week: N" with the Export link, and the sections Machines down (with Running again),
// PM due this week and Unassigned — all from the replica.

import { testkit } from "@lkup/sync";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { activateLocale } from "../i18n.ts";
import { clearSessionToken } from "../lib/session.ts";
import { DashboardPage } from "../pages/DashboardPage.tsx";
import { createRig, type Rig, SITE_1, seedWorkOrder } from "./sync-rig.tsx";

const { pushAccepted } = testkit;
const SLOW = { timeout: 10_000 };
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

async function seedBySystem(
  rig: Rig,
  entity: string,
  payload: Record<string, unknown>,
): Promise<string> {
  const { system } = rig.stand;
  const id = system.newId();
  await pushAccepted(rig.authority, system, [await system.op(entity, id, "create", payload)]);
  rig.clock.advance(1000);
  await rig.loop.syncNow();
  return id;
}

beforeEach(async () => {
  await activateLocale("en");
  vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(null, { status: 404 }));
});

afterEach(() => {
  vi.restoreAllMocks();
  clearSessionToken();
});

describe("the manager's home (contracts §30)", { timeout: 30_000 }, () => {
  it("counters, done this week, machines down, PM due this week and unassigned work", async () => {
    const rig = await createRig(720, "manager");
    const me = rig.person.actor_id;
    const now = Date.now();
    const filler = await seedBySystem(rig, "asset", {
      site_id: SITE_1,
      name: "Filler 3",
      code: "A-0003",
    });
    const press = await seedBySystem(rig, "asset", { site_id: SITE_1, name: "Press 1" });
    const request = await seedBySystem(rig, "request", {
      site_id: SITE_1,
      asset_id: filler,
      title: "Filler jammed",
      status: "new",
      reporter_id: null,
    });
    // The filler is down for two hours (linked to the request); the press stood 1.5 h this week.
    const stop = await seedBySystem(rig, "downtime_event", {
      site_id: SITE_1,
      asset_id: filler,
      started_at: now - 2 * HOUR,
      reason: "breakdown",
      request_id: request,
    });
    await seedBySystem(rig, "downtime_event", {
      site_id: SITE_1,
      asset_id: press,
      started_at: now - 3 * DAY,
      ended_at: now - 3 * DAY + 1.5 * HOUR,
      reason: "changeover",
    });
    const schedule = rig.stand.system.newId();
    const pm = await seedWorkOrder(rig, {
      title: "Weekly lubrication",
      type: "preventive",
      source_pm_id: schedule,
      due_at: now + 3 * DAY,
      assignee_id: me,
      asset_id: filler,
    });
    await seedWorkOrder(rig, {
      title: "Monthly heater check",
      source_pm_id: schedule,
      due_at: now + 20 * DAY,
      assignee_id: me,
    });
    const nobody = await seedWorkOrder(rig, { title: "Guard loose", priority: "high" });
    await seedWorkOrder(rig, {
      title: "Belt replaced",
      status: "done",
      closed_at: now - DAY,
      assignee_id: me,
    });
    await seedWorkOrder(rig, {
      title: "Old fix",
      status: "closed",
      closed_at: now - 10 * DAY,
      assignee_id: me,
    });

    render(
      <rig.App path="/">
        <DashboardPage />
      </rig.App>,
    );
    const down = await screen.findByTestId("counter-down", {}, SLOW);
    await waitFor(() => expect(down.textContent).toBe("Down now1"));
    // 2 h ongoing + 1.5 h ended = 3.5 h in the last seven days.
    expect(screen.getByTestId("counter-downtime").textContent).toMatch(/^Downtime · 7 days3\.5 h$/);
    const foot = screen.getByTestId("home-done-week");
    expect(foot.textContent).toBe("Done this week: 1Export");
    expect(within(foot).getByRole("link", { name: "Export" }).getAttribute("href")).toBe(
      "/settings/export",
    );

    const machines = screen.getByTestId("home-machines-down");
    const row = within(machines).getByTestId("machine-down");
    expect(row.textContent).toContain("A-0003");
    expect(row.textContent).toMatch(/Down since .* · 2 h 0\d min/);
    expect(within(row).getByRole("link", { name: "Filler 3" }).getAttribute("href")).toBe(
      `/assets/${filler}`,
    );
    expect(within(row).getByRole("link", { name: /^REQ-/ }).getAttribute("href")).toBe(
      `/requests/${request}`,
    );

    const pmDue = within(screen.getByTestId("home-pm-due")).getAllByRole("listitem");
    expect(pmDue).toHaveLength(1);
    expect(pmDue[0]?.textContent).toContain("Weekly lubrication");
    expect(pmDue[0]?.textContent).toContain("Filler 3");
    expect(
      within(pmDue[0] as HTMLElement)
        .getByRole("link")
        .getAttribute("href"),
    ).toBe(`/work-orders/${pm}`);

    const unassigned = within(screen.getByTestId("home-unassigned")).getAllByRole("listitem");
    expect(unassigned.map((li) => li.textContent)).toEqual([
      expect.stringContaining("Guard loose"),
    ]);
    expect(
      within(unassigned[0] as HTMLElement)
        .getByRole("link")
        .getAttribute("href"),
    ).toBe(`/work-orders/${nobody}`);

    // Running again ends the stop through the sync queue; the row and the counter go.
    fireEvent.click(within(row).getByRole("button", { name: "Running again" }));
    await waitFor(
      () =>
        expect(typeof rig.authority.store.get("downtime_event", stop)?.fields.ended_at).toBe(
          "number",
        ),
      SLOW,
    );
    await waitFor(() => expect(down.textContent).toBe("Down now0"));
    expect(within(machines).queryByTestId("machine-down")).toBeNull();
    expect(machines.textContent).toContain("Every machine is running.");
  });
});
