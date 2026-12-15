// `/work-orders` (contracts §19): the live list from the replica with the Mine / All switch (chips,
// contracts §186.3) and the header's one button (§186.1).

import { fireEvent, render, screen, within } from "@testing-library/react";
import { Route, Routes } from "react-router";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { activateLocale } from "../i18n.ts";
import { clearSessionToken } from "../lib/session.ts";
import { WorkOrdersPage } from "../pages/WorkOrdersPage.tsx";
import { createRig, seedWorkOrder } from "./sync-rig.tsx";

function rowsOf(table: HTMLElement): string[] {
  return within(table)
    .getAllByRole("row")
    .slice(1) // the header
    .map((r) => r.textContent ?? "");
}

describe("WorkOrdersPage (contracts §19)", () => {
  beforeEach(async () => {
    await activateLocale("en");
  });
  afterEach(() => {
    clearSessionToken();
  });

  it("lists the seeded work orders, Mine first when one is assigned to the person", async () => {
    const rig = await createRig(120, "technician");
    const mine = await seedWorkOrder(rig, {
      title: "Conveyor belt slipping",
      priority: "high",
      assignee_id: rig.person.actor_id,
    });
    await seedWorkOrder(rig, { title: "Replace the filter", priority: "critical" });
    await seedWorkOrder(rig, { title: "Old job", status: "closed", priority: "critical" });
    render(
      <rig.App path="/work-orders">
        <Routes>
          <Route path="/work-orders" element={<WorkOrdersPage />} />
        </Routes>
      </rig.App>,
    );
    const table = await screen.findByRole("table", { name: "Work orders" });
    expect(screen.getByRole("button", { name: "Mine" }).getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByRole("button", { name: "All" }).getAttribute("aria-pressed")).toBe("false");
    expect(rowsOf(table)).toHaveLength(1);
    const row = rowsOf(table)[0] ?? "";
    expect(row).toContain("Conveyor belt slipping");
    expect(row).toContain("WO-1"); // numbered by the authority
    expect(row).toContain("Open");
    expect(row).toContain("High");
    expect(row).toContain(rig.person.actor_id.slice(-6)); // the stand names people "<role> <id tail>"
    expect(
      within(table).getByRole("link", { name: "Conveyor belt slipping" }).getAttribute("href"),
    ).toBe(`/work-orders/${mine}`);

    // All: open work first by priority (critical before high), closed last
    fireEvent.click(screen.getByRole("button", { name: "All" }));
    expect(screen.getByRole("button", { name: "All" }).getAttribute("aria-pressed")).toBe("true");
    const all = rowsOf(table);
    expect(all).toHaveLength(3);
    expect(all[0]).toContain("Replace the filter");
    expect(all[0]).toContain("Unassigned");
    expect(all[1]).toContain("Conveyor belt slipping");
    expect(all[2]).toContain("Old job");
    expect(all[2]).toContain("Closed");

    fireEvent.click(screen.getByRole("button", { name: "Mine" }));
    expect(rowsOf(table)).toHaveLength(1);
  });

  it("the header's one button is New work order; a manager's Import CSV sits beside it from 900 px (contracts §186.1)", async () => {
    const rig = await createRig(122, "manager");
    await seedWorkOrder(rig, { title: "A job" });
    render(
      <rig.App path="/work-orders">
        <WorkOrdersPage />
      </rig.App>,
    );
    await screen.findByRole("table", { name: "Work orders" });
    const primary = screen.getByTestId("header-primary");
    expect(
      within(primary)
        .getAllByRole("link")
        .map((l) => l.getAttribute("aria-label") ?? l.textContent),
    ).toEqual(["New work order"]);
    const header = primary.closest("header") as HTMLElement;
    const wide = header.querySelector(".ui-page-header__wide") as HTMLElement;
    expect(within(wide).getByRole("link", { name: "Import CSV" }).getAttribute("href")).toBe(
      "/work-orders/import",
    );
    // the same row is in the bar's ⋯ below 900 px (not opened here: the sheet is its own test)
    expect(screen.getByTestId("filter-bar")).toBeTruthy();
  });

  it("a technician's header has New work order and no Import CSV", async () => {
    const rig = await createRig(123, "technician");
    await seedWorkOrder(rig, { title: "A job" });
    render(
      <rig.App path="/work-orders">
        <WorkOrdersPage />
      </rig.App>,
    );
    await screen.findByRole("table", { name: "Work orders" });
    expect(
      within(screen.getByTestId("header-primary")).getByRole("link", { name: "New work order" }),
    ).toBeTruthy();
    expect(screen.queryByRole("link", { name: "Import CSV" })).toBeNull();
  });

  it("opens on All when nothing is assigned to the person; empty state without any work order", async () => {
    const rig = await createRig(121, "technician");
    const first = render(
      <rig.App path="/work-orders">
        <WorkOrdersPage />
      </rig.App>,
    );
    expect(await screen.findByText("No work orders yet")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Mine" })).toBeNull();
    first.unmount();

    await seedWorkOrder(rig, { title: "Somebody else's" });
    render(
      <rig.App path="/work-orders">
        <WorkOrdersPage />
      </rig.App>,
    );
    const table = await screen.findByRole("table", { name: "Work orders" });
    expect(screen.getByRole("button", { name: "All" }).getAttribute("aria-pressed")).toBe("true");
    expect(rowsOf(table)[0]).toContain("Somebody else's");
    fireEvent.click(screen.getByRole("button", { name: "Mine" }));
    expect(within(table).getByText("Nothing assigned to you yet.")).toBeTruthy();
  });
});
