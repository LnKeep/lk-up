// Contracts §157 on the rendered app: Reports → PM that caught nothing, under PM on time. A schedule
// that was finished three times in the period without a finding is listed with its hint, one with a
// Fail is not, one with two runs is counted as not judged; a machine that stopped twice although its
// PM ran on time is listed below. The block exports PDF and Excel like the others, is no dashboard
// tile, and says so when nothing qualifies.

import { DASHBOARD_BLOCKS, newOrgModules } from "@lkup/schema";
import { testkit } from "@lkup/sync";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { activateLocale } from "../i18n.ts";
import { clearSessionToken } from "../lib/session.ts";
import { ReportsPage } from "../pages/ReportsPage.tsx";
import { createRig, type Rig, SITE_1 } from "./sync-rig.tsx";

const { pushAccepted } = testkit;
const SLOW = { timeout: 10_000 };

beforeEach(async () => {
  await activateLocale("en");
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  clearSessionToken();
});

async function push(rig: Rig, ops: Array<ReturnType<testkit.TestNode["op"]>>) {
  await pushAccepted(rig.authority, rig.stand.system, await Promise.all(ops));
  rig.clock.advance(1000);
  await rig.loop.syncNow();
}

const CHECKLIST = {
  version: 1,
  items: [{ id: "i1", label: "Guards closed", kind: "pass_fail" }],
};

interface Plant {
  rig: Rig;
  press: string;
  mixer: string;
  weekly: string;
}

/** The 15th of this month at noon, so «This month» holds the 3rd, 6th and 9th. */
async function plant(seed: number): Promise<Plant> {
  const rig = await createRig(seed, { role: "manager", systemWrites: true });
  const now = new Date();
  vi.useFakeTimers({ toFake: ["Date"], now: new Date(now.getFullYear(), now.getMonth(), 15, 12) });
  rig.clock.advance(Date.now() - rig.clock.now());
  const { system } = rig.stand;
  const op = system.op.bind(system);
  const press = system.newId();
  const mixer = system.newId();
  const weekly = system.newId();
  const other = system.newId();
  await push(rig, [
    op("asset", press, "create", { site_id: SITE_1, name: "Press 9", code: "A-0009" }),
    op("asset", mixer, "create", { site_id: SITE_1, name: "Mixer 2", code: "A-0002" }),
    op("pm_schedule", weekly, "create", {
      site_id: SITE_1,
      asset_id: press,
      title: "Weekly press check",
      interval_count: 1,
      interval_unit: "week",
      start_at: Date.now() - 30 * 86_400_000,
    }),
  ]);
  const at = (d: number) => new Date(now.getFullYear(), now.getMonth(), d, 10).getTime();
  async function run(schedule: string, asset: string, d: number, failed = false, title = "Check") {
    const id = system.newId();
    await push(rig, [
      op("work_order", id, "create", {
        title,
        status: "open",
        site_id: SITE_1,
        type: "preventive",
        source_pm_id: schedule,
        asset_id: asset,
        due_at: at(d) + 86_400_000,
        checklist_snapshot: CHECKLIST,
      }),
    ]);
    await push(rig, [op("work_order", id, "update", { status: "in_progress" })]);
    await push(rig, [
      op("checklist_result", system.newId(), "append", {
        work_order_id: id,
        item_id: "i1",
        pass: !failed,
      }),
    ]);
    await push(rig, [op("work_order", id, "update", { status: "done", closed_at: at(d) })]);
  }
  // the weekly press check: three quiet runs (its work orders carry another title than the schedule)
  for (const d of [3, 6, 9]) await run(weekly, press, d, false, "Press check (generated)");
  // the mixer's schedule: three runs, one Fail — and two breakdowns of the mixer in the period
  for (const [i, d] of [3, 6, 9].entries()) await run(other, mixer, d, i === 1, "Mixer check");
  // a schedule that ran twice and found nothing
  const twice = system.newId();
  for (const d of [4, 8]) await run(twice, press, d, false, "Monthly press lube");
  await push(rig, [
    op("downtime_event", system.newId(), "create", {
      site_id: SITE_1,
      asset_id: mixer,
      started_at: at(5),
      ended_at: at(5) + 3_600_000,
      reason: "breakdown",
    }),
    op("downtime_event", system.newId(), "create", {
      site_id: SITE_1,
      asset_id: mixer,
      started_at: at(10),
      ended_at: at(10) + 3_600_000,
      reason: "breakdown",
    }),
  ]);
  return { rig, press, mixer, weekly };
}

function renderReports(rig: Rig) {
  return render(
    <rig.App path="/reports">
      <ReportsPage />
    </rig.App>,
  );
}

function rowsOf(block: HTMLElement): string[][] {
  return within(block)
    .getAllByRole("row")
    .slice(1)
    .map((r) =>
      within(r)
        .getAllByRole("cell")
        .map((c) => c.textContent ?? ""),
    );
}

