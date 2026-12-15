// `/reports` (contracts §42): a manager's blocks from the replica — work orders by type with the
// open ones by status, requests, PM on time, downtime by asset, parts consumed — each with its
// completeness note, the period switch, and Export as CSV saving exactly what is shown; a
// technician gets the managers-only empty state.

import { quickFixIds, quickFixWrites, testkit } from "@lkup/sync";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { activateLocale } from "../i18n.ts";
import { clearSessionToken } from "../lib/session.ts";
import { ReportsPage } from "../pages/ReportsPage.tsx";
import { createRig, type Rig, SITE_1, seedWorkOrder } from "./sync-rig.tsx";

const { pushAccepted } = testkit;
const SLOW = { timeout: 10_000 };
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

async function seedBySystem(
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

/** What `<a download>` clicks saved: the file names and their bytes. */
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

beforeEach(async () => {
  await activateLocale("en");
  vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(null, { status: 404 }));
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  clearSessionToken();
});

describe("Reports (contracts §42)", { timeout: 40_000 }, () => {
  it("the Downtime block's total is rounded as its rows are: 36 seconds is 0.01 h in the row and in the total", async () => {
    const rig = await createRig(761, "manager");
    const mid = new Date();
    vi.useFakeTimers({
      toFake: ["Date"],
      now: new Date(mid.getFullYear(), mid.getMonth(), 15, 12),
    });
    rig.clock.advance(Date.now() - rig.clock.now());
    const now = Date.now();
    const press = await seedBySystem(rig, "asset", {
      site_id: SITE_1,
      name: "Press 2",
      code: "A-0004",
    });
    await seedBySystem(rig, "downtime_event", {
      site_id: SITE_1,
      asset_id: press,
      started_at: now - DAY,
      ended_at: now - DAY + 36_000,
      reason: "breakdown",
    });
    render(
      <rig.App path="/reports">
        <ReportsPage />
      </rig.App>,
    );
    const down = await screen.findByTestId("report-downtime", {}, SLOW);
    await waitFor(() =>
      expect(within(down).getAllByRole("row")[1]?.textContent).toBe("A-0004 · Press 20.011"),
    );
    expect(down.textContent).toContain("0.01 h in total");
    expect(down.textContent).not.toContain("0 h in total");
  });

  it("the Reliability block counts breakdowns only and names the stops without a reason (contracts §144)", async () => {
    const rig = await createRig(762, "manager");
    const mid = new Date();
    vi.useFakeTimers({
      toFake: ["Date"],
      now: new Date(mid.getFullYear(), mid.getMonth(), 15, 12),
    });
    rig.clock.advance(Date.now() - rig.clock.now());
    const now = Date.now();
    const press = await seedBySystem(rig, "asset", {
      site_id: SITE_1,
      name: "Press 3",
      code: "A-0005",
    });
    const stop = (fields: Record<string, unknown>) =>
      seedBySystem(rig, "downtime_event", { site_id: SITE_1, asset_id: press, ...fields });
    await stop({ started_at: now - 3 * HOUR, ended_at: now - HOUR, reason: "breakdown" });
    // two stops nobody gave a reason: one ended, one still going (it runs to now)
    await stop({ started_at: now - 6 * HOUR, ended_at: now - 5 * HOUR, reason: "unspecified" });
    await stop({ started_at: now - 2 * HOUR, reason: "unspecified" });
    render(
      <rig.App path="/reports">
        <ReportsPage />
      </rig.App>,
    );
    const block = await screen.findByTestId("report-reliability", {}, SLOW);
    await waitFor(() =>
      expect(within(block).getByTestId("reliability-failures").textContent).toBe("1"),
    );
    // only the breakdown is a failure; the two others are named, and counted in no figure
    expect(within(block).getByTestId("report-note").textContent).toBe(
      "Based on 1 breakdown that started in the period; 2 stops have no reason and are not counted as failures.",
    );
    expect(within(block).getByTestId("reliability-unspecified").textContent).toBe(
      "2 stops without a reason (3 h) are not counted",
    );
  });

  it("the Reliability block says nothing about reasons when every stop has one", async () => {
    const rig = await createRig(763, "manager");
    const mid = new Date();
    vi.useFakeTimers({
      toFake: ["Date"],
      now: new Date(mid.getFullYear(), mid.getMonth(), 15, 12),
    });
    rig.clock.advance(Date.now() - rig.clock.now());
    const now = Date.now();
    const press = await seedBySystem(rig, "asset", {
      site_id: SITE_1,
      name: "Press 4",
      code: "A-0006",
    });
    await seedBySystem(rig, "downtime_event", {
      site_id: SITE_1,
      asset_id: press,
      started_at: now - 3 * HOUR,
      ended_at: now - HOUR,
      reason: "breakdown",
    });
    render(
      <rig.App path="/reports">
        <ReportsPage />
      </rig.App>,
    );
    const block = await screen.findByTestId("report-reliability", {}, SLOW);
    await waitFor(() =>
      expect(within(block).getByTestId("reliability-failures").textContent).toBe("1"),
    );
    expect(within(block).getByTestId("report-note").textContent).toBe(
      "Based on 1 breakdown that started in the period.",
    );
    expect(within(block).queryByTestId("reliability-unspecified")).toBeNull();
  });

  it("the Work orders table shows the quick fixes as a line of their own after Total (contracts §169.5)", async () => {
    const rig = await createRig(763, "manager");
    const mid = new Date();
    vi.useFakeTimers({
      toFake: ["Date"],
      now: new Date(mid.getFullYear(), mid.getMonth(), 15, 12),
    });
    rig.clock.advance(Date.now() - rig.clock.now());
    const now = Date.now();
    const press = await seedBySystem(rig, "asset", {
      site_id: SITE_1,
      name: "Press 2",
      code: "A-0004",
    });
    await seedWorkOrder(rig, { title: "Guard loose", asset_id: press });
    // a quick fix made the way the app does: one batch, born done with its transition and labour
    const { system } = rig.stand;
    const writes = quickFixWrites({
      ids: await quickFixIds(system.newId(), now),
      siteId: SITE_1,
      assetId: press,
      personId: system.actor.actor_id,
      byName: "Rosa",
      now,
      workedOn: now - (now % DAY),
      rateAt: null,
      minutes: 15,
      text: "belt tightened",
      takeSha: null,
      remark: null,
      words: {
        quickFix: "Quick fix",
        quickFixOn: "Quick fix on Press 2",
        voiceNote: "Voice note",
        fixed: "Fixed",
      },
      stops: [],
    });
    const ops = [];
    for (const w of writes) {
      const payload =
        w.kind === "append"
          ? { by: system.actor.actor_id, at: now, ...w.payload }
          : w.kind === "create"
            ? { created_at: now, ...w.payload }
            : w.payload;
      ops.push(await system.op(w.entity, w.entity_id ?? system.newId(), w.kind, payload));
    }
    await pushAccepted(rig.authority, system, ops);
    rig.clock.advance(1000);
    await rig.loop.syncNow();
    render(
      <rig.App path="/reports">
        <ReportsPage />
      </rig.App>,
    );
    const wo = await screen.findByTestId("report-work-orders", {}, SLOW);
    await waitFor(() =>
      expect(within(wo).getByTestId("report-note").textContent).toContain("Based on 2 work orders"),
    );
    const rows = within(wo)
      .getAllByRole("row")
      .map((r) => r.textContent);
    // the quick fix is in Corrective and the Total once; its own line follows the Total
    expect(rows.find((r) => r?.startsWith("Corrective"))).toBe("Corrective2101");
    expect(rows.find((r) => r?.startsWith("Total"))).toBe("Total2101");
    expect(rows.at(-1)).toBe("Quick fix (included above)1100");
    expect(rows.at(-2)).toBe("Total2101");
  });

  it("shows the blocks with their completeness notes and exports a block as CSV", async () => {
    const rig = await createRig(760, "manager");
    const me = rig.person.actor_id;
    // The page reports on the device's calendar, and the seeds go up to three days back: pin the
    // device's date to the middle of the month (only `Date` is faked; timers stay real), or on the
    // 1st–3rd of a month "this month" loses them.
    const mid = new Date();
    vi.useFakeTimers({
      toFake: ["Date"],
      now: new Date(mid.getFullYear(), mid.getMonth(), 15, 12),
    });
    // The stand's clock starts in the past; the seeds are stamped "now".
    rig.clock.advance(Date.now() - rig.clock.now());
    const now = Date.now();
    const filler = await seedBySystem(rig, "asset", {
      site_id: SITE_1,
      name: "Filler 3",
      code: "A-0003",
    });
    // This month: a corrective done two days ago, an open one, a late PM and a PM with no due date;
    // Done writes a transition (the app does), so the done dates come from the history.
    const done = async (id: string, at: number) =>
      seedBySystem(
        rig,
        "wo_status_transition",
        {
          work_order_id: id,
          from_status: "in_progress",
          to_status: "done",
          at,
          by: rig.stand.system.actor.actor_id,
        },
        "append",
      );
    const belt = await seedWorkOrder(rig, {
      title: "Belt replaced",
      status: "done",
      closed_at: now - 2 * DAY,
      asset_id: filler,
      assignee_id: me,
    });
    await done(belt, now - 2 * DAY);
    await seedWorkOrder(rig, { title: "Guard loose", priority: "high" });
    const schedule = rig.stand.system.newId();
    const weekly = await seedWorkOrder(rig, {
      title: "Weekly lubrication",
      type: "preventive",
      source_pm_id: schedule,
      due_at: now - 3 * DAY,
      status: "done",
      closed_at: now - DAY,
      asset_id: filler,
    });
    await done(weekly, now - DAY);
    const monthly = await seedWorkOrder(rig, {
      title: "Monthly check",
      type: "preventive",
      source_pm_id: schedule,
      status: "done",
      closed_at: now - DAY,
    });
    await done(monthly, now - DAY);
    await seedBySystem(rig, "request", {
      site_id: SITE_1,
      asset_id: filler,
      title: "Filler jammed",
      status: "new",
      reporter_id: null,
    });
    await seedBySystem(rig, "downtime_event", {
      site_id: SITE_1,
      asset_id: filler,
      started_at: now - 3 * HOUR,
      ended_at: now - HOUR,
      reason: "breakdown",
    });

    const saved = captureDownloads();
    render(
      <rig.App path="/reports">
        <ReportsPage />
      </rig.App>,
    );
    expect(await screen.findByRole("heading", { level: 1, name: "Reports" }, SLOW)).toBeTruthy();
    // this month by default: the work orders block counts what was seeded
    const wo = await screen.findByTestId("report-work-orders", {}, SLOW);
    await waitFor(() =>
      expect(within(wo).getByTestId("report-note").textContent).toContain("Based on 4 work orders"),
    );
    const rows = within(wo).getAllByRole("row");
    const corrective = rows.find((r) => r.textContent?.startsWith("Corrective"));
    // created 2 (Belt replaced, Guard loose), done 1, closed 0, open now 1
    expect(corrective?.textContent).toBe("Corrective2101");
    const preventive = rows.find((r) => r.textContent?.startsWith("Preventive"));
    expect(preventive?.textContent).toBe("Preventive2200");
    const total = rows.find((r) => r.textContent?.startsWith("Total"));
    expect(total?.textContent).toBe("Total4301");
    // the note names what is left out: Guard loose and Monthly check have no asset
    expect(within(wo).getByTestId("report-note").textContent).toBe(
      "Based on 4 work orders; 2 have no asset and are left out of the per-asset blocks.",
    );

    const requests = screen.getByTestId("report-requests");
    expect(within(requests).getByTestId("report-note").textContent).toBe("Based on 1 request.");
    expect(
      within(requests)
        .getAllByRole("row")
        .find((r) => r.textContent?.startsWith("New"))?.textContent,
    ).toBe("New1");

    // PM: the weekly one is late (done a day ago, due three days ago); the monthly one has no due date
    const pm = screen.getByTestId("report-pm");
    expect(within(pm).getByTestId("report-note").textContent).toBe(
      "Based on 2 PM work orders done in the period; 1 has no due date and is not counted as on time or late.",
    );
    expect(within(pm).getByText("Late").parentElement?.textContent).toBe("Late1");
    expect(within(pm).getByText("On time").parentElement?.textContent).toBe("On time0");

    // downtime: two hours on the filler
    const down = screen.getByTestId("report-downtime");
    expect(within(down).getByTestId("report-note").textContent).toBe("Based on 1 stop.");
    // the asset, two hours, one stop
    expect(within(down).getAllByRole("row")[1]?.textContent).toBe("A-0003 · Filler 321");
    expect(down.textContent).toContain("2 h in total");

    // parts: nothing this month, and the note says so
    const parts = screen.getByTestId("report-parts");
    expect(within(parts).getByTestId("report-note").textContent).toBe(
      "Based on 0 stock movements.",
    );
    expect(parts.textContent).toContain("Nothing in this period.");

    // export the work orders block: the CSV is what the table shows
    fireEvent.click(within(wo).getByRole("button", { name: "Export as CSV" }));
    await waitFor(() => expect(saved).toHaveLength(1));
    expect(saved[0]?.name).toMatch(
      /^lkup-report-work-orders-\d{4}-\d\d-\d\d-\d{4}-\d\d-\d\d\.csv$/,
    );
    const bytes = new Uint8Array(await (saved[0] as { blob: Blob }).blob.arrayBuffer());
    expect([...bytes.subarray(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
    const text = new TextDecoder().decode(bytes.subarray(3));
    expect(text.split("\r\n")).toEqual([
      "Type,Created,Done,Closed,Open now",
      "Corrective,2,1,0,1",
      "Preventive,2,2,0,0",
      "Inspection,0,0,0,0",
      "Other,0,0,0,0",
      "Total,4,3,0,1",
      "",
    ]);
    expect(screen.getByTestId("reports-status").textContent).toMatch(
      /^Downloaded lkup-report-work-orders-/,
    );

    // a custom range in the past holds nothing
    fireEvent.change(screen.getByLabelText("Period"), { target: { value: "custom" } });
    expect(screen.getByTestId("reports-period").textContent).toBe(
      "Choose the first and the last day of the range.",
    );
    fireEvent.change(screen.getByLabelText("From"), { target: { value: "2020-01-01" } });
    fireEvent.change(screen.getByLabelText("To"), { target: { value: "2020-01-31" } });
    await waitFor(() =>
      expect(
        within(screen.getByTestId("report-work-orders")).getByTestId("report-note").textContent,
      ).toBe("Based on 1 work order; 1 has no asset and is left out of the per-asset blocks."),
    );
    // (the open Guard loose counts as open now whatever the period)
    fireEvent.change(screen.getByLabelText("To"), { target: { value: "2019-12-31" } });
    expect(await screen.findByText("The end date is before the start date.")).toBeTruthy();
  });

  it("contracts §72.2: Stale stock — stock on hand not moved for N days, by value, with its CSV", async () => {
    const rig = await createRig(762, { role: "manager", systemWrites: true });
    rig.clock.advance(Date.now() - rig.clock.now());
    const now = Date.now();
    const by = rig.stand.system.actor.actor_id;
    const room = await seedBySystem(rig, "storeroom", {
      site_id: SITE_1,
      name: "Storeroom",
      code: "MAIN",
    });
    const part = (code: string, name: string, unit_cost: number | null, unit = "pc") =>
      seedBySystem(rig, "part", { site_id: SITE_1, code, name, unit, unit_cost });
    const receipt = (part_id: string, delta: number, at: number) =>
      seedBySystem(
        rig,
        "inventory_movement",
        { site_id: SITE_1, part_id, storeroom_id: room, delta, reason: "receipt", at, by },
        "append",
      );
    const heater = await part("P-0001", "Heater plate", 410);
    const oil = await part("P-0002", "Gear oil", 9.5, "L");
    const seal = await part("P-0003", "Seal", 2);
    const bolt = await part("P-0004", "Bolt", null);
    await receipt(heater, 3, now - 200 * DAY);
    await receipt(oil, 40, now - 400 * DAY);
    await receipt(seal, 8, now - 10 * DAY);
    await receipt(bolt, 50, now - 250 * DAY);

    const saved = captureDownloads();
    render(
      <rig.App path="/reports">
        <ReportsPage />
      </rig.App>,
    );
    const block = await screen.findByTestId("report-stale-stock", {}, SLOW);
    await waitFor(() =>
      expect(within(block).getByTestId("report-note").textContent).toBe(
        "Based on 4 parts with stock on hand; 1 has no unit cost and counts as 0.",
      ),
    );
    const rows = () =>
      within(block)
        .getAllByRole("row")
        .slice(1)
        .map((r) => r.textContent);
    // 180 days by default: the heater (1230.00) and the oil (380.00) by value, the bolt without one
    expect(rows()[0]).toMatch(/^P-0001 · Heater plate3 pc1230\.00\d{4}-\d\d-\d\d$/);
    expect(rows()[1]).toMatch(/^P-0002 · Gear oil40 L380\.00/);
    expect(rows()[2]).toMatch(/^P-0004 · Bolt50 pc\d{4}/);
    expect(rows()).toHaveLength(3);
    expect(block.textContent).toContain("1,610.00 standing still");
    // 365 days: only the oil
    fireEvent.change(within(block).getByTestId("stale-days"), { target: { value: "365" } });
    await waitFor(() => expect(rows()).toHaveLength(1));
    expect(rows()[0]).toMatch(/^P-0002 · Gear oil/);
    fireEvent.click(within(block).getByRole("button", { name: "Export as CSV" }));
    await waitFor(() => expect(saved).toHaveLength(1));
    expect(saved[0]?.name).toMatch(/^lkup-report-stale-stock-365d-\d{4}-\d\d-\d\d\.csv$/);
    const text = new TextDecoder().decode(
      new Uint8Array(await (saved[0] as { blob: Blob }).blob.arrayBuffer()).subarray(3),
    );
    const lines = text.split("\r\n");
    expect(lines[0]).toBe("Part,On hand,Unit,Value,Last movement");
    expect(lines[1]).toMatch(/^P-0002 · Gear oil,40,L,380\.00,\d{4}-\d\d-\d\d$/);
  });

  it("is for managers and up", async () => {
    const rig = await createRig(761, "technician");
    render(
      <rig.App path="/reports">
        <ReportsPage />
      </rig.App>,
    );
    expect(await screen.findByText("Managers and admins only", {}, SLOW)).toBeTruthy();
    expect(screen.queryByTestId("report-work-orders")).toBeNull();
  });
});
