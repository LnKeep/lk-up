// The report builder, saved reports and dashboards in the app (contracts §91.1, §91.2), against
// the in-process authority on the real matrix: a manager builds a report (stops by machine, the
// sum of downtime hours, bars), exports it as CSV, saves it, shares it; a report another manager
// shared opens read-only and is saved as a copy of one's own; a dashboard is made from Reports,
// gets a saved report and a block, and shows both; a technician gets the managers-only state; an
// unknown report or dashboard says so.

import { testkit } from "@lkup/sync";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { Route, Routes } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { activateLocale } from "../i18n.ts";
import { clearSessionToken } from "../lib/session.ts";
import { ReportBuilderPage } from "../pages/ReportBuilderPage.tsx";
import { ReportDashboardPage } from "../pages/ReportDashboardPage.tsx";
import { ReportsPage } from "../pages/ReportsPage.tsx";
import { createRig, type Rig, SITE_1, seedWorkOrder } from "./sync-rig.tsx";

const { pushAccepted } = testkit;
const SLOW = { timeout: 10_000 };
const HOUR = 3_600_000;

function renderAt(rig: Rig, path: string) {
  return render(
    <rig.App path={path}>
      <Routes>
        <Route path="/reports" element={<ReportsPage />} />
        <Route path="/reports/new" element={<ReportBuilderPage />} />
        <Route path="/reports/saved/:id" element={<ReportBuilderPage />} />
        <Route path="/reports/dashboards/:id" element={<ReportDashboardPage />} />
      </Routes>
    </rig.App>,
  );
}

async function seed(rig: Rig, entity: string, payload: Record<string, unknown>): Promise<string> {
  const { system } = rig.stand;
  const id = system.newId();
  await pushAccepted(rig.authority, system, [await system.op(entity, id, "create", payload)]);
  rig.clock.advance(1000);
  await rig.loop.syncNow();
  return id;
}

function onServer(rig: Rig, entity: string) {
  return [...rig.authority.store.scan(entity)].filter((s) => s.cls === "editable");
}

function captureDownloads(): Array<{ name: string; blob: Blob }> {
  const saved: Array<{ name: string; blob: Blob }> = [];
  const blobs = new Map<string, Blob>();
  URL.createObjectURL = vi.fn((blob: Blob) => {
    const href = `blob:report-${blobs.size}`;
    blobs.set(href, blob);
    return href;
  });
  URL.revokeObjectURL = vi.fn();
  vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (
    this: HTMLAnchorElement,
  ) {
    const blob = blobs.get(this.href);
    if (blob) saved.push({ name: this.download, blob });
  });
  return saved;
}

/** Two stops on a press (1.5 h together) and one on a pump (0.5 h), all ended. */
async function seedStops(rig: Rig) {
  const press = await seed(rig, "asset", { site_id: SITE_1, name: "Press 4" });
  const pump = await seed(rig, "asset", { site_id: SITE_1, name: "Pump 2" });
  const now = rig.clock.now();
  const stop = (asset: string, from: number, hours: number) =>
    seed(rig, "downtime_event", {
      site_id: SITE_1,
      asset_id: asset,
      started_at: now - from * HOUR,
      ended_at: now - from * HOUR + hours * HOUR,
      reason: "breakdown",
    });
  await stop(press, 10, 1);
  await stop(press, 5, 0.5);
  await stop(pump, 3, 0.5);
  return { press, pump };
}

const change = (testId: string, value: string) =>
  fireEvent.change(screen.getByTestId(testId), { target: { value } });

beforeEach(async () => {
  await activateLocale("en");
  vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(null, { status: 404 }));
});

afterEach(() => {
  vi.restoreAllMocks();
  clearSessionToken();
});

