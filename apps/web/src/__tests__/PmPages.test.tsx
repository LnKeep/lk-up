// `/pm`, `/pm/new`, `/pm/:id` (contracts §24): a manager plans a schedule with a checklist — one
// `pm_schedule` create, then its page with the facts, the next five dates and the generated work
// orders; an edit writes only the changed fields (a changed checklist is the next version, a moved
// next due date postpones); Pause / Resume flip `active`. Technicians read, operators get a note.

import { testkit } from "@lkup/sync";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { Route, Routes } from "react-router";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { activateLocale } from "../i18n.ts";
import { clearSessionToken } from "../lib/session.ts";
import { endOfDayMs } from "../lib/wo-form.ts";
import { PmPage } from "../pages/PmPage.tsx";
import { PmNewPage, PmSchedulePage } from "../pages/PmSchedulePage.tsx";
import { createRig, type Rig, SITE_1 } from "./sync-rig.tsx";

const { pushAccepted } = testkit;

const CHECKLIST = {
  version: 1,
  items: [
    { id: "i1", label: "Grease the bearings", kind: "pass_fail" },
    { id: "i2", label: "Oil level", kind: "text" },
  ],
};

function renderAt(rig: Rig, path: string) {
  return render(
    <rig.App path={path}>
      <Routes>
        <Route path="/pm" element={<PmPage />} />
        <Route path="/pm/new" element={<PmNewPage />} />
        <Route path="/pm/:id" element={<PmSchedulePage />} />
        <Route path="/work-orders" element={<h1>Work orders page</h1>} />
        <Route path="/work-orders/:id" element={<h1>Work order page</h1>} />
      </Routes>
    </rig.App>,
  );
}

/** A schedule created by the stand's admin, synced into the rig's replica. */
async function seedSchedule(rig: Rig, extra: Record<string, unknown> = {}): Promise<string> {
  const { system } = rig.stand;
  const id = system.newId();
  await pushAccepted(rig.authority, system, [
    await system.op("pm_schedule", id, "create", {
      site_id: SITE_1,
      title: "Weekly lubrication",
      interval_count: 1,
      interval_unit: "week",
      start_at: endOfDayMs("2026-10-05", "UTC"),
      checklist: CHECKLIST,
      ...extra,
    }),
  ]);
  rig.clock.advance(1000);
  await rig.loop.syncNow();
  return id;
}

/** What the server's generator commits for one due date, done by the stand's admin here. */
async function seedGenerated(rig: Rig, scheduleId: string, dueDate: string): Promise<string> {
  const { system } = rig.stand;
  const id = system.newId();
  const due = endOfDayMs(dueDate, "UTC");
  await pushAccepted(rig.authority, system, [
    await system.op("work_order", id, "create", {
      type: "preventive",
      status: "open",
      site_id: SITE_1,
      title: "Weekly lubrication",
      due_at: due,
      source_pm_id: scheduleId,
      checklist_snapshot: CHECKLIST,
    }),
    await system.op("pm_schedule", scheduleId, "update", {
      last_work_order_id: id,
      next_due_at: (due ?? 0) + 7 * 86_400_000,
    }),
  ]);
  rig.clock.advance(1000);
  await rig.loop.syncNow();
  return id;
}

/** The accepted ops on one schedule, payload keys without op metadata and stamps. */
function scheduleOps(rig: Rig, id: string) {
  return rig.authority.log
    .filter((e) => e.op.entity === "pm_schedule" && e.op.entity_id === id)
    .map((e) => ({
      kind: e.op.kind,
      status: e.receipt.result.status,
      keys: Object.keys(e.op.payload)
        .filter((k) => !k.startsWith("_") && k !== "updated_at" && k !== "created_at")
        .sort(),
    }));
}

function scheduleIds(rig: Rig): string[] {
  return [...rig.authority.store.scan("pm_schedule")].map((s) => s.entity_id);
}

function dates(list: HTMLElement): string[] {
  return within(list)
    .getAllByRole("listitem")
    .map((li) => li.getAttribute("data-date") ?? "");
}

