// Contracts §156 on the rendered app: the per-person blocks of Reports (Labour by person and day,
// Technician load, the technician rows of «Did it help?») and their dashboard tiles sit behind the
// People reports module. A new plant (`newOrgModules()`) has them off; the switch turns them on; a
// plant made since §95 whose `modules` has no such key follows its labour entries; a plant with no
// `modules` at all keeps everything. Settings → Modules lists the switch and writes it.

import { newOrgModules } from "@lkup/schema";
import { testkit } from "@lkup/sync";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { Route, Routes } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { activateLocale } from "../i18n.ts";
import { clearSessionToken } from "../lib/session.ts";
import { ReportDashboardPage } from "../pages/ReportDashboardPage.tsx";
import { ReportsPage } from "../pages/ReportsPage.tsx";
import { ModulesPage } from "../pages/settings/ModulesPage.tsx";
import { createAdminRig } from "./admin-rig.tsx";
import { createRig, type Rig, SITE_1, seedWorkOrder } from "./sync-rig.tsx";

const { pushAccepted } = testkit;
const SLOW = { timeout: 10_000 };

beforeEach(async () => {
  await activateLocale("en");
  vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(null, { status: 404 }));
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  clearSessionToken();
});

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

/** The system admin writes `org.settings` (a switch flipped on another device). */
async function setSettings(rig: Rig, settings: Record<string, unknown>): Promise<void> {
  const org = [...rig.authority.store.scan("org")][0];
  if (!org) throw new Error("the stand has no org");
  const { system } = rig.stand;
  await pushAccepted(rig.authority, system, [
    await system.op("org", org.entity_id, "update", { settings }),
  ]);
  rig.clock.advance(1000);
  await rig.loop.syncNow();
}

/** A manager's plant in the middle of a month: one answered survey, optionally one labour entry. */
async function plant(seedId: number, withLabour: boolean): Promise<Rig> {
  const rig = await createRig(seedId, { role: "manager", systemWrites: true });
  const mid = new Date();
  vi.useFakeTimers({ toFake: ["Date"], now: new Date(mid.getFullYear(), mid.getMonth(), 15, 12) });
  rig.clock.advance(Date.now() - rig.clock.now());
  const now = Date.now();
  const asset = await seed(rig, "asset", { site_id: SITE_1, name: "Press 9", code: "A-0009" });
  const tech = await seed(rig, "person", { name: "Tom Tech" });
  const request = await seed(rig, "request", {
    site_id: SITE_1,
    title: "Press squeals",
    asset_id: asset,
  });
  const wo = await seedWorkOrder(rig, {
    title: "Press squeals",
    status: "done",
    asset_id: asset,
    assignee_id: tech,
    source_request_id: request,
  });
  {
    const { system } = rig.stand;
    await pushAccepted(rig.authority, system, [
      await system.op("request", request, "update", { status: "accepted", work_order_id: wo }),
    ]);
    rig.clock.advance(1000);
    await rig.loop.syncNow();
  }
  await seed(
    rig,
    "request_feedback",
    {
      request_id: request,
      work_order_id: wo,
      site_id: SITE_1,
      helped: true,
      via: "app",
      by: rig.stand.system.actor.actor_id,
      at: now - 1000,
    },
    "append",
  );
  if (withLabour) {
    await seed(
      rig,
      "labor_entry",
      {
        site_id: SITE_1,
        work_order_id: wo,
        person_id: tech,
        minutes: 90,
        rate_at: null,
        worked_on: now - 1000,
      },
      "append",
    );
  }
  return rig;
}

function renderReports(rig: Rig) {
  return render(
    <rig.App path="/reports">
      <ReportsPage />
    </rig.App>,
  );
}

const MODULES_WITHOUT_KEY = (() => {
  const { people_reports: _off, ...rest } = newOrgModules();
  return rest;
})();