describe("PM that caught nothing (contracts §157)", { timeout: 120_000 }, () => {
  it("lists the quiet schedule under PM on time with its hint, then the machine that broke down anyway", async () => {
    const { rig } = await plant(15701);
    renderReports(rig);
    const block = await screen.findByTestId("report-pm-caught-nothing", {}, SLOW);
    await waitFor(() => expect(rowsOf(block)).toHaveLength(2), SLOW);
    expect(rowsOf(block)).toEqual([
      [
        "A-0009 · Press 9",
        "Weekly press check",
        "Found nothing in any run. Lengthen the interval, or turn it into a walk-round.",
        "3",
        "0",
      ],
      [
        "A-0002 · Mixer 2",
        "",
        "Broke down although its PM ran on time. Check what the checklist looks at.",
        "3",
        "2",
      ],
    ]);
    // it sits right under PM on time
    const blocks = screen.getAllByRole("region").filter((r) => r.classList.contains("report"));
    const ids = blocks.map((b) => b.getAttribute("data-testid"));
    expect(ids.indexOf("report-pm-caught-nothing")).toBe(ids.indexOf("report-pm") + 1);
    expect(within(block).getByTestId("pm-caught-nothing-rules").textContent).toContain(
      "finished at least 3 times in the period",
    );
    // based on the eight PM work orders finished in the period; one schedule is not judged
    expect(within(block).getByTestId("report-note").textContent).toBe(
      "Based on 8 PM work orders done in the period; 1 schedule found nothing but ran fewer than 3 times in the period and is not judged.",
    );
  });

  it("PDF and Excel send the shown table, under the block's name", async () => {
    const { rig } = await plant(15702);
    const seen: Array<{ url: string; body: Record<string, unknown> }> = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      if (!url.includes("/api/print/")) return new Response(null, { status: 404 });
      seen.push({ url, body: JSON.parse(String(init?.body)) });
      return new Response(url.includes(".xlsx") ? "PK" : "%PDF-1.7");
    });
    const saved: string[] = [];
    URL.createObjectURL = vi.fn(() => "blob:report");
    URL.revokeObjectURL = vi.fn();
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (
      this: HTMLAnchorElement,
    ) {
      saved.push(this.download);
    });
    renderReports(rig);
    const block = await screen.findByTestId("report-pm-caught-nothing", {}, SLOW);
    await waitFor(() => expect(rowsOf(block)).toHaveLength(2), SLOW);

    fireEvent.click(within(block).getByTestId("report-pm-caught-nothing-pdf"));
    await waitFor(() => expect(saved).toHaveLength(1), SLOW);
    expect(saved[0]).toMatch(
      /^lkup-report-pm-caught-nothing-\d{4}-\d\d-\d\d-\d{4}-\d\d-\d\d\.pdf$/,
    );
    expect(seen[0]?.url).toBe("/api/print/table.pdf?lang=en");
    expect(seen[0]?.body).toMatchObject({
      list: "report_pm_caught_nothing",
      title: "PM that caught nothing",
      columns: [
        { label: "Machine" },
        { label: "Schedule" },
        { label: "Suggestion" },
        { label: "PM runs", numeric: true },
        { label: "Breakdowns", numeric: true },
      ],
    });
    expect(((seen[0]?.body.rows ?? []) as string[][]).map((r) => [r[0], r[1], r[3], r[4]])).toEqual(
      [
        ["A-0009 · Press 9", "Weekly press check", "3", "0"],
        ["A-0002 · Mixer 2", "", "3", "2"],
      ],
    );

    fireEvent.click(within(block).getByTestId("report-pm-caught-nothing-xlsx"));
    await waitFor(() => expect(saved).toHaveLength(2), SLOW);
    expect(saved[1]).toMatch(/^lkup-report-pm-caught-nothing-.*\.xlsx$/);
    expect(seen[1]?.url).toBe("/api/print/table.xlsx");
    expect(seen[1]?.body.list).toBe("report_pm_caught_nothing");
    expect(((seen[1]?.body.columns ?? []) as Array<{ label: string }>).map((c) => c.label)).toEqual(
      ["Machine", "Schedule", "Suggestion", "PM runs", "Breakdowns"],
    );
  });

  it("a plant with no PM says so, and the block is not a dashboard tile", async () => {
    const rig = await createRig(15703, { role: "manager", systemWrites: true });
    renderReports(rig);
    const block = await screen.findByTestId("report-pm-caught-nothing", {}, SLOW);
    expect(within(block).getByText("No PM found nothing in this period.")).toBeTruthy();
    expect(within(block).getByTestId("report-note").textContent).toBe(
      "Based on 0 PM work orders done in the period.",
    );
    expect(DASHBOARD_BLOCKS as readonly string[]).not.toContain("pm-caught-nothing");
  });

  it("is not behind the People reports module: it shows while that module is off", async () => {
    const rig = await createRig(15704, { role: "manager", systemWrites: true });
    const org = [...rig.authority.store.scan("org")][0];
    if (!org) throw new Error("the stand has no org");
    await push(rig, [
      rig.stand.system.op("org", org.entity_id, "update", {
        settings: { modules: newOrgModules() },
      }),
    ]);
    renderReports(rig);
    await screen.findByTestId("report-pm-caught-nothing", {}, SLOW);
    expect(screen.queryByTestId("report-technician-load")).toBeNull();
  });
});