describe("PM pages (contracts §24)", () => {
  beforeEach(async () => {
    await activateLocale("en");
  });
  afterEach(() => {
    clearSessionToken();
  });

  it("a manager plans a schedule with a checklist: one create, then its page", async () => {
    const rig = await createRig(210, "manager");
    renderAt(rig, "/pm");
    expect(await screen.findByText("No schedules yet")).toBeTruthy();
    fireEvent.click(screen.getAllByRole("link", { name: "New schedule" })[0] as HTMLElement);

    const form = await screen.findByRole("form", { name: "PM schedule" });
    // required: the title and the first due date; nothing is written without them
    fireEvent.click(within(form).getByRole("button", { name: "Create schedule" }));
    expect(await within(form).findByText("Give the schedule a title.")).toBeTruthy();
    expect(within(form).getByText("Choose the first due date.")).toBeTruthy();
    expect(await rig.db.outbox()).toEqual([]);

    fireEvent.change(within(form).getByLabelText("Title"), {
      target: { value: "Filler lubrication" },
    });
    fireEvent.change(within(form).getByLabelText("Every"), { target: { value: "2" } });
    fireEvent.change(within(form).getByLabelText("Unit"), { target: { value: "week" } });
    fireEvent.change(within(form).getByLabelText("First due date"), {
      target: { value: "2026-10-05" },
    });
    fireEvent.change(within(form).getByLabelText("Lead time, days"), { target: { value: "5" } });
    // the preview follows the form
    expect(dates(within(form).getByTestId("pm-preview"))).toEqual([
      "2026-10-05",
      "2026-10-19",
      "2026-11-02",
      "2026-11-16",
      "2026-11-30",
    ]);

    // the checklist editor: add two kinds, reorder, remove, and a blank item is refused
    const editor = within(form).getByTestId("pm-checklist-editor");
    fireEvent.click(within(editor).getByRole("button", { name: "Add pass/fail item" }));
    fireEvent.change(within(editor).getByLabelText("Item 1"), {
      target: { value: "Grease the bearings" },
    });
    fireEvent.click(within(editor).getByRole("button", { name: "Add text item" }));
    fireEvent.change(within(editor).getByLabelText("Item 2"), { target: { value: "Oil level" } });
    fireEvent.click(within(editor).getByRole("button", { name: "Add pass/fail item" }));
    expect(within(editor).getByText("3 of 50")).toBeTruthy();
    fireEvent.click(within(form).getByRole("button", { name: "Create schedule" }));
    expect(await within(editor).findByText("Say what to check, or remove the item.")).toBeTruthy();
    fireEvent.click(within(editor).getByRole("button", { name: "Remove item 3" }));
    fireEvent.click(within(editor).getByRole("button", { name: "Move item 2 up" }));
    expect(
      within(editor)
        .getAllByTestId("pm-item")
        .map((li) => (li.querySelector("input") as HTMLInputElement).value),
    ).toEqual(["Oil level", "Grease the bearings"]);
    expect((within(editor).getByLabelText("Answer for item 1") as HTMLSelectElement).value).toBe(
      "text",
    );

    fireEvent.click(within(form).getByRole("button", { name: "Create schedule" }));
    expect(
      await screen.findByRole("heading", { level: 1, name: "Filler lubrication" }),
    ).toBeTruthy();
    await waitFor(() => expect(scheduleIds(rig)).toHaveLength(1));
    const [id = ""] = scheduleIds(rig);
    expect(scheduleOps(rig, id)).toEqual([
      {
        kind: "create",
        status: "accepted",
        keys: [
          "active",
          "checklist",
          "interval_count",
          "interval_unit",
          "lead_days",
          "mode",
          "priority",
          "site_id",
          "start_at",
          "title",
        ],
      },
    ]);
    const fields = rig.authority.store.get("pm_schedule", id)?.fields ?? {};
    expect(fields).toMatchObject({
      title: "Filler lubrication",
      interval_count: 2,
      interval_unit: "week",
      mode: "fixed",
      lead_days: 5,
      active: true,
      start_at: endOfDayMs("2026-10-05", "UTC"),
    });
    const checklist = fields.checklist as { version: number; items: Array<{ label: string }> };
    expect(checklist.version).toBe(1);
    expect(checklist.items.map((i) => [i.label, (i as { kind?: string }).kind])).toEqual([
      ["Oil level", "text"],
      ["Grease the bearings", "pass_fail"],
    ]);
    // the page: next due date, the work order's day, nothing generated yet
    expect(screen.getByTestId("pm-next-due").getAttribute("data-date")).toBe("2026-10-05");
    expect(screen.getByTestId("pm-active").textContent).toBe("Active");
    expect(screen.getByText(/None yet/)).toBeTruthy();
  });

  it("typed items (contracts §38, §48): a number with its unit and limits, a photo required by default, the Required toggle, the work-order-on-fail switch; a technician reads the limits", async () => {
    const rig = await createRig(214, "manager");
    renderAt(rig, "/pm/new");
    const form = await screen.findByRole("form", { name: "PM schedule" });
    fireEvent.change(within(form).getByLabelText("Title"), {
      target: { value: "Sealer heaters check" },
    });
    fireEvent.change(within(form).getByLabelText("First due date"), {
      target: { value: "2026-10-05" },
    });
    const editor = within(form).getByTestId("pm-checklist-editor");
    fireEvent.click(within(editor).getByRole("button", { name: "Add number item" }));
    fireEvent.change(within(editor).getByLabelText("Item 1"), {
      target: { value: "Heater temperature" },
    });
    fireEvent.change(within(editor).getByLabelText("Unit for item 1"), { target: { value: "°C" } });
    fireEvent.change(within(editor).getByLabelText("Minimum for item 1"), {
      target: { value: "180" },
    });
    fireEvent.change(within(editor).getByLabelText("Maximum for item 1"), {
      target: { value: "150" },
    });
    expect(within(editor).getByTestId("pm-item-preview").textContent).toBe("180–150 °C");
    // reversed limits are refused before anything is written
    fireEvent.click(within(form).getByRole("button", { name: "Create schedule" }));
    expect(await within(editor).findByText("The minimum is above the maximum.")).toBeTruthy();
    expect(await rig.db.outbox()).toEqual([]);
    fireEvent.change(within(editor).getByLabelText("Minimum for item 1"), {
      target: { value: "150" },
    });
    fireEvent.change(within(editor).getByLabelText("Maximum for item 1"), {
      target: { value: "180" },
    });
    fireEvent.click(within(editor).getByLabelText("Item 1 is required"));
    fireEvent.click(within(editor).getByRole("button", { name: "Add photo item" }));
    fireEvent.change(within(editor).getByLabelText("Item 2"), {
      target: { value: "Photo of the sealing plate" },
    });
    expect((within(editor).getByLabelText("Item 2 is required") as HTMLInputElement).checked).toBe(
      true,
    );
    fireEvent.click(within(editor).getByRole("button", { name: "Add pass/fail item" }));
    fireEvent.change(within(editor).getByLabelText("Item 3"), {
      target: { value: "Guards closed" },
    });
    // contracts §48: the switch exists on pass/fail items only; on, a Fail makes a work order
    expect(within(editor).queryByLabelText("Item 1 creates a work order when it fails")).toBeNull();
    expect(within(editor).queryByLabelText("Item 2 creates a work order when it fails")).toBeNull();
    const failSwitch = within(editor).getByLabelText("Item 3 creates a work order when it fails");
    expect((failSwitch as HTMLInputElement).checked).toBe(false);
    fireEvent.click(failSwitch);
    fireEvent.click(within(editor).getByRole("button", { name: "Add pass/fail item" }));
    fireEvent.change(within(editor).getByLabelText("Item 4"), {
      target: { value: "Cables undamaged" },
    });
    fireEvent.click(within(form).getByRole("button", { name: "Create schedule" }));
    expect(
      await screen.findByRole("heading", { level: 1, name: "Sealer heaters check" }),
    ).toBeTruthy();
    await waitFor(() => expect(scheduleIds(rig)).toHaveLength(1));
    const [id = ""] = scheduleIds(rig);
    const checklist = rig.authority.store.get("pm_schedule", id)?.fields.checklist as {
      items: Record<string, unknown>[];
    };
    expect(checklist.items.map(({ id: _id, ...rest }) => rest)).toEqual([
      {
        label: "Heater temperature",
        kind: "number",
        unit: "°C",
        min: 150,
        max: 180,
        required: true,
      },
      { label: "Photo of the sealing plate", kind: "photo", required: true },
      { label: "Guards closed", kind: "pass_fail", fail_creates_wo: true },
      { label: "Cables undamaged", kind: "pass_fail" },
    ]);
    // the editor reads the flag back
    expect(
      (
        within(screen.getByTestId("pm-checklist-editor")).getByLabelText(
          "Item 3 creates a work order when it fails",
        ) as HTMLInputElement
      ).checked,
    ).toBe(true);

    // a technician reads the checklist with its limits and required marks
    const tech = await createRig(215, "technician");
    await seedSchedule(tech, { title: "Typed check", checklist });
    const techId = scheduleIds(tech)[0] ?? "";
    renderAt(tech, `/pm/${techId}`);
    const list = await screen.findByTestId("pm-checklist");
    expect(
      within(list)
        .getAllByRole("listitem")
        .map((li) => li.textContent),
    ).toEqual([
      "Heater temperature · Number · 150–180 °C · required",
      "Photo of the sealing plate · Photo · required",
      "Guards closed · Pass / fail · work order on fail",
      "Cables undamaged · Pass / fail",
    ]);
  });

  it("an edit sends only the changed fields; a new checklist is the next version; postpone; Pause and Resume", async () => {
    const rig = await createRig(211, "manager");
    const id = await seedSchedule(rig);
    const wo = await seedGenerated(rig, id, "2026-10-05");
    renderAt(rig, `/pm/${id}`);
    expect(
      await screen.findByRole("heading", { level: 1, name: "Weekly lubrication" }),
    ).toBeTruthy();
    // the generator moved the next due date a week on; the history has the work order
    expect(screen.getByTestId("pm-next-due").getAttribute("data-date")).toBe("2026-10-12");
    const history = screen.getByTestId("pm-history");
    expect(within(history).getByRole("link").getAttribute("href")).toBe(`/work-orders/${wo}`);
    expect(dates(history)).toEqual([""]);
    expect(history.querySelector("[data-date]")?.getAttribute("data-date")).toBe("2026-10-05");

    const form = screen.getByRole("form", { name: "PM schedule" });
    expect((within(form).getByLabelText("Next due date") as HTMLInputElement).value).toBe(
      "2026-10-12",
    );
    fireEvent.change(within(form).getByLabelText("Lead time, days"), { target: { value: "7" } });
    fireEvent.change(within(form).getByLabelText("Item 2"), {
      target: { value: "Oil level (sight glass)" },
    });
    fireEvent.click(within(form).getByRole("button", { name: "Save changes" }));
    expect(await within(form).findByText("Saved.")).toBeTruthy();
    await waitFor(() =>
      expect(scheduleOps(rig, id).at(-1)).toEqual({
        kind: "update",
        status: "accepted",
        keys: ["checklist", "lead_days"],
      }),
    );
    const after = rig.authority.store.get("pm_schedule", id)?.fields ?? {};
    expect(after.lead_days).toBe(7);
    expect(after.checklist).toEqual({
      version: 2,
      items: [
        { id: "i1", label: "Grease the bearings", kind: "pass_fail" },
        { id: "i2", label: "Oil level (sight glass)", kind: "text" },
      ],
    });

    // postpone: only next_due_at
    fireEvent.change(within(form).getByLabelText("Next due date"), {
      target: { value: "2026-10-16" },
    });
    expect(dates(within(form).getByTestId("pm-preview"))[0]).toBe("2026-10-16");
    fireEvent.click(within(form).getByRole("button", { name: "Save changes" }));
    await waitFor(() =>
      expect(rig.authority.store.get("pm_schedule", id)?.fields.next_due_at).toBe(
        endOfDayMs("2026-10-16", "UTC"),
      ),
    );
    expect(scheduleOps(rig, id).at(-1)?.keys).toEqual(["next_due_at"]);
    // saving again with nothing changed writes nothing
    const count = scheduleOps(rig, id).length;
    fireEvent.click(within(form).getByRole("button", { name: "Save changes" }));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(scheduleOps(rig, id)).toHaveLength(count);

    const bar = screen.getByRole("group", { name: "Schedule actions" });
    fireEvent.click(within(bar).getByRole("button", { name: "Pause" }));
    await waitFor(() => expect(screen.getByTestId("pm-active").textContent).toBe("Paused"));
    await waitFor(() =>
      expect(rig.authority.store.get("pm_schedule", id)?.fields.active).toBe(false),
    );
    fireEvent.click(within(bar).getByRole("button", { name: "Resume" }));
    await waitFor(() =>
      expect(rig.authority.store.get("pm_schedule", id)?.fields.active).toBe(true),
    );
    expect(
      scheduleOps(rig, id)
        .slice(-2)
        .map((o) => o.keys),
    ).toEqual([["active"], ["active"]]);
  });

  it("the list: active first by next due date; technicians read, operators get a note", async () => {
    const rig = await createRig(212, "technician");
    await seedSchedule(rig, { title: "Monthly belts", interval_unit: "month" });
    await seedSchedule(rig, {
      title: "Paused one",
      active: false,
      start_at: endOfDayMs("2026-09-01", "UTC"),
    });
    await seedSchedule(rig, {
      title: "Daily walk-round",
      interval_unit: "day",
      mode: "floating",
      start_at: endOfDayMs("2026-10-01", "UTC"),
    });
    renderAt(rig, "/pm");
    const table = await screen.findByRole("table", { name: "PM schedules" });
    const rows = within(table).getAllByRole("row").slice(1);
    expect(rows.map((r) => r.querySelector("a")?.textContent)).toEqual([
      "Daily walk-round",
      "Monthly belts",
      "Paused one",
    ]);
    expect(rows[0]?.textContent).toContain("Every day");
    expect(rows[0]?.textContent).toContain("Floating");
    expect(rows[1]?.textContent).toContain("Every month");
    expect(rows[1]?.textContent).toContain("Fixed calendar");
    expect(rows[2]?.textContent).toContain("Paused");
    expect(screen.queryByRole("link", { name: "New schedule" })).toBeNull();

    // a technician's schedule page: read-only checklist and preview, no form, no Pause
    fireEvent.click(within(table).getByRole("link", { name: "Daily walk-round" }));
    expect(await screen.findByRole("heading", { level: 1, name: "Daily walk-round" })).toBeTruthy();
    expect(screen.queryByRole("form", { name: "PM schedule" })).toBeNull();
    expect(screen.queryByRole("group", { name: "Schedule actions" })).toBeNull();
    expect(within(screen.getByTestId("pm-checklist")).getAllByRole("listitem")).toHaveLength(2);
    expect(dates(screen.getByTestId("pm-preview"))).toEqual([
      "2026-10-01",
      "2026-10-02",
      "2026-10-03",
      "2026-10-04",
      "2026-10-05",
    ]);

    // an operator's replica has no schedules at all
    const operator = await createRig(213, "operator");
    renderAt(operator, "/pm");
    expect(await screen.findByText("Managers plan preventive maintenance")).toBeTruthy();
  });

  it("technicians may not open the new schedule form", async () => {
    const rig = await createRig(214, "technician");
    renderAt(rig, "/pm/new");
    expect(await screen.findByText("Managers plan preventive maintenance")).toBeTruthy();
    expect(screen.queryByRole("form", { name: "PM schedule" })).toBeNull();
  });
});
