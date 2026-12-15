// PM by meter on screen (contracts §54): a manager plans a meter schedule — Trigger Meter, the
// asset's counter, "Every 250 h", "First due at" prefilled with the total + N, the lead — one
// create with the meter fields and the calendar ones filled and ignored; the schedule page and the
// list show the due value with its forecast; an edit moves "Next due at" or switches back to the
// calendar (the meter fields cleared). The meter page draws the chart with time to scale, the
// total, the rate per day and each schedule's "Due at … — forecast …" (or "not enough
// readings"); a work order's Readings block writes a reading with `work_order_id`.
// Phone test 0.13.0 (findings 8–9): the meter and the asset in either order, the unit by Every and
// in the hints, "New meter…" (a counter and its reading in one batch, then picked), and every
// number on the meter page, the schedule's facts and the list with its unit.

import { testkit } from "@lkup/sync";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { Route, Routes } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { activateLocale } from "../i18n.ts";
import { clearSessionToken } from "../lib/session.ts";
import { dateInZone, endOfDayMs } from "../lib/wo-form.ts";
import { MeterPage } from "../pages/MeterPage.tsx";
import { PmPage } from "../pages/PmPage.tsx";
import { PmNewPage, PmSchedulePage } from "../pages/PmSchedulePage.tsx";
import { WorkOrderDetailPage } from "../pages/WorkOrderDetailPage.tsx";
import { createRig, type Rig, SITE_1 } from "./sync-rig.tsx";

const { pushAccepted } = testkit;
const DAY = 86_400_000;

/** Text as read: the no-break space between a number and its unit reads as a space. */
function text(el: Element | null | undefined): string {
  return (el?.textContent ?? "").replace(/\u00a0/g, " ");
}