describe("People reports (contracts §156)", { timeout: 60_000 }, () => {
  it("off: no per-person block, the survey counts by asset only; on: all three show", async () => {
    const rig = await plant(15601, false);
    await setSettings(rig, { modules: newOrgModules() });
    const off = renderReports(rig);
    const survey = await screen.findByTestId("report-survey", {}, SLOW);
    await waitFor(() => expect(within(survey).getByText("A-0009 · Press 9")).toBeTruthy(), SLOW);
    expect(screen.queryByTestId("report-labour-by-person")).toBeNull();
    expect(screen.queryByTestId("report-technician-load")).toBeNull();
    expect(within(survey).queryByText("Technician")).toBeNull();
    expect(within(survey).queryByText("Asset")).toBeTruthy();
    expect(within(survey).getAllByRole("row")).toHaveLength(2); // the header and the asset
    // the machine-based labour block is not a people report
    expect(screen.getByTestId("report-labour")).toBeTruthy();
    off.unmount();

    await setSettings(rig, { modules: { ...newOrgModules(), people_reports: true } });
    renderReports(rig);
    const on = await screen.findByTestId("report-survey", {}, SLOW);
    await waitFor(() => expect(within(on).getByText("Technician")).toBeTruthy(), SLOW);
    expect(within(on).getAllByRole("row")).toHaveLength(3); // the header, the asset, the technician
    expect(screen.getByTestId("report-labour-by-person")).toBeTruthy();
    expect(screen.getByTestId("report-technician-load")).toBeTruthy();
  });

  it("a plant made since §95 with no switch stored follows its labour: one entry keeps it on", async () => {
    const withLabour = await plant(15602, true);
    await setSettings(withLabour, { modules: MODULES_WITHOUT_KEY });
    renderReports(withLabour);
    await screen.findByTestId("report-survey", {}, SLOW);
    await waitFor(() => expect(screen.getByTestId("report-labour-by-person")).toBeTruthy(), SLOW);
    expect(screen.getByTestId("report-technician-load")).toBeTruthy();
    cleanup();
    clearSessionToken();

    const without = await plant(15603, false);
    await setSettings(without, { modules: MODULES_WITHOUT_KEY });
    renderReports(without);
    await screen.findByTestId("report-survey", {}, SLOW);
    expect(screen.queryByTestId("report-labour-by-person")).toBeNull();
    expect(screen.queryByTestId("report-technician-load")).toBeNull();
  });

  it("the stored switch wins over the labour: a plant with labour can turn it off", async () => {
    const rig = await plant(15604, true);
    await setSettings(rig, { modules: { ...MODULES_WITHOUT_KEY, people_reports: false } });
    renderReports(rig);
    await screen.findByTestId("report-survey", {}, SLOW);
    expect(screen.queryByTestId("report-labour-by-person")).toBeNull();
    expect(screen.queryByTestId("report-technician-load")).toBeNull();
  });

  it("a plant with no modules at all (made before §95) keeps everything, labour or not", async () => {
    const rig = await plant(15605, false);
    renderReports(rig);
    await screen.findByTestId("report-survey", {}, SLOW);
    await waitFor(() => expect(screen.getByTestId("report-labour-by-person")).toBeTruthy(), SLOW);
    expect(screen.getByTestId("report-technician-load")).toBeTruthy();
  });

  it("dashboards: off, the picker lacks the two blocks and a tile that has one says it is off", async () => {
    const rig = await createRig(15606, { role: "manager", systemWrites: true });
    await setSettings(rig, { modules: newOrgModules() });
    const id = await seed(rig, "dashboard", {
      person_id: rig.person.actor_id,
      site_id: null,
      shared: false,
      name: "Monday",
      period: "month",
      items: [{ kind: "block", block: "technician-load" }],
    });
    const routes = (
      <Routes>
        <Route path="/reports/dashboards/:id" element={<ReportDashboardPage />} />
      </Routes>
    );
    const first = render(<rig.App path={`/reports/dashboards/${id}`}>{routes}</rig.App>);
    const note = await screen.findByTestId("dash-people-off", {}, SLOW);
    expect(note.textContent).toContain("People reports is turned off for this organization");
    expect(within(note).getByRole("link", { name: "Turn it on in Settings" })).toBeTruthy();
    expect(screen.queryByTestId("report-technician-load")).toBeNull();
    fireEvent.click(screen.getByTestId("dash-edit"));
    const picker = screen.getByTestId("dash-add-choice") as HTMLSelectElement;
    const values = [...picker.options].map((o) => o.value);
    expect(values).toContain("block:downtime");
    expect(values).not.toContain("block:technician-load");
    expect(values).not.toContain("block:labour-by-person");
    first.unmount();

    // on again: the tile is the block, the picker offers both
    await setSettings(rig, { modules: { ...newOrgModules(), people_reports: true } });
    render(<rig.App path={`/reports/dashboards/${id}`}>{routes}</rig.App>);
    await screen.findByTestId("report-technician-load", {}, SLOW);
    expect(screen.queryByTestId("dash-people-off")).toBeNull();
    fireEvent.click(screen.getByTestId("dash-edit"));
    const all = [...(screen.getByTestId("dash-add-choice") as HTMLSelectElement).options].map(
      (o) => o.value,
    );
    expect(all).toContain("block:technician-load");
    expect(all).toContain("block:labour-by-person");
  });

  it("Settings → Modules lists People reports; the admin's switch writes the key and pins it when it creates modules", async () => {
    const rig = await createAdminRig(15607);
    render(
      <rig.App
        path="/settings/modules"
        routes={<Route path="/settings/modules" element={<ModulesPage />} />}
      />,
    );
    const box = (await screen.findByTestId("module-people_reports", {}, SLOW)) as HTMLInputElement;
    expect(box.closest("li")?.textContent).toContain("People reports");
    // no `modules` at all: everything is on, People reports too
    expect(box.checked).toBe(true);
    const settings = () =>
      [...rig.authority.store.scan("org")][0]?.fields.settings as
        | Record<string, Record<string, boolean>>
        | undefined;
    // turning another module off creates `modules` and pins People reports to what it read (on)
    fireEvent.click(screen.getByTestId("module-parts"));
    await waitFor(() =>
      expect(settings()?.modules).toEqual({ people_reports: true, parts: false }),
    );
    rig.clock.advance(1000);
    fireEvent.click(box);
    await waitFor(() => expect(settings()?.modules?.people_reports).toBe(false));
    expect(box.checked).toBe(false);
  });
});
