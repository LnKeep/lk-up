// `/calendar` (contracts §63) on the sync rig: the week places a work order on its due day, the
// tray holds the unscheduled ones, Move… and a drag (pointer events) write `due_at` = the end of
// the day in the site's zone through the replica (one op each), done work is faded and does not
// move, and an operator gets the honest empty state.

import { testkit } from "@lkup/sync";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { activateLocale } from "../i18n.ts";
import { addDays } from "../lib/lists/dates.ts";
import { clearSessionToken } from "../lib/session.ts";
import { dateInZone, endOfDayMs } from "../lib/wo-form.ts";
import { CalendarPage } from "../pages/CalendarPage.tsx";
import { createRig, type Rig, SITE_1, seedWorkOrder } from "./sync-rig.tsx";

// The rig's site has no timezone: UTC.
const ZONE = "UTC";

function today(): string {
  return dateInZone(Date.now(), ZONE);
}

/** Monday of the week two weeks from now (nothing there is overdue), and the day `n` after it. */
function weekDay(n: number): string {
  const t = today();
  const weekday = (new Date(`${t}T12:00:00Z`).getUTCDay() + 6) % 7;
  return addDays(t, 14 + n - weekday);
}

/** The calendar on that week. */
function at(extra = ""): string {
  return `/calendar?day=${weekDay(0)}${extra}`;
}

function endOf(day: string): number {
  return endOfDayMs(day, ZONE) as number;
}

/** The due date the authority holds (the page writes through its own node and syncs). */
function dueOf(rig: Rig, id: string): unknown {
  return rig.authority.store.get("work_order", id)?.fields.due_at;
}

/** The updates of one work order the authority accepted. */
function updatesOf(rig: Rig, id: string): number {
  return rig.authority.log.filter((e) => e.op.entity_id === id && e.op.kind === "update").length;
}

function column(day: string): HTMLElement {
  const cell = screen.getAllByTestId("cal-day").find((el) => el.getAttribute("data-day") === day);
  if (!cell) throw new Error(`no column for ${day}`);
  return cell;
}