function renderAt(rig: Rig, path: string) {
  return render(
    <rig.App path={path}>
      <Routes>
        <Route path="/pm" element={<PmPage />} />
        <Route path="/pm/new" element={<PmNewPage />} />
        <Route path="/pm/:id" element={<PmSchedulePage />} />
        <Route path="/meters/:id" element={<MeterPage />} />
        <Route path="/work-orders/:id" element={<WorkOrderDetailPage />} />
        <Route path="/assets/:id" element={<h1>Asset page</h1>} />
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

interface Plant {
  asset: string;
  meter: string;
  /** When the last reading was taken. */
  last: number;
}

/** A filler with a Run hours counter read 20 and 10 days ago and now: 1000, 1160, 1320 h. */
async function plant(rig: Rig, values: number[] = [1000, 1160, 1320]): Promise<Plant> {
  const asset = await seed(rig, "asset", { site_id: SITE_1, name: "Filler" });
  const meter = await seed(rig, "meter", {
    site_id: SITE_1,
    asset_id: asset,
    name: "Run hours",
    unit: "h",
    kind: "counter",
  });
  const now = rig.clock.now();
  let last = now;
  for (const [i, value] of values.entries()) {
    last = now - (values.length - 1 - i) * 10 * DAY;
    await seed(
      rig,
      "meter_reading",
      { site_id: SITE_1, meter_id: meter, value, read_at: last },
      "append",
    );
  }
  return { asset, meter, last };
}

async function meterSchedule(rig: Rig, p: Plant, extra: Record<string, unknown> = {}) {
  return seed(rig, "pm_schedule", {
    site_id: SITE_1,
    asset_id: p.asset,
    title: "Gearbox oil",
    interval_count: 1,
    interval_unit: "year",
    start_at: p.last,
    mode: "meter",
    meter_id: p.meter,
    meter_interval: 250,
    meter_due: 1570,
    meter_lead: 20,
    ...extra,
  });
}

/** The files Export CSV hands to the browser (an `<a download>` click). */
function captureDownloads(): Array<{ name: string; blob: Blob }> {
  const saved: Array<{ name: string; blob: Blob }> = [];
  const blobs = new Map<string, Blob>();
  URL.createObjectURL = vi.fn((blob: Blob) => {
    const href = `blob:pm-${blobs.size}`;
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

function scheduleIds(rig: Rig): string[] {
  return [...rig.authority.store.scan("pm_schedule")].map((s) => s.entity_id);
}

function lastPatch(rig: Rig, id: string): Record<string, unknown> {
  const ops = rig.authority.log.filter(
    (e) => e.op.entity === "pm_schedule" && e.op.entity_id === id && e.op.kind === "update",
  );
  const payload = ops.at(-1)?.op.payload ?? {};
  return Object.fromEntries(
    Object.entries(payload).filter(([k]) => !k.startsWith("_") && k !== "updated_at"),
  );
}

describe("PM by meter (contracts §54)", () => {
  beforeEach(async () => {
    await activateLocale("en");
  });
  afterEach(() => {
    clearSessionToken();
  });

  it("a manager plans a meter schedule: the trigger, the prefilled first due value, one create; the page and the list show the forecast", async () => {
    const rig = await createRig(540, "manager");
    const p = await plant(rig);
    renderAt(rig, "/pm/new");
    const form = await screen.findByRole("form", { name: "PM schedule" });
    fireEvent.change(within(form).getByLabelText("Title"), { target: { value: "Gearbox oil" } });
    fireEvent.change(within(form).getByLabelText("Trigger"), { target: { value: "meter" } });
    // the calendar fields step aside
    expect(within(form).queryByLabelText("First due date")).toBeNull();
    expect(within(form).queryByLabelText("Lead time, days")).toBeNull();
    // nothing chosen: the meter is what is missing — no "choose the asset first" any more
    fireEvent.click(within(form).getByRole("button", { name: "Create schedule" }));
    expect(
      await within(form).findByText("Choose the counter meter the schedule follows."),
    ).toBeTruthy();
    expect(within(form).getByText("Enter an interval above zero.")).toBeTruthy();
    expect(await rig.db.outbox()).toEqual([]);
    // before a meter, the unit is said to come from it
    expect(within(form).getByText("In the unit of the meter chosen above.")).toBeTruthy();

    // the meter first (finding 8a): the pick lists the counters of every asset; it sets the asset
    const pick = within(form).getByLabelText("Meter") as HTMLSelectElement;
    expect([...pick.options].map((o) => o.text)).toEqual([
      "Choose a counter",
      "A-0001 · Filler — Run hours (h)",
    ]);
    expect(within(form).getByText("Picking a meter also sets the asset.")).toBeTruthy();
    fireEvent.change(pick, { target: { value: p.meter } });
    await waitFor(() =>
      expect((within(form).getByLabelText(/^Asset/) as HTMLSelectElement).value).toBe(p.asset),
    );
    expect((within(form).getByLabelText("Meter") as HTMLSelectElement).value).toBe(p.meter);
    expect(within(form).getByText("Now at 1,320 h.")).toBeTruthy();
    fireEvent.change(within(form).getByLabelText("Every"), { target: { value: "250" } });
    // the unit stands by Every, First due at and the lead, and in the trigger's hint (finding 8b)
    expect(within(form).getByText("Due every 250 h of Run hours.")).toBeTruthy();
    expect(
      [...form.querySelectorAll(".meter-form__value .meter__unit")].map((u) => u.textContent),
    ).toEqual(["h", "h", "h"]);
    // "First due at" follows the total + N until typed in
    await waitFor(() =>
      expect((within(form).getByLabelText(/^First due at/) as HTMLInputElement).value).toBe("1570"),
    );
    fireEvent.change(within(form).getByLabelText("Lead"), {
      target: { value: "20" },
    });
    // the preview: five due values, each with its forecast (16 h a day: 250 h is 15.6 days)
    const preview = within(form).getByTestId("pm-meter-preview");
    const items = within(preview).getAllByRole("listitem");
    expect(items.map((li) => li.getAttribute("data-value"))).toEqual([
      "1570",
      "1820",
      "2070",
      "2320",
      "2570",
    ]);
    const firstForecast = p.last + (250 / 16) * DAY;
    expect(items[0]?.querySelector("[data-forecast]")?.getAttribute("data-forecast")).toBe(
      dateInZone(firstForecast, "UTC"),
    );
    expect(items[0]?.textContent).toContain("forecast");

    fireEvent.click(within(form).getByRole("button", { name: "Create schedule" }));
    expect(await screen.findByRole("heading", { level: 1, name: "Gearbox oil" })).toBeTruthy();
    await waitFor(() => expect(scheduleIds(rig)).toHaveLength(1));
    const [id = ""] = scheduleIds(rig);
    expect(rig.authority.store.get("pm_schedule", id)?.fields).toMatchObject({
      asset_id: p.asset,
      mode: "meter",
      meter_id: p.meter,
      meter_interval: 250,
      meter_due: 1570,
      meter_lead: 20,
      interval_count: 1,
      interval_unit: "year",
    });
    const next = await screen.findByTestId("pm-meter-next-due");
    expect(next.getAttribute("data-value")).toBe("1570");
    expect(text(next)).toContain("at 1,570 h — forecast ≈ ");
    expect(text(screen.getByTestId("pm-meter-total"))).toContain("now 1,320 h");
    expect(text(screen.getByText(/^Every 250 h/))).toBe("Every 250 h · Meter: Run hours");
    expect(screen.getByText("20 h before it is due")).toBeTruthy();
  });

  it("the list shows Every 250 h · Meter and the due value with its forecast; an edit moves Next due at, or switches back to the calendar", async () => {
    const rig = await createRig(541, "manager");
    const p = await plant(rig);
    const id = await meterSchedule(rig, p);
    const view = renderAt(rig, "/pm");
    const row = (await screen.findByRole("link", { name: "Gearbox oil" })).closest("tr");
    expect(text(row)).toContain("Every 250 h");
    expect(text(row)).toContain("Meter");
    const due = within(row as HTMLElement).getByTestId("pm-list-meter-due");
    expect(text(due)).toMatch(/^1,570 h · forecast ≈ [A-Z][a-z]{2} \d{1,2}(, \d{4})? \(.+\)$/);
    expect(due.querySelector("[data-forecast]")?.getAttribute("data-forecast")).toBe(
      dateInZone(p.last + (250 / 16) * DAY, "UTC"),
    );
    // contracts §58.6, §59.3: the CSV's Repeats names the unit; Next due is just the number
    const saved = captureDownloads();
    fireEvent.click(screen.getByTestId("export-csv"));
    await waitFor(() => expect(saved).toHaveLength(1));
    const lines = ((await saved[0]?.blob.text()) ?? "").replace(/^\uFEFF/, "").split("\r\n");
    expect(lines[0]).toBe("Title,Asset,Repeats,Next due,Assignee,Status");
    expect(lines[1]).toBe("Gearbox oil,A-0001 · Filler,Every 250 h · Meter,1570,,Active");
    vi.restoreAllMocks();
    view.unmount();

    renderAt(rig, `/pm/${id}`);
    const form = await screen.findByRole("form", { name: "PM schedule" });
    expect((within(form).getByLabelText("Trigger") as HTMLSelectElement).value).toBe("meter");
    const nextDue = within(form).getByLabelText("Next due at") as HTMLInputElement;
    expect(nextDue.value).toBe("1570");
    fireEvent.change(nextDue, { target: { value: "1600" } });
    fireEvent.click(within(form).getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(lastPatch(rig, id)).toEqual({ meter_due: 1600 }));

    // back to the calendar: the mode and the cleared meter fields in one update
    fireEvent.change(within(form).getByLabelText("Trigger"), { target: { value: "calendar" } });
    fireEvent.change(within(form).getByLabelText("First due date"), {
      target: { value: "2026-10-05" },
    });
    fireEvent.click(within(form).getByRole("button", { name: "Save changes" }));
    await waitFor(() =>
      expect(lastPatch(rig, id)).toEqual({
        mode: "fixed",
        meter_id: null,
        meter_interval: null,
        meter_due: null,
        meter_lead: 0,
        start_at: endOfDayMs("2026-10-05", "UTC"),
        next_due_at: null,
      }),
    );
    const refused = rig.authority.log.filter((e) => e.receipt.result.status === "rejected");
    expect(refused).toEqual([]);
  });

  it("the meter page: the board (total, rate, next due with units), the chart with its threshold and forecast, time to scale; one reading is not enough", async () => {
    const rig = await createRig(542, "technician");
    const p = await plant(rig, [1000, 1080, 1320]);
    await meterSchedule(rig, p);
    const view = renderAt(rig, `/meters/${p.meter}`);
    expect(await screen.findByRole("heading", { level: 1, name: "Run hours" })).toBeTruthy();
    // every number with its unit (finding 9)
    expect(text(screen.getByTestId("meter-total"))).toBe("1,320 h");
    expect(text(screen.getByTestId("meter-rate"))).toBe("16 h/day");
    expect(screen.getByText("over the last 30 days")).toBeTruthy();
    const nextDue = screen.getByTestId("meter-next-due");
    expect(text(nextDue)).toBe("1,570 h");
    const forecastDay = dateInZone(p.last + (250 / 16) * DAY, "UTC");
    const board = screen.getByTestId("meter-board");
    expect(board.querySelector("[data-forecast]")?.getAttribute("data-forecast")).toBe(forecastDay);
    expect(text(board.querySelector("[data-forecast]"))).toMatch(/^≈ [A-Z][a-z]{2} \d{1,2}/);
    expect(within(board).getByRole("link", { name: "Gearbox oil" })).toBeTruthy();

    const chart = screen.getByTestId("meter-chart");
    expect(chart.getAttribute("data-count")).toBe("3");
    expect(chart.getAttribute("data-series")).toBe("total");
    // readings 10 days apart sit evenly on the time axis, whatever their values
    const dots = [...chart.querySelectorAll(".meter-chart__dot")].map((c) =>
      Number(c.getAttribute("cx")),
    );
    const [a = 0, b = 0, c = 0] = dots;
    expect(dots).toHaveLength(3);
    expect(Math.abs(b - a - (c - b))).toBeLessThan(0.3);
    // the next due value as a labelled threshold, the forecast to its day
    const due = within(chart).getByTestId("meter-chart-due");
    expect(due.getAttribute("data-value")).toBe("1570");
    expect(text(due)).toBe("Due at 1,570 h");
    expect(text(within(chart).getByTestId("meter-chart-forecast"))).toMatch(/^≈ /);
    // the y axis carries the unit on its top value; the readout the latest reading
    expect([...chart.querySelectorAll(".meter-chart__grid text")].map((t) => text(t)).at(-1)).toBe(
      "1,600 h",
    );
    expect(text(within(chart).getByTestId("meter-chart-readout"))).toContain("Total1,320 h");
    // picking a reading with the keys reads it out
    fireEvent.keyDown(within(chart).getByRole("slider"), { key: "ArrowLeft" });
    expect(text(within(chart).getByTestId("meter-chart-readout"))).toContain("Total1,080 h");

    const schedules = screen.getByTestId("meter-schedules");
    expect(schedules.textContent).toContain("Gearbox oil");
    expect(text(schedules)).toContain("Due at 1,570 h — forecast ≈ ");
    expect(schedules.querySelector("[data-forecast]")?.getAttribute("data-forecast")).toBe(
      forecastDay,
    );
    view.unmount();

    const lone = await plant(rig, [500]);
    await meterSchedule(rig, lone, { title: "Belt check", meter_due: 750 });
    renderAt(rig, `/meters/${lone.meter}`);
    expect(
      await screen.findByText(
        "Not enough readings yet: two, a day or more apart, in the last 30 days.",
      ),
    ).toBeTruthy();
    expect(text(screen.getByTestId("meter-rate"))).toBe("—");
    expect(screen.getByText("The trend appears after two readings.")).toBeTruthy();
    expect(screen.getByTestId("meter-schedules").textContent).toContain(
      "no forecast yet: not enough readings",
    );
  });

  it("the chart marks a reset where it happened; the total goes on across it", async () => {
    const rig = await createRig(545, "technician");
    const p = await plant(rig, [100, 150]);
    await seed(
      rig,
      "meter_reading",
      { site_id: SITE_1, meter_id: p.meter, value: 10, read_at: p.last + DAY, reset: true },
      "append",
    );
    renderAt(rig, `/meters/${p.meter}`);
    expect(await screen.findByRole("heading", { level: 1, name: "Run hours" })).toBeTruthy();
    expect(text(screen.getByTestId("meter-total"))).toBe("160 h");
    const chart = screen.getByTestId("meter-chart");
    expect(within(chart).getAllByTestId("meter-chart-reset")).toHaveLength(1);
    expect(text(within(chart).getByTestId("meter-chart-readout"))).toContain("counter reset");
    // no schedule follows the meter: no threshold, no forecast
    expect(within(chart).queryByTestId("meter-chart-due")).toBeNull();
    expect(within(chart).queryByTestId("meter-chart-forecast")).toBeNull();
    expect(screen.queryByTestId("meter-next-due")).toBeNull();
  });

  it("finding 8a: the asset changed under a chosen meter drops it with a note; another asset's only counter comes; no asset lists every counter", async () => {
    const rig = await createRig(546, "manager");
    const p = await plant(rig);
    const capper = await seed(rig, "asset", { site_id: SITE_1, name: "Capper" });
    const cycles = await seed(rig, "meter", {
      site_id: SITE_1,
      asset_id: capper,
      name: "Cycles",
      unit: "cycles",
      kind: "counter",
    });
    await seed(rig, "meter", {
      site_id: SITE_1,
      asset_id: capper,
      name: "Oil temperature",
      unit: "°C",
      kind: "gauge",
    });
    renderAt(rig, "/pm/new");
    const form = await screen.findByRole("form", { name: "PM schedule" });
    fireEvent.change(within(form).getByLabelText("Trigger"), { target: { value: "meter" } });
    // the asset first: its only counter comes by itself
    fireEvent.change(within(form).getByLabelText(/^Asset/), { target: { value: p.asset } });
    await waitFor(() =>
      expect((within(form).getByLabelText("Meter") as HTMLSelectElement).value).toBe(p.meter),
    );
    expect(
      [...(within(form).getByLabelText("Meter") as HTMLSelectElement).options].map((o) => o.text),
    ).toEqual(["Choose a counter", "Run hours (h)"]);
    fireEvent.change(within(form).getByLabelText("Every"), { target: { value: "250" } });
    await waitFor(() =>
      expect((within(form).getByLabelText(/^First due at/) as HTMLInputElement).value).toBe("1570"),
    );
    // another asset: Run hours is not on it, the Capper's only counter takes its place
    fireEvent.change(within(form).getByLabelText(/^Asset/), { target: { value: capper } });
    await waitFor(() =>
      expect((within(form).getByLabelText("Meter") as HTMLSelectElement).value).toBe(cycles),
    );
    expect(
      within(form).getByText(
        "Run hours is a meter of another asset: this asset's counter Cycles is chosen instead.",
      ),
    ).toBeTruthy();
    expect(form.querySelector(".meter-form__value .meter__unit")?.textContent).toBe("cycles");
    // "First due at" followed Run hours' total; Cycles has no reading yet: back to empty
    await waitFor(() =>
      expect((within(form).getByLabelText(/^First due at/) as HTMLInputElement).value).toBe(""),
    );
    expect((within(form).getByLabelText("Every") as HTMLInputElement).value).toBe("250");
    // no asset: the meter goes, and the pick lists every asset's counters (no gauges)
    fireEvent.change(within(form).getByLabelText(/^Asset/), { target: { value: "" } });
    await waitFor(() =>
      expect((within(form).getByLabelText("Meter") as HTMLSelectElement).value).toBe(""),
    );
    expect(
      within(form).getByText("No asset is chosen, so the meter Cycles was cleared."),
    ).toBeTruthy();
    const options = [...(within(form).getByLabelText("Meter") as HTMLSelectElement).options];
    expect(options.map((o) => o.text)).toEqual([
      "Choose a counter",
      "A-0001 · Filler — Run hours (h)",
      "A-0002 · Capper — Cycles (cycles)",
    ]);
    // picking the Capper's counter brings the Capper back; the note goes
    fireEvent.change(within(form).getByLabelText("Meter"), { target: { value: cycles } });
    await waitFor(() =>
      expect((within(form).getByLabelText(/^Asset/) as HTMLSelectElement).value).toBe(capper),
    );
    expect(within(form).queryByTestId("pm-meter-dropped")).toBeNull();
    expect(within(form).getByText("No reading yet.")).toBeTruthy();
  });

  it("finding 8c: New meter… makes a counter with its reading in one batch on the asset it names, and the form picks it", async () => {
    const rig = await createRig(547, "manager");
    const conveyor = await seed(rig, "asset", { site_id: SITE_1, name: "Conveyor" });
    renderAt(rig, "/pm/new");
    const form = await screen.findByRole("form", { name: "PM schedule" });
    fireEvent.change(within(form).getByLabelText("Title"), { target: { value: "Belt check" } });
    fireEvent.change(within(form).getByLabelText("Trigger"), { target: { value: "meter" } });
    expect(within(form).getByText("No counter meters yet: add one with New meter…")).toBeTruthy();
    expect((within(form).getByLabelText("Meter") as HTMLSelectElement).disabled).toBe(true);
    fireEvent.click(within(form).getByRole("button", { name: "New meter…" }));
    const dialog = await screen.findByTestId("new-meter-dialog");
    // without an asset on the form, the dialog asks for one
    fireEvent.click(within(dialog).getByRole("button", { name: "Add meter" }));
    expect(await within(dialog).findByText("Choose the asset the meter is on.")).toBeTruthy();
    fireEvent.change(within(dialog).getByLabelText("Asset"), { target: { value: conveyor } });
    fireEvent.change(within(dialog).getByLabelText("Name"), { target: { value: "Belt hours" } });
    fireEvent.change(within(dialog).getByLabelText("Unit"), { target: { value: "h" } });
    fireEvent.change(within(dialog).getByLabelText(/^Reading now/), { target: { value: "40" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Add meter" }));
    await waitFor(() => expect(screen.queryByTestId("new-meter-dialog")).toBeNull());
    // the form now follows the new counter on its asset; nothing of the schedule was written
    await waitFor(() =>
      expect((within(form).getByLabelText(/^Asset/) as HTMLSelectElement).value).toBe(conveyor),
    );
    const meterId = (within(form).getByLabelText("Meter") as HTMLSelectElement).value;
    expect(meterId).not.toBe("");
    expect(await within(form).findByText("Now at 40 h.")).toBeTruthy();
    expect(scheduleIds(rig)).toEqual([]);
    // the meter and then its first reading reach the authority, both accepted
    const readingsOfMeter = () =>
      [...rig.authority.store.scan("meter_reading")]
        .filter((r) => r.fields.meter_id === meterId)
        .map((r) => r.fields.value);
    await waitFor(() => expect(readingsOfMeter()).toEqual([40]));
    expect(rig.authority.store.get("meter", meterId)?.fields).toMatchObject({
      site_id: SITE_1,
      asset_id: conveyor,
      name: "Belt hours",
      unit: "h",
      kind: "counter",
    });
    const ops = rig.authority.log
      .filter((e) => e.op.entity === "meter" || e.op.entity === "meter_reading")
      .map((e) => [e.op.entity, e.op.kind, e.receipt.result.status]);
    expect(ops).toEqual([
      ["meter", "create", "accepted"],
      ["meter_reading", "append", "accepted"],
    ]);

    // the schedule on the new counter
    fireEvent.change(within(form).getByLabelText("Every"), { target: { value: "100" } });
    fireEvent.click(within(form).getByRole("button", { name: "Create schedule" }));
    expect(await screen.findByRole("heading", { level: 1, name: "Belt check" })).toBeTruthy();
    await waitFor(() => expect(scheduleIds(rig)).toHaveLength(1));
    expect(rig.authority.store.get("pm_schedule", scheduleIds(rig)[0] ?? "")?.fields).toMatchObject(
      {
        asset_id: conveyor,
        mode: "meter",
        meter_id: meterId,
        meter_interval: 100,
        meter_due: 140,
      },
    );
  });

  it("a work order's Readings block: the schedule's meter first, Add reading writes work_order_id", async () => {
    const rig = await createRig(543, "technician");
    const p = await plant(rig);
    const other = await seed(rig, "meter", {
      site_id: SITE_1,
      asset_id: p.asset,
      name: "Cycle counter",
      unit: "cycles",
      kind: "counter",
    });
    const schedule = await meterSchedule(rig, p);
    const wo = await seed(rig, "work_order", {
      type: "preventive",
      status: "open",
      site_id: SITE_1,
      asset_id: p.asset,
      title: "Gearbox oil",
      source_pm_id: schedule,
      description: "Due at 1570 h (reading 1575 on 2025-06-15).",
    });
    renderAt(rig, `/work-orders/${wo}`);
    const block = await screen.findByRole("region", { name: "Readings" });
    const rows = within(block).getAllByTestId("wo-reading-meter");
    expect(rows.map((r) => r.getAttribute("data-meter"))).toEqual([p.meter, other]);
    expect(rows[0]?.textContent).toContain("this schedule's meter");
    expect(text(rows[0])).toContain("1,320 h");

    fireEvent.click(within(rows[0] as HTMLElement).getByRole("button", { name: "Add reading" }));
    const form = within(rows[0] as HTMLElement).getByRole("form", { name: "New reading" });
    fireEvent.change(within(form).getByLabelText("Reading"), { target: { value: "1400" } });
    fireEvent.click(within(form).getByRole("button", { name: "Save reading" }));
    await waitFor(() =>
      expect(
        [...rig.authority.store.scan("meter_reading")].find((r) => r.fields.value === 1400)?.fields,
      ).toMatchObject({ meter_id: p.meter, work_order_id: wo, site_id: SITE_1 }),
    );
    expect(text(await within(rows[0] as HTMLElement).findByTestId("wo-reading-taken"))).toContain(
      "1,400 h",
    );
  });

  it("a work order on an asset without meters has no Readings block", async () => {
    const rig = await createRig(544, "technician");
    const asset = await seed(rig, "asset", { site_id: SITE_1, name: "Conveyor" });
    const wo = await seed(rig, "work_order", {
      status: "open",
      site_id: SITE_1,
      asset_id: asset,
      title: "Belt squeal",
    });
    renderAt(rig, `/work-orders/${wo}`);
    expect(await screen.findByRole("heading", { level: 1, name: "Belt squeal" })).toBeTruthy();
    expect(screen.queryByRole("region", { name: "Readings" })).toBeNull();
  });

  it("contracts §58.3: a meter an active schedule follows — Delete… names it and the kind stays Counter; paused, the meter is free", async () => {
    const rig = await createRig(583, "manager");
    const p = await plant(rig);
    const id = await meterSchedule(rig, p);
    const view = renderAt(rig, `/meters/${p.meter}`);
    expect(await screen.findByRole("heading", { level: 1, name: "Run hours" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Delete…" }));
    let dialog = await screen.findByTestId("delete-dialog");
    expect(within(dialog).getByTestId("delete-blockers").textContent).toBe(
      "Active PM schedules using it: 1",
    );
    fireEvent.click(within(dialog).getByRole("button", { name: "Close" }));
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    let form = await screen.findByTestId("meter-form");
    expect((within(form).getByLabelText("Kind") as HTMLSelectElement).disabled).toBe(true);
    expect(
      within(form).getByText(
        "Active PM schedules follow this meter, so it stays a counter. Pause them to change it.",
      ),
    ).toBeTruthy();
    fireEvent.click(within(form).getByRole("button", { name: "Cancel" }));
    view.unmount();

    // the schedule paused: the kind may change and the meter goes, back to its asset
    const { system } = rig.stand;
    await pushAccepted(rig.authority, system, [
      await system.op("pm_schedule", id, "update", { active: false }),
    ]);
    rig.clock.advance(1000);
    await rig.loop.syncNow();
    renderAt(rig, `/meters/${p.meter}`);
    expect(await screen.findByRole("heading", { level: 1, name: "Run hours" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    form = await screen.findByTestId("meter-form");
    await waitFor(() =>
      expect((within(form).getByLabelText("Kind") as HTMLSelectElement).disabled).toBe(false),
    );
    fireEvent.click(within(form).getByRole("button", { name: "Cancel" }));
    fireEvent.click(screen.getByRole("button", { name: "Delete…" }));
    dialog = await screen.findByTestId("delete-dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Delete" }));
    expect(await screen.findByRole("heading", { level: 1, name: "Asset page" })).toBeTruthy();
    await waitFor(() =>
      expect(rig.authority.store.get("meter", p.meter)?.fields.deleted_at).toBeTypeOf("number"),
    );
    expect(rig.authority.log.filter((e) => e.receipt.result.status === "rejected")).toEqual([]);
  });
});