describe("the report builder (contracts §91.1, §91.2)", { timeout: 60_000 }, () => {
  it("builds stops by machine as bars, exports the CSV, saves and shares it", async () => {
    const rig = await createRig(9101, "manager");
    await seedStops(rig);
    await seedWorkOrder(rig, { title: "Belt" });
    const files = captureDownloads();
    renderAt(rig, "/reports/new");
    await screen.findByTestId("rb-builder", {}, SLOW);
    // contracts §135.8: a report with a period shows its KPI strip (the numbers are the
    // engine's, tested in @lkup/schema; here the four tiles are on the screen)
    change("rb-period", "month");
    await waitFor(() => {
      const tiles = within(screen.getByTestId("rb-kpis"));
      for (const label of ["This period", "Previous period", "Change", "Records"])
        expect(tiles.getByText(label)).toBeTruthy();
      expect(screen.getByTestId("rb-kpis").textContent).toContain("in the period before");
    });
    change("rb-period", "all");
    await waitFor(() => expect(screen.getByTestId("rb-total").textContent).toBe("Work orders: 1"));
    // all time: nothing to compare with
    expect(screen.queryByTestId("rb-kpis")).toBeNull();
    change("rb-dataset", "downtime");
    change("rb-group-1", "asset");
    change("rb-metric", "sum:downtime_hours");
    change("rb-chart-kind", "bar");
    await waitFor(() =>
      expect(screen.getByTestId("rb-total").textContent).toBe("Downtime (h): 2 h"),
    );
    expect(screen.getByTestId("rb-based").textContent).toBe("Based on 3 records.");
    const chart = screen.getByTestId("rb-chart");
    expect(chart.getAttribute("data-categories")).toBe("2");
    expect(within(chart).getAllByTestId("rb-chart-bar")).toHaveLength(2);
    const table = within(screen.getByTestId("rb-result"));
    expect(table.getAllByRole("row").map((r) => r.textContent)).toEqual([
      "AssetDowntime (h)",
      "A-0001 · Press 41.5 h",
      "A-0002 · Pump 20.5 h",
      "Total2 h",
    ]);

    fireEvent.click(screen.getByTestId("rb-csv"));
    await waitFor(() => expect(files).toHaveLength(1));
    expect(files[0]?.name).toMatch(/^lkup-report-downtime-all-time-\d{4}-\d{2}-\d{2}\.csv$/);
    const bytes = new Uint8Array(await (files[0] as { blob: Blob }).blob.arrayBuffer());
    expect(new TextDecoder().decode(bytes.subarray(3)).split("\r\n")).toEqual([
      "Asset,Downtime (h)",
      "A-0001 · Press 4,1.5",
      "A-0002 · Pump 2,0.5",
      "Total,2",
      "",
    ]);

    // a name is needed
    fireEvent.click(screen.getByTestId("rb-save"));
    expect(await screen.findByText("Give the report a name.")).toBeTruthy();
    fireEvent.change(screen.getByTestId("rb-name"), { target: { value: "  Stops  by machine " } });
    fireEvent.click(screen.getByTestId("rb-save"));
    await waitFor(() => expect(onServer(rig, "saved_report")).toHaveLength(1), SLOW);
    const saved = onServer(rig, "saved_report")[0];
    expect(saved?.fields).toMatchObject({
      person_id: rig.person.actor_id,
      site_id: null,
      shared: false,
      name: "Stops by machine",
      spec: {
        v: 1,
        dataset: "downtime",
        query: "",
        period: { kind: "all" },
        group: ["asset"],
        metric: { op: "sum", field: "downtime_hours" },
        chart: "bar",
      },
    });
    // the saved report's own page: its name, nothing to save yet
    expect(
      (await screen.findByRole("heading", { level: 1, name: "Stops by machine" }, SLOW))
        .textContent,
    ).toBe("Stops by machine");
    expect((screen.getByTestId("rb-save") as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByTestId("rb-dataset")).toHaveProperty("value", "downtime");
    // share it with every manager
    fireEvent.click(screen.getByTestId("rb-shared"));
    fireEvent.click(screen.getByTestId("rb-save"));
    await waitFor(() => expect(onServer(rig, "saved_report")[0]?.fields.shared).toBe(true), SLOW);
    // a filter: only the press, as the asset filter's subtree
    fireEvent.click(screen.getByTestId("rb-filter"));
    const panel = await screen.findByTestId("filter-panel");
    fireEvent.change(within(panel).getByRole("combobox", { name: "Asset" }), {
      target: { value: saved ? (onServer(rig, "asset")[0]?.entity_id ?? "") : "" },
    });
    await waitFor(() =>
      expect(screen.getByTestId("rb-total").textContent).toBe("Downtime (h): 1.5 h"),
    );
    expect(screen.getAllByTestId("rb-chip")).toHaveLength(1);
  });

  it("a report another manager shared opens read-only and is saved as a copy of one's own", async () => {
    const rig = await createRig(9102, { role: "manager", systemWrites: true });
    await seedStops(rig);
    const olga = await seed(rig, "person", { name: "Olga Owner" });
    await seed(rig, "membership", { person_id: olga, site_id: SITE_1, role: "manager" });
    const theirs = await seed(rig, "saved_report", {
      person_id: olga,
      site_id: SITE_1,
      shared: true,
      name: "Olga's stops",
      spec: {
        v: 1,
        dataset: "downtime",
        query: "",
        period: { kind: "all" },
        group: ["asset"],
        metric: { op: "count" },
        chart: "table",
      },
    });
    renderAt(rig, "/reports");
    const list = await screen.findByTestId("rb-saved-list", {}, SLOW);
    expect(list.textContent).toBe("Olga's stopsshared by Olga Owner");
    fireEvent.click(within(list).getByRole("link", { name: "Olga's stops" }));
    expect((await screen.findByTestId("rb-shared-by", {}, SLOW)).textContent).toBe(
      "Shared by Olga Owner. You may change it here and save a copy of your own.",
    );
    await waitFor(() => expect(screen.getByTestId("rb-total").textContent).toBe("Stops: 3"));
    expect(screen.queryByTestId("rb-shared")).toBeNull();
    expect(screen.queryByTestId("rb-delete")).toBeNull();
    expect(screen.getByTestId("rb-save").textContent).toBe("Save a copy");
    fireEvent.change(screen.getByTestId("rb-name"), { target: { value: "My stops" } });
    fireEvent.click(screen.getByTestId("rb-save"));
    await waitFor(() => expect(onServer(rig, "saved_report")).toHaveLength(2), SLOW);
    const mine = onServer(rig, "saved_report").find((s) => s.entity_id !== theirs);
    expect(mine?.fields).toMatchObject({
      person_id: rig.person.actor_id,
      name: "My stops",
      shared: false,
    });
    expect(onServer(rig, "saved_report").find((s) => s.entity_id === theirs)?.fields.name).toBe(
      "Olga's stops",
    );
  });

  it("a dashboard from Reports: a saved report and a block on it, saved on the server", async () => {
    const rig = await createRig(9103, { role: "manager", systemWrites: true });
    await seedStops(rig);
    const report = await seed(rig, "saved_report", {
      person_id: rig.person.actor_id,
      site_id: null,
      shared: false,
      name: "Stops by machine",
      spec: {
        v: 1,
        dataset: "downtime",
        query: "",
        period: { kind: "all" },
        group: ["asset"],
        metric: { op: "count" },
        chart: "bar",
      },
    });
    renderAt(rig, "/reports");
    fireEvent.click(await screen.findByTestId("dash-new", {}, SLOW));
    fireEvent.change(screen.getByTestId("dash-name"), { target: { value: "Monday" } });
    fireEvent.click(screen.getByRole("button", { name: "Create" }));
    await screen.findByRole("heading", { level: 1, name: "Monday" }, SLOW);
    expect(screen.getByText("Nothing on this dashboard yet")).toBeTruthy();
    fireEvent.click(screen.getByTestId("dash-edit"));
    change("dash-add-choice", `report:${report}`);
    fireEvent.click(screen.getByTestId("dash-add"));
    await waitFor(() => expect(screen.getAllByTestId("dash-tile")).toHaveLength(1));
    change("dash-add-choice", "block:downtime");
    // Add stays disabled while the first tile is being saved (busy): a click then is lost.
    await waitFor(() => expect(screen.getByTestId("dash-add")).toHaveProperty("disabled", false));
    fireEvent.click(screen.getByTestId("dash-add"));
    await waitFor(() => expect(screen.getAllByTestId("dash-tile")).toHaveLength(2));
    await waitFor(
      () =>
        expect(onServer(rig, "dashboard")[0]?.fields).toMatchObject({
          person_id: rig.person.actor_id,
          name: "Monday",
          period: "month",
          items: [
            { kind: "report", report_id: report },
            { kind: "block", block: "downtime" },
          ],
        }),
      SLOW,
    );
    const [first, second] = screen.getAllByTestId("dash-tile");
    expect(
      within(first as HTMLElement).getByRole("link", { name: "Stops by machine" }),
    ).toBeTruthy();
    expect(
      within(first as HTMLElement)
        .getByTestId("rb-chart")
        .getAttribute("data-categories"),
    ).toBe("2");
    expect(within(second as HTMLElement).getByRole("heading", { level: 2 }).textContent).toBe(
      "Downtime by asset",
    );
    // wide, then first; the server keeps the order
    fireEvent.click(within(second as HTMLElement).getByTestId("dash-wide"));
    await waitFor(() =>
      expect(onServer(rig, "dashboard")[0]?.fields.items).toEqual([
        { kind: "report", report_id: report },
        { kind: "block", block: "downtime", wide: true },
      ]),
    );
    fireEvent.click(
      within(screen.getAllByTestId("dash-tile")[1] as HTMLElement).getByTestId("dash-up"),
    );
    await waitFor(() =>
      expect(onServer(rig, "dashboard")[0]?.fields.items).toEqual([
        { kind: "block", block: "downtime", wide: true },
        { kind: "report", report_id: report },
      ]),
    );
    // the report deleted: its tile says so
    await pushAccepted(rig.authority, rig.stand.system, [
      await rig.stand.system.op("saved_report", report, "delete", { deleted_at: rig.clock.now() }),
    ]);
    // the app's own node pulls it (its loop wakes on «online»)
    await waitFor(() => {
      window.dispatchEvent(new Event("online"));
      expect(screen.getByTestId("dash-missing").textContent).toBe(
        "This report was deleted, or it is not shared with you.",
      );
    }, SLOW);
  });

  it("a technician gets the managers-only state; an unknown report or dashboard says so", async () => {
    const tech = await createRig(9104, "technician");
    renderAt(tech, "/reports/new");
    expect(await screen.findByText("Managers and admins only", {}, SLOW)).toBeTruthy();
    const rig = await createRig(9105, "manager");
    renderAt(rig, "/reports/saved/01ARZ3NDEKTSV4RRFFQ69G5FAV");
    expect(await screen.findByText("Report not found", {}, SLOW)).toBeTruthy();
    renderAt(rig, "/reports/dashboards/01ARZ3NDEKTSV4RRFFQ69G5FAV");
    expect(await screen.findByText("Dashboard not found", {}, SLOW)).toBeTruthy();
  });
});
