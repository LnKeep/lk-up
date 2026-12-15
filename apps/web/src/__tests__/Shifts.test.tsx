// Contracts §88 on screen: a person on a roster has their shift's hours as capacity in Team week
// (days off greyed, a load on a day off over), «Group by shift» puts the rows under their shifts
// with «No shift» for the rest; a manager adds a shift and puts a person on the roster in
// Settings → Shifts, deletes a shift with its roster in one batch, and a technician reads the
// lists without the buttons; the manager's home lists who is on now.

import { type Op, testkit } from "@lkup/sync";
import { configure, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { activateLocale } from "../i18n.ts";
import { addDays } from "../lib/lists/dates.ts";
import { clearSessionToken } from "../lib/session.ts";
import { dateInZone, endOfDayMs } from "../lib/wo-form.ts";
import { CalendarPage } from "../pages/CalendarPage.tsx";
import { DashboardPage } from "../pages/DashboardPage.tsx";
import { ShiftsPage } from "../pages/settings/ShiftsPage.tsx";
import { createRig, type Rig, SITE_1, seedWorkOrder } from "./sync-rig.tsx";

const { pushAccepted } = testkit;
const SLOW_MS = 30_000;
const SLOW = { timeout: 10_000 };
configure({ asyncUtilTimeout: 8_000 });
const ZONE = "UTC";

/** Monday of the week two weeks from now, and the day `n` after it. */
function weekDay(n: number): string {
  const t = dateInZone(Date.now(), ZONE);
  const weekday = (new Date(`${t}T12:00:00Z`).getUTCDay() + 6) % 7;
  return addDays(t, 14 + n - weekday);
}

async function seed(rig: Rig, ops: (system: testkit.TestNode) => Promise<Op[]>): Promise<void> {
  await pushAccepted(rig.authority, rig.stand.system, await ops(rig.stand.system));
  rig.clock.advance(1000);
  await rig.loop.syncNow();
}

/** A shift of site 1 and a roster line for `person` from `from`; returns the shift id. */
async function seedShift(
  rig: Rig,
  person: string,
  shift: { name: string; starts: string; ends: string; days: number[] },
  from: string,
): Promise<string> {
  const { system } = rig.stand;
  const id = system.newId();
  await seed(rig, async (s) => [
    await s.op("shift", id, "create", { site_id: SITE_1, ...shift }),
    await s.op("shift_assignment", s.newId(), "create", {
      site_id: SITE_1,
      person_id: person,
      shift_id: id,
      from_date: from,
      to_date: null,
    }),
  ]);
  return id;
}

function rowOf(person: string): HTMLElement {
  const row = screen
    .getAllByTestId("cal-team-row")
    .find((r) => r.getAttribute("data-person") === person);
  if (!row) throw new Error(`no row for ${person}`);
  return row;
}

beforeEach(async () => {
  await activateLocale("en");
});
afterEach(() => {
  clearSessionToken();
  vi.unstubAllGlobals();
});

describe("Team week by the roster (contracts §88.1–88.2)", () => {
  it(
    "the shift's hours are the capacity, days off greyed and a load on one over; grouped by shift on the toggle",
    async () => {
      const rig = await createRig(880, "manager");
      const me = rig.person.actor_id;
      // Early: 07:00–15:00 on Monday to Wednesday = 24 h a week
      await seedShift(
        rig,
        me,
        { name: "Early", starts: "07:00", ends: "15:00", days: [1, 2, 3] },
        weekDay(0),
      );
      await seedWorkOrder(rig, {
        title: "Thursday job",
        due_at: endOfDayMs(weekDay(3), ZONE),
        assignee_id: me,
        estimate_min: 120,
      });
      render(
        <rig.App path={`/calendar?day=${weekDay(0)}&view=team`}>
          <CalendarPage />
        </rig.App>,
      );
      await screen.findByTestId("cal-team", {}, SLOW);
      // the person's row comes with the replica's people (later than the grid on a busy machine)
      const row = await waitFor(() => rowOf(me), SLOW);
      await waitFor(() =>
        expect(within(row).getByTestId("cal-load-text").textContent).toBe("2 h of 24 h"),
      );
      const cells = within(row).getAllByTestId("cal-team-cell");
      expect(cells.map((c) => c.getAttribute("data-off"))).toEqual([
        null,
        null,
        null,
        "true",
        "true",
        "true",
        "true",
      ]);
      // 2 h on Thursday, a day off: over its share of nothing
      expect(cells[3]?.getAttribute("data-overload")).toBe("true");
      expect(cells[0]?.getAttribute("data-overload")).toBeNull();
      expect(screen.getByTestId("cal-load-help").textContent).toContain("Settings → Shifts");

      // the toggle: the rows under their shifts, «No shift» for the rest, Unassigned last
      fireEvent.click(screen.getByTestId("cal-by-shift"));
      await waitFor(() =>
        expect(screen.getAllByTestId("cal-team-group-name").map((g) => g.textContent)).toContain(
          "Early · 07:00–15:00",
        ),
      );
      const groups = screen.getAllByTestId("cal-team-group");
      const early = groups.find((g) => g.getAttribute("data-group")?.startsWith("shift-"));
      expect(
        early &&
          within(early)
            .getAllByTestId("cal-team-row")
            .map((r) => r.dataset.person),
      ).toEqual([me]);
      expect(groups.at(-1)?.getAttribute("data-group")).toBe("unassigned");
      // off again: back to teams
      fireEvent.click(screen.getByTestId("cal-by-shift"));
      await waitFor(() =>
        expect(
          screen
            .getAllByTestId("cal-team-group")
            .some((g) => g.getAttribute("data-group")?.startsWith("shift-")),
        ).toBe(false),
      );
    },
    SLOW_MS,
  );

  it(
    "without a roster line in force the week is §81's hours, whatever shifts exist",
    async () => {
      const rig = await createRig(881, "manager");
      const me = rig.person.actor_id;
      // a roster line that starts the week after
      await seedShift(
        rig,
        me,
        { name: "Night", starts: "22:00", ends: "06:00", days: [1, 2, 3, 4, 5] },
        weekDay(7),
      );
      render(
        <rig.App path={`/calendar?day=${weekDay(0)}&view=team`}>
          <CalendarPage />
        </rig.App>,
      );
      await screen.findByTestId("cal-team", {}, SLOW);
      await waitFor(() =>
        expect(within(rowOf(me)).getByTestId("cal-load-text").textContent).toBe("0 h of 40 h"),
      );
      expect(
        within(rowOf(me))
          .getAllByTestId("cal-team-cell")
          .some((c) => c.getAttribute("data-off") === "true"),
      ).toBe(false);
    },
    SLOW_MS,
  );
});

describe("Settings → Shifts (contracts §88.1)", () => {
  it(
    "a manager adds a night shift and puts a person on the roster; deleting the shift removes its roster in one batch",
    async () => {
      const rig = await createRig(882, "manager");
      const me = rig.person.actor_id;
      render(
        <rig.App path="/settings/shifts">
          <ShiftsPage />
        </rig.App>,
      );
      fireEvent.click(await screen.findByTestId("shift-new", {}, SLOW));
      const form = screen.getByTestId("shift-form");
      fireEvent.change(within(form).getByTestId("shift-name"), { target: { value: "Night" } });
      fireEvent.change(within(form).getByTestId("shift-starts"), { target: { value: "22:00" } });
      fireEvent.change(within(form).getByTestId("shift-ends"), { target: { value: "06:00" } });
      fireEvent.click(within(form).getByTestId("shift-day-5")); // Friday off
      fireEvent.click(within(form).getByTestId("shift-save"));
      await waitFor(() => expect(screen.queryByTestId("shift-form")).toBeNull());
      const hours = await screen.findByTestId("shift-hours");
      expect(hours.textContent).toBe("22:00–06:00 (next day)");
      expect(screen.getByTestId("shift-days").textContent).toBe("Mon, Tue, Wed, Thu");

      // a taken name is refused in the form
      fireEvent.click(screen.getByTestId("shift-new"));
      fireEvent.change(screen.getByTestId("shift-name"), { target: { value: " night " } });
      fireEvent.click(screen.getByTestId("shift-save"));
      expect(
        await screen.findByText("There is already a shift with this name on this site."),
      ).toBeTruthy();
      fireEvent.click(within(screen.getByTestId("shift-form")).getByText("Cancel"));

      fireEvent.click(screen.getByTestId("roster-add"));
      const roster = screen.getByTestId("roster-form");
      fireEvent.change(within(roster).getByTestId("roster-person-pick"), {
        target: { value: me },
      });
      fireEvent.change(within(roster).getByTestId("roster-from"), {
        target: { value: "2026-10-05" },
      });
      fireEvent.click(within(roster).getByTestId("roster-save"));
      await waitFor(() => expect(screen.getAllByTestId("roster-person")).toHaveLength(1));
      await waitFor(async () => expect(await rig.appPending()).toEqual([]));
      const lines = [...rig.authority.store.scan("shift_assignment")];
      expect(lines).toHaveLength(1);
      const line = lines[0];
      expect(line?.cls === "editable" ? line.fields : {}).toMatchObject({
        person_id: me,
        site_id: SITE_1,
        from_date: "2026-10-05",
        to_date: null,
      });
      const shift = [...rig.authority.store.scan("shift")][0];
      expect(shift?.cls === "editable" ? shift.fields : {}).toMatchObject({
        name: "Night",
        starts: "22:00",
        ends: "06:00",
        days: [1, 2, 3, 4],
      });

      // delete: the shift and its roster go together
      const before = (await rig.db.outbox()).length;
      fireEvent.click(screen.getByRole("button", { name: "Delete" }));
      const dialog = await screen.findByTestId("shift-delete");
      fireEvent.click(within(dialog).getByRole("button", { name: "Delete" }));
      await waitFor(() => expect(screen.queryByTestId("shift-delete")).toBeNull());
      await waitFor(async () => expect(await rig.appPending()).toEqual([]));
      const ops = (await rig.db.outbox()).slice(before).map((r) => `${r.op.entity}:${r.op.kind}`);
      expect(ops).toEqual(["shift_assignment:delete", "shift:delete"]);
      expect(screen.queryAllByTestId("roster-person")).toHaveLength(0);
    },
    SLOW_MS,
  );

  it(
    "a technician reads the shifts and the roster without the buttons",
    async () => {
      const rig = await createRig(883, "technician");
      await seedShift(
        rig,
        rig.person.actor_id,
        { name: "Day", starts: "07:00", ends: "15:30", days: [1, 2, 3, 4, 5] },
        "2026-10-01",
      );
      render(
        <rig.App path="/settings/shifts">
          <ShiftsPage />
        </rig.App>,
      );
      expect((await screen.findByTestId("shift-name-cell", {}, SLOW)).textContent).toBe("Day");
      expect(screen.getByTestId("shift-hours").textContent).toBe("07:00–15:30");
      expect(screen.getAllByTestId("roster-person")).toHaveLength(1);
      expect(screen.queryByTestId("shift-new")).toBeNull();
      expect(screen.queryByTestId("roster-add")).toBeNull();
      expect(screen.queryByTestId("roster-remove")).toBeNull();
    },
    SLOW_MS,
  );
});

describe("Who is on now (contracts §88.2)", () => {
  it(
    "the manager's home lists the people whose shift covers this moment; none without shifts",
    async () => {
      const rig = await createRig(884, "manager");
      const me = rig.person.actor_id;
      const { unmount } = render(
        <rig.App path="/">
          <DashboardPage />
        </rig.App>,
      );
      await screen.findByTestId("home-counters", {}, SLOW);
      expect(screen.queryByTestId("home-on-shift")).toBeNull();
      unmount();
      // a 24-hour shift every day since yesterday covers now
      const yesterday = addDays(dateInZone(Date.now(), ZONE), -1);
      await seedShift(
        rig,
        me,
        { name: "Round the clock", starts: "00:00", ends: "00:00", days: [1, 2, 3, 4, 5, 6, 7] },
        yesterday,
      );
      render(
        <rig.App path="/">
          <DashboardPage />
        </rig.App>,
      );
      const section = await screen.findByTestId("home-on-shift", {}, SLOW);
      expect(within(section).getByText("Round the clock")).toBeTruthy();
      expect(within(section).getByTestId("on-shift-until").textContent).toMatch(/^until /);
    },
    SLOW_MS,
  );
});