describe("CalendarPage (contracts §63)", () => {
  beforeEach(async () => {
    await activateLocale("en");
  });
  afterEach(() => {
    clearSessionToken();
  });

  it("places work orders by due day, keeps the unscheduled in the tray, fades done work", async () => {
    const rig = await createRig(630, "technician");
    await seedWorkOrder(rig, { title: "Tuesday job", due_at: endOf(weekDay(1)) });
    await seedWorkOrder(rig, { title: "No date yet" });
    await seedWorkOrder(rig, {
      title: "Finished job",
      due_at: endOf(weekDay(3)),
      status: "done",
      closed_at: 1,
    });
    render(
      <rig.App path={at("&status=open,in_progress,on_hold,done")}>
        <CalendarPage />
      </rig.App>,
    );
    expect(await screen.findByRole("heading", { level: 1, name: "Calendar" })).toBeTruthy();
    // The heading renders before the work orders arrive from the replica: wait for them too (the
    // synchronous lookups were red once in the full gate under load, 2026-10-07).
    const tue = column(weekDay(1));
    expect(await within(tue).findByText("Tuesday job")).toBeTruthy();
    expect(await within(screen.getByTestId("cal-tray")).findByText("No date yet")).toBeTruthy();
    const done = (await within(column(weekDay(3))).findByText("Finished job")).closest(
      "li",
    ) as HTMLElement;
    expect(done.getAttribute("data-done")).toBe("true");
    expect(within(done).queryByRole("button", { name: /Move/ })).toBeNull();
    expect(done.getAttribute("data-movable")).toBeNull();
    expect(screen.getByTestId("cal-count").textContent).toContain("2 work orders");
  });

  it("Move… writes the end of the chosen day in the site's zone", async () => {
    const rig = await createRig(631, "technician");
    const id = await seedWorkOrder(rig, { title: "Pump seal", due_at: endOf(weekDay(1)) });
    render(
      <rig.App path={at()}>
        <CalendarPage />
      </rig.App>,
    );
    fireEvent.click(await screen.findByRole("button", { name: "Move Pump seal…" }));
    const dialog = await screen.findByRole("dialog", { name: "Move Pump seal" });
    fireEvent.change(within(dialog).getByLabelText("Due date"), {
      target: { value: weekDay(3) },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "Move" }));
    await waitFor(() => expect(dueOf(rig, id)).toBe(endOf(weekDay(3))));
    expect(updatesOf(rig, id)).toBe(1);
    await waitFor(() => expect(within(column(weekDay(3))).getByText("Pump seal")).toBeTruthy());
    expect(within(column(weekDay(1))).queryByText("Pump seal")).toBeNull();
    expect(screen.getByTestId("cal-note").textContent).toContain("is now due");
  });

  it("a drag from the tray onto a day sets the due date (pointer events, no library)", async () => {
    const rig = await createRig(632, "technician");
    const id = await seedWorkOrder(rig, { title: "Belt check" });
    render(
      <rig.App path={at()}>
        <CalendarPage />
      </rig.App>,
    );
    const item = (await within(screen.getByTestId("cal-tray")).findByText("Belt check")).closest(
      "li",
    ) as HTMLElement;
    expect(item.getAttribute("data-movable")).toBe("true");
    const target = column(weekDay(4));
    fireEvent.pointerDown(item, {
      pointerId: 1,
      button: 0,
      pointerType: "mouse",
      clientX: 10,
      clientY: 10,
    });
    fireEvent.pointerMove(target, {
      pointerId: 1,
      pointerType: "mouse",
      clientX: 300,
      clientY: 200,
    });
    await waitFor(() => expect(target.getAttribute("data-over")).toBe("true"));
    fireEvent.pointerUp(target, { pointerId: 1, pointerType: "mouse", clientX: 300, clientY: 200 });
    await waitFor(() => expect(dueOf(rig, id)).toBe(endOf(weekDay(4))));
    expect(updatesOf(rig, id)).toBe(1);

    // Escape cancels a drag: nothing written
    const moved = within(column(weekDay(4)))
      .getByText("Belt check")
      .closest("li") as HTMLElement;
    fireEvent.pointerDown(moved, {
      pointerId: 2,
      button: 0,
      pointerType: "mouse",
      clientX: 10,
      clientY: 10,
    });
    fireEvent.pointerMove(column(weekDay(5)), {
      pointerId: 2,
      pointerType: "mouse",
      clientX: 400,
      clientY: 200,
    });
    fireEvent.keyDown(window, { key: "Escape" });
    fireEvent.pointerUp(column(weekDay(5)), {
      pointerId: 2,
      pointerType: "mouse",
      clientX: 400,
      clientY: 200,
    });
    await new Promise((r) => setTimeout(r, 50));
    expect(dueOf(rig, id)).toBe(endOf(weekDay(4)));
    expect(updatesOf(rig, id)).toBe(1);
  });

  it("Team week groups the people under their teams, the rest under No team, Unassigned last (contracts §69.4)", async () => {
    const rig = await createRig(632, "technician");
    const me = rig.person.actor_id;
    const { system } = rig.stand;
    const team = system.newId();
    await testkit.pushAccepted(rig.authority, system, [
      await system.op("team", team, "create", {
        name: "Mechanics",
        site_id: SITE_1,
        member_ids: [me],
      }),
    ]);
    rig.clock.advance(1000);
    await seedWorkOrder(rig, { title: "Tuesday job", due_at: endOf(weekDay(1)), assignee_id: me });
    render(
      <rig.App path={at("&view=team")}>
        <CalendarPage />
      </rig.App>,
    );
    const view = await screen.findByTestId("cal-team");
    const groups = within(view).getAllByTestId("cal-team-group");
    const heads = groups.map(
      (g) => within(g).queryByTestId("cal-team-group-name")?.textContent ?? null,
    );
    expect(heads[0]).toBe("Mechanics");
    expect(heads.at(-1)).toBeNull(); // Unassigned, no heading
    const mechanics = groups[0] as HTMLElement;
    const rows = within(mechanics).getAllByTestId("cal-team-row");
    expect(rows.map((r) => r.getAttribute("data-person"))).toEqual([me]);
    expect(within(mechanics).getByText("Tuesday job")).toBeTruthy();
    const last = groups.at(-1) as HTMLElement;
    expect(
      within(last)
        .getAllByTestId("cal-team-row")
        .map((r) => r.getAttribute("data-person")),
    ).toEqual([""]);
  });

  it("an operator gets no calendar", async () => {
    const rig = await createRig(633, "operator");
    render(
      <rig.App path="/calendar">
        <CalendarPage />
      </rig.App>,
    );
    expect(await screen.findByText("Technicians and up use the calendar")).toBeTruthy();
    expect(screen.queryByTestId("cal-week")).toBeNull();
  });
});
