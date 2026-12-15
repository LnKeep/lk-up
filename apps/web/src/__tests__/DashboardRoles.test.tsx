// Home by role (docs/DESIGN_NAV.md item 1, decided 2026-09-26): the operator's tiles and own
// requests, the technician's tiles with the count of their open work, the manager's counters,
// requests to triage and overdue work.

import { testkit } from "@lkup/sync";
import { render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { activateLocale } from "../i18n.ts";
import { clearSessionToken } from "../lib/session.ts";
import { DashboardPage } from "../pages/DashboardPage.tsx";
import { createRig, type Rig, SITE_1, seedWorkOrder } from "./sync-rig.tsx";

const { pushAccepted } = testkit;
const DAY = 86_400_000;

async function seedRequest(rig: Rig, extra: Record<string, unknown> = {}): Promise<string> {
  const { system } = rig.stand;
  const id = system.newId();
  await pushAccepted(rig.authority, system, [
    await system.op("request", id, "create", {
      site_id: SITE_1,
      title: "Belt noise",
      status: "new",
      reporter_id: null,
      ...extra,
    }),
  ]);
  rig.clock.advance(1000);
  await rig.loop.syncNow();
  return id;
}

function tileLabels(): string[] {
  const nav = screen.getByRole("navigation", { name: "Quick actions" });
  return within(nav)
    .getAllByRole("link")
    .map((a) => `${a.textContent} → ${a.getAttribute("href")}`);
}

describe("Home by role (docs/DESIGN_NAV.md item 1)", () => {
  beforeEach(async () => {
    await activateLocale("en");
  });
  afterEach(() => {
    clearSessionToken();
  });

  it("operator: Report a problem and Scan a machine, then their own requests", async () => {
    const rig = await createRig(150, "operator");
    const mine = await seedRequest(rig, {
      title: "Label printer jams",
      reporter_id: rig.person.actor_id,
    });
    await seedRequest(rig, { title: "Someone else's" });
    render(
      <rig.App path="/">
        <DashboardPage />
      </rig.App>,
    );
    const section = await screen.findByTestId("my-requests");
    expect(tileLabels()).toEqual(["Report a problem → /requests/new", "Scan a machine → /scan"]);
    await waitFor(() => expect(within(section).getAllByRole("listitem")).toHaveLength(1));
    const row = within(section).getByRole("listitem");
    expect(row.textContent).toContain("Label printer jams");
    expect(row.textContent).toContain("New");
    expect(within(row).getByRole("link").getAttribute("href")).toBe(`/requests/${mine}`);
    // Nothing assigned to an operator: no empty "Assigned to me" section, no counters.
    expect(screen.queryByTestId("assigned-to-me")).toBeNull();
    expect(screen.queryByTestId("home-counters")).toBeNull();
  });

  it("technician: Scan, My work and Free with their counts, New work order; no counters", async () => {
    const rig = await createRig(151, "technician");
    const me = rig.person.actor_id;
    await seedWorkOrder(rig, { title: "Mine 1", assignee_id: me });
    await seedWorkOrder(rig, { title: "Mine 2", status: "in_progress", assignee_id: me });
    await seedWorkOrder(rig, { title: "Not mine" });
    render(
      <rig.App path="/">
        <DashboardPage />
      </rig.App>,
    );
    const section = await screen.findByTestId("assigned-to-me");
    await waitFor(() => expect(within(section).getAllByRole("listitem")).toHaveLength(2));
    expect(tileLabels()).toEqual([
      "Scan → /scan",
      "My work · 2 → /work-orders",
      // Contracts §168.5: "Not mine" nobody has taken.
      "Free · 1 → /free",
      "New work order → /work-orders/new",
    ]);
    expect(screen.queryByTestId("home-counters")).toBeNull();
  });

  it("manager: counters, the requests to triage and the overdue work, oldest due first", async () => {
    const rig = await createRig(152, "manager");
    const now = Date.now();
    const late = await seedWorkOrder(rig, { title: "Lubricate conveyor 3", due_at: now - 3 * DAY });
    await seedWorkOrder(rig, { title: "Later late", due_at: now - DAY - 1000 });
    await seedWorkOrder(rig, { title: "Due next week", due_at: now + 7 * DAY });
    await seedWorkOrder(rig, { title: "Waiting for parts", status: "on_hold" });
    await seedWorkOrder(rig, { title: "Finished late", status: "done", due_at: now - 5 * DAY });
    const fresh = await seedRequest(rig, { title: "Noise from gearbox" });
    render(
      <rig.App path="/">
        <DashboardPage />
      </rig.App>,
    );
    expect(await screen.findByRole("heading", { level: 1, name: "Dashboard" })).toBeTruthy();
    const counters = screen.getByTestId("home-counters");
    // Open work: the four not done; overdue: two; on hold: one; new requests: one; no machine
    // down and no downtime this week (contracts §30).
    await waitFor(() =>
      expect(counters.textContent).toBe(
        "Open4Overdue2On hold1New requests1Down now0Downtime · 7 days0 h",
      ),
    );
    expect(screen.queryByRole("navigation", { name: "Quick actions" })).toBeNull();

    const triage = screen.getByTestId("home-triage");
    const request = within(triage).getByRole("listitem");
    expect(request.textContent).toContain("Noise from gearbox");
    expect(within(request).getByRole("link").getAttribute("href")).toBe(`/requests/${fresh}`);

    const overdue = within(screen.getByTestId("home-overdue")).getAllByRole("listitem");
    expect(overdue.map((li) => li.textContent)).toEqual([
      expect.stringContaining("3 days late"),
      expect.stringContaining("1 day late"),
    ]);
    expect(overdue[0]?.textContent).toContain("Lubricate conveyor 3");
    expect(
      within(overdue[0] as HTMLElement)
        .getByRole("link")
        .getAttribute("href"),
    ).toBe(`/work-orders/${late}`);
  });
});
