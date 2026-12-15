// Home for the technician (contracts §19; the operator only when something is assigned to them):
// "Assigned to me" lists the open work orders assigned to the person, newest first, each a link.

import { render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { activateLocale } from "../i18n.ts";
import { clearSessionToken } from "../lib/session.ts";
import { DashboardPage } from "../pages/DashboardPage.tsx";
import { createRig, seedWorkOrder } from "./sync-rig.tsx";

describe("Dashboard: Assigned to me (contracts §19)", () => {
  beforeEach(async () => {
    await activateLocale("en");
  });
  afterEach(() => {
    clearSessionToken();
  });

  it("lists the technician's open work orders, newest first, and skips finished ones", async () => {
    const rig = await createRig(140, "technician");
    const me = rig.person.actor_id;
    const older = await seedWorkOrder(rig, { title: "Older job", assignee_id: me });
    const newer = await seedWorkOrder(rig, {
      title: "Newer job",
      status: "in_progress",
      assignee_id: me,
    });
    await seedWorkOrder(rig, { title: "Finished job", status: "done", assignee_id: me });
    await seedWorkOrder(rig, { title: "Not mine" });
    render(
      <rig.App path="/">
        <DashboardPage />
      </rig.App>,
    );
    const section = await screen.findByTestId("assigned-to-me");
    expect(within(section).getByRole("heading", { name: "Assigned to me" })).toBeTruthy();
    const items = within(section).getAllByRole("listitem");
    expect(items.map((li) => li.textContent)).toEqual([
      expect.stringContaining("Newer job"),
      expect.stringContaining("Older job"),
    ]);
    expect(items[0]?.textContent).toContain("In progress");
    expect(
      within(items[0] as HTMLElement)
        .getByRole("link")
        .getAttribute("href"),
    ).toBe(`/work-orders/${newer}`);
    expect(
      within(items[1] as HTMLElement)
        .getByRole("link")
        .getAttribute("href"),
    ).toBe(`/work-orders/${older}`);
    expect(within(section).getByText("2")).toBeTruthy();
    expect(screen.queryByTestId("setup-checklist")).toBeNull();
  });

  it("says so when nothing is assigned; a manager has no such section", async () => {
    const technician = await createRig(141, "technician");
    const first = render(
      <technician.App path="/">
        <DashboardPage />
      </technician.App>,
    );
    const section = await screen.findByTestId("assigned-to-me");
    expect(within(section).getByText("Nothing assigned to you yet.")).toBeTruthy();
    first.unmount();

    const manager = await createRig(142, "manager");
    render(
      <manager.App path="/">
        <DashboardPage />
      </manager.App>,
    );
    expect(await screen.findByRole("heading", { level: 1, name: "Dashboard" })).toBeTruthy();
    expect(screen.queryByTestId("assigned-to-me")).toBeNull();
  });
});
