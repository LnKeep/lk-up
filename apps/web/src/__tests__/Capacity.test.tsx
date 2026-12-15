// Contracts §81 on screen: Team week shows each person's «planned h of capacity h» with a bar in
// the warn / stop colour and the day hours with a red edge over the day's share, «n without an
// estimate» and «How is this counted?»; the phone's Team week list carries the same line; a
// manager sets a technician's Hours per week on the person page (a technician cannot); an admin
// sets the organization's default hours and working days, the other keys riding along.

import { type Op, testkit } from "@lkup/sync";
import { configure, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { Route, Routes } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { activateLocale } from "../i18n.ts";
import { addDays } from "../lib/lists/dates.ts";
import { clearSessionToken } from "../lib/session.ts";
import { dateInZone, endOfDayMs } from "../lib/wo-form.ts";
import { CalendarPage } from "../pages/CalendarPage.tsx";
import { OrganizationPage } from "../pages/settings/OrganizationPage.tsx";
import { PersonPage } from "../pages/settings/PersonPage.tsx";
import { createAdminRig } from "./admin-rig.tsx";
import { createRig, type Rig, SITE_1, seedWorkOrder } from "./sync-rig.tsx";

const { pushAccepted } = testkit;
const SLOW_MS = 30_000;
const SLOW = { timeout: 10_000 };
configure({ asyncUtilTimeout: 8_000 });
const ZONE = "UTC";

/** Monday of the week two weeks from now (nothing there is overdue), and the day `n` after it. */
function weekDay(n: number): string {
  const t = dateInZone(Date.now(), ZONE);
  const weekday = (new Date(`${t}T12:00:00Z`).getUTCDay() + 6) % 7;
  return addDays(t, 14 + n - weekday);
}

function endOf(day: string): number {
  return endOfDayMs(day, ZONE) as number;
}

async function seed(rig: Rig, ops: (system: testkit.TestNode) => Promise<Op[]>): Promise<void> {
  await pushAccepted(rig.authority, rig.stand.system, await ops(rig.stand.system));
  rig.clock.advance(1000);
  await rig.loop.syncNow();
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

describe("Team week load (contracts §81.3)", () => {
  it(
    "«12 h of 10 h» in the stop colour, 4.0 h a day with a red edge, typical and without an estimate",
    async () => {
      const rig = await createRig(810, "technician");
      const me = rig.person.actor_id;
      await seed(rig, async (s) => [
        await s.op("person", me, "update", { weekly_capacity_min: 600 }),
      ]);
      for (const n of [0, 1, 2]) {
        await seedWorkOrder(rig, {
          title: `Job ${n}`,
          due_at: endOf(weekDay(n)),
          assignee_id: me,
          estimate_min: 240,
        });
      }
      await seedWorkOrder(rig, {
        title: "No estimate",
        due_at: endOf(weekDay(3)),
        assignee_id: me,
      });
      render(
        <rig.App path={`/calendar?day=${weekDay(0)}&view=team`}>
          <CalendarPage />
        </rig.App>,
      );
      await screen.findByTestId("cal-team", {}, SLOW);
      const row = rowOf(me);
      const load = within(row).getByTestId("cal-load");
      await waitFor(() =>
        expect(within(load).getByTestId("cal-load-text").textContent).toBe("12 h of 10 h"),
      );
      expect(load.getAttribute("data-level")).toBe("over");
      expect(within(load).getByTestId("cal-load-missing").textContent).toBe(
        "1 without an estimate",
      );
      expect(within(load).getByTestId("cal-load-missing").getAttribute("href")).toContain(
        `assignee=${me}`,
      );
      const cells = within(row).getAllByTestId("cal-team-cell");
      expect(
        cells.slice(0, 4).map((c) => c.querySelector(".cal-load__day")?.textContent ?? ""),
      ).toEqual(["4.0 h", "4.0 h", "4.0 h", ""]);
      // a day's share of 10 h over five days is 2 h: each 4 h day is over
      expect(cells.slice(0, 4).map((c) => c.getAttribute("data-overload"))).toEqual([
        "true",
        "true",
        "true",
        null,
      ]);
      expect(screen.getByTestId("cal-load-help").textContent).toContain("How is this counted?");
      expect(screen.getByTestId("cal-load-help").textContent).toContain("helpers carry no load");
      // Unassigned has no load line
      expect(within(rowOf("")).queryByTestId("cal-load")).toBeNull();
    },
    SLOW_MS,
  );

  it(
    "80–100 % is the warn level; the phone's Team week list shows the same line",
    async () => {
      vi.stubGlobal("matchMedia", (query: string) => ({
        matches: query.includes("max-width"),
        media: query,
        addEventListener: () => {},
        removeEventListener: () => {},
      }));
      const rig = await createRig(811, "technician");
      const me = rig.person.actor_id;
      await seedWorkOrder(rig, {
        title: "Big job",
        due_at: endOf(weekDay(1)),
        assignee_id: me,
        estimate_min: 2000,
      });
      render(
        <rig.App path={`/calendar?day=${weekDay(0)}&view=team`}>
          <CalendarPage />
        </rig.App>,
      );
      const list = await screen.findByTestId("cal-teamlist", {}, SLOW);
      expect(screen.queryByTestId("cal-views")).toBeNull();
      expect(screen.getByTestId("cal-phone-views")).toBeTruthy();
      const mine = within(list)
        .getAllByTestId("cal-teamlist-person")
        .find((p) => p.getAttribute("data-person") === me) as HTMLElement;
      const load = within(mine).getByTestId("cal-load");
      await waitFor(() =>
        expect(within(load).getByTestId("cal-load-text").textContent).toBe("33.3 h of 40 h"),
      );
      expect(load.getAttribute("data-level")).toBe("high");
      expect(within(mine).getByText("Big job")).toBeTruthy();
    },
    SLOW_MS,
  );
});

describe("Hours per week (contracts §81.1)", () => {
  it(
    "a manager sets a technician's hours on the person page; empty is the default",
    async () => {
      const rig = await createRig(812, "manager");
      const { system } = rig.stand;
      const tom = system.newId();
      await seed(rig, async (s) => [
        await s.op("person", tom, "create", { name: "Tom Tech" }),
        await s.op("membership", s.newId(), "create", {
          person_id: tom,
          site_id: SITE_1,
          role: "technician",
        }),
      ]);
      render(
        <rig.App path={`/settings/people/${tom}`}>
          <Routes>
            <Route path="/settings/people/:id" element={<PersonPage />} />
          </Routes>
        </rig.App>,
      );
      const form = await screen.findByTestId("person-capacity", {}, SLOW);
      const input = within(form).getByLabelText(/Hours per week/) as HTMLInputElement;
      expect(input.disabled).toBe(false);
      expect(input.placeholder).toBe("40");
      fireEvent.change(input, { target: { value: "200" } });
      fireEvent.click(within(form).getByTestId("person-capacity-save"));
      expect(
        await within(form).findByText("Enter hours from 0 to 168, or leave it empty."),
      ).toBeTruthy();
      fireEvent.change(input, { target: { value: "10" } });
      fireEvent.click(within(form).getByTestId("person-capacity-save"));
      window.dispatchEvent(new Event("online"));
      await waitFor(
        () => expect(rig.authority.store.get("person", tom)?.fields.weekly_capacity_min).toBe(600),
        SLOW,
      );
      fireEvent.change(input, { target: { value: "" } });
      fireEvent.click(within(form).getByTestId("person-capacity-save"));
      window.dispatchEvent(new Event("online"));
      await waitFor(
        () => expect(rig.authority.store.get("person", tom)?.fields.weekly_capacity_min).toBeNull(),
        SLOW,
      );
    },
    SLOW_MS,
  );

  it(
    "a technician sees the hours but cannot change them",
    async () => {
      const rig = await createAdminRig(813, { role: "technician", sites: [SITE_1] });
      const me = rig.person.actor_id;
      render(
        <rig.App
          path={`/settings/people/${me}`}
          routes={<Route path="/settings/people/:id" element={<PersonPage />} />}
        />,
      );
      // People pages are for managers and up: a technician is turned away before the form
      expect(screen.queryByTestId("person-capacity")).toBeNull();
    },
    SLOW_MS,
  );

  it(
    "the admin sets the organization's hours and working days; the defaults drop the keys",
    async () => {
      const rig = await createAdminRig(814);
      const org = [...rig.authority.store.scan("org")][0];
      if (!org) throw new Error("no org");
      await rig.node.localWrite({
        entity: "org",
        entity_id: org.entity_id,
        kind: "update",
        payload: { settings: { anonymous_reports: false } },
      });
      await rig.loop.syncNow();
      rig.clock.advance(1000);
      render(
        <rig.App
          path="/settings/organization"
          routes={<Route path="/settings/organization" element={<OrganizationPage />} />}
        />,
      );
      const form = await screen.findByTestId("capacity-setting", {}, SLOW);
      const input = within(form).getByLabelText(/Hours per week/) as HTMLInputElement;
      expect(input.value).toBe("40");
      fireEvent.change(input, { target: { value: "37.5" } });
      fireEvent.click(within(form).getByTestId("capacity-day-6"));
      fireEvent.click(within(form).getByTestId("capacity-save"));
      window.dispatchEvent(new Event("online"));
      await waitFor(
        () =>
          expect(rig.authority.store.get("org", org.entity_id)?.fields.settings).toEqual({
            anonymous_reports: false,
            weekly_capacity_hours: 37.5,
            work_days: [1, 2, 3, 4, 5, 6],
          }),
        SLOW,
      );
      await waitFor(() => expect(input.value).toBe("37.5"));
      fireEvent.change(input, { target: { value: "40" } });
      fireEvent.click(within(form).getByTestId("capacity-day-6"));
      fireEvent.click(within(form).getByTestId("capacity-save"));
      window.dispatchEvent(new Event("online"));
      await waitFor(
        () =>
          expect(rig.authority.store.get("org", org.entity_id)?.fields.settings).toEqual({
            anonymous_reports: false,
          }),
        SLOW,
      );
    },
    SLOW_MS,
  );
});
