// Contracts §91.3 on screen: a saved report sent by email on a schedule. On the saved report's page
// a manager sees that email is off on the server, opens **Send by email…**, finds the managers and
// admins of the report's site (one without an address cannot be picked, a technician is not
// offered), saves a monthly schedule — the body the server gets — and sees it with its rule and
// recipients; asks for a copy now; deletes it after a confirmation. Settings → Scheduled reports
// lists every schedule with a link to its report; the hub shows the card to managers.

import { normalizeReportSpec } from "@lkup/schema";
import { configure, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { Route } from "react-router";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { activateLocale } from "../i18n.ts";
import type { ReportSchedule } from "../lib/admin.ts";
import { clearSessionToken } from "../lib/session.ts";
import { ReportBuilderPage } from "../pages/ReportBuilderPage.tsx";
import { SettingsPage } from "../pages/SettingsPage.tsx";
import { ReportSchedulesPage } from "../pages/settings/ReportSchedulesPage.tsx";
import {
  type AdminRig,
  createAdminRig,
  type FakeCall,
  type FakeReply,
  SITE_1,
} from "./admin-rig.tsx";

configure({ asyncUtilTimeout: 8_000 });
const SLOW = { timeout: 10_000 };

const ROUTES = (
  <>
    <Route path="/settings" element={<SettingsPage />} />
    <Route path="/settings/report-schedules" element={<ReportSchedulesPage />} />
    <Route path="/reports/saved/:id" element={<ReportBuilderPage key="saved" />} />
  </>
);

beforeEach(async () => {
  await activateLocale("en");
});

afterEach(() => {
  clearSessionToken();
});

/** A person with an email (or none) and one membership, written by the rig's admin. */
async function person(
  rig: AdminRig,
  name: string,
  role: "manager" | "technician" | "admin",
  email: string | null,
): Promise<string> {
  const id = rig.node.node.newId();
  await rig.node.localWrite({
    entity: "person",
    entity_id: id,
    kind: "create",
    payload: email ? { name, email } : { name },
  });
  await rig.node.localWrite({
    entity: "membership",
    kind: "create",
    payload: { person_id: id, site_id: SITE_1, role },
  });
  await rig.loop.syncNow();
  await rig.loop.syncNow();
  rig.clock.advance(1000);
  return id;
}

/** The fake server's schedules, answered as `/api/report-schedules` would. */
function scheduleServer(reportId: string, reportName: string) {
  const state: { email: "on" | "off"; schedules: ReportSchedule[] } = {
    email: "off",
    schedules: [],
  };
  const handler = (call: FakeCall): FakeReply => {
    const path = call.path;
    if (call.method === "GET" && path.startsWith("/api/report-schedules")) {
      return { status: 200, body: state };
    }
    if (call.method === "POST" && path === "/api/report-schedules") {
      const body = call.body as Record<string, unknown>;
      const schedule: ReportSchedule = {
        id: "01J00000000000000000000SCH",
        report_id: reportId,
        report_name: reportName,
        report_deleted: false,
        site_id: SITE_1,
        frequency: body.frequency as "weekly" | "monthly",
        weekday: (body.weekday as number | null) ?? null,
        month_day: (body.month_day as number | null) ?? null,
        minute: body.minute as number,
        timezone: body.timezone as string,
        recipients: (body.recipients as string[]).map((id) => ({
          person_id: id,
          name: "Mia Manager",
          has_email: true,
          allowed: true,
        })),
        created_by: "me",
        created_by_name: "Ada Admin",
        created_at: 0,
        updated_at: 0,
        next_run: Date.UTC(2026, 10, 3, 6, 30),
        last_due_at: null,
        last_sent_at: null,
      };
      state.schedules = [schedule];
      return { status: 201, body: { schedule } };
    }
    if (call.method === "POST" && path.endsWith("/copy")) {
      return { status: 200, body: { to: "mia@plant.example" } };
    }
    if (call.method === "DELETE" && path.startsWith("/api/report-schedules/")) {
      state.schedules = [];
      return { status: 204 };
    }
    return undefined;
  };
  return { state, handler };
}

describe("a saved report sent by email (contracts §91.3)", { timeout: 60_000 }, () => {
  it("a manager or an admin schedules it for managers of its site, gets a copy and deletes it", async () => {
    let server: ReturnType<typeof scheduleServer> | null = null;
    // the rig's person writes people and memberships: an administrator of the site
    const rig = await createAdminRig(940, {
      role: "admin",
      sites: [SITE_1],
      api: (call) => server?.handler(call),
    });
    const mia = await person(rig, "Mia Manager", "manager", "mia@plant.example");
    const nell = await person(rig, "Nell Noaddress", "manager", null);
    const tom = await person(rig, "Tom Tech", "technician", "tom@plant.example");
    const op = await rig.node.localWrite({
      entity: "saved_report",
      kind: "create",
      payload: {
        person_id: rig.person.actor_id,
        site_id: SITE_1,
        shared: false,
        name: "Stops by machine",
        spec: normalizeReportSpec({ dataset: "downtime", group: ["asset"] }),
        created_at: rig.clock.now(),
        updated_at: rig.clock.now(),
      },
    });
    await rig.loop.syncNow();
    server = scheduleServer(op.entity_id, "Stops by machine");

    render(<rig.App path={`/reports/saved/${op.entity_id}`} routes={ROUTES} />);
    const panel = await screen.findByTestId("rs-panel", {}, SLOW);
    expect(await within(panel).findByTestId("rs-email-off", {}, SLOW)).toBeTruthy();
    expect(within(panel).getByText("This report is not sent by email yet.")).toBeTruthy();

    fireEvent.click(within(panel).getByTestId("rb-email"));
    const dialog = await screen.findByTestId("rs-dialog");
    expect(within(dialog).getByTestId("rs-zone").textContent).toBe("Times are in UTC.");
    // the managers of the site; one without an address cannot be picked; no technician
    const box = (id: string) =>
      within(dialog).queryByTestId(`rs-recipient-${id}`) as HTMLInputElement | null;
    expect(box(mia)?.disabled).toBe(false);
    expect(box(nell)?.disabled).toBe(true);
    expect(box(tom)).toBeNull();
    expect(box(nell)?.parentElement?.textContent).toBe("Nell Noaddress (no email address)");
    expect(box(mia)?.parentElement?.textContent).toBe("Mia Manager");

    // nobody chosen: refused before the server
    fireEvent.click(within(dialog).getByTestId("rs-save"));
    expect((await within(dialog).findByTestId("rs-problem")).textContent).toBe(
      "Choose at least one person.",
    );
    expect(rig.calls.filter((c) => c.method === "POST")).toEqual([]);

    fireEvent.change(within(dialog).getByTestId("rs-frequency"), { target: { value: "monthly" } });
    fireEvent.change(within(dialog).getByTestId("rs-day"), { target: { value: "3" } });
    fireEvent.change(within(dialog).getByTestId("rs-time"), { target: { value: "06:30" } });
    fireEvent.click(box(mia) as HTMLInputElement);
    fireEvent.click(within(dialog).getByTestId("rs-save"));
    await waitFor(() => expect(screen.queryByTestId("rs-dialog")).toBeNull());
    const posted = rig.calls.find((c) => c.method === "POST" && c.path === "/api/report-schedules");
    expect(posted?.body).toEqual({
      report_id: op.entity_id,
      frequency: "monthly",
      weekday: null,
      month_day: 3,
      minute: 390,
      timezone: "UTC",
      recipients: [mia],
    });
    const item = await within(panel).findByTestId("rs-item", {}, SLOW);
    expect(within(item).getByTestId("rs-rule").textContent).toBe(
      "On day 3 of every month at 06:30",
    );
    expect(within(item).getByText("To: Mia Manager")).toBeTruthy();

    // a copy now
    fireEvent.click(within(item).getByTestId("rs-copy"));
    expect(
      await within(panel).findByText("A copy is on its way to mia@plant.example.", {}, SLOW),
    ).toBeTruthy();

    // delete after the confirmation
    fireEvent.click(within(item).getByTestId("rs-delete"));
    fireEvent.click(await screen.findByTestId("rs-delete-confirm"));
    expect(
      await within(panel).findByText("This report is not sent by email yet.", {}, SLOW),
    ).toBeTruthy();
    expect(rig.calls.some((c) => c.method === "DELETE")).toBe(true);
  });

  it("Settings → Scheduled reports lists every schedule with its report; the hub has the card", async () => {
    const server = scheduleServer("01J0000000000000000000REP1", "Work by type");
    server.state.email = "on";
    server.handler({
      method: "POST",
      path: "/api/report-schedules",
      body: {
        frequency: "weekly",
        weekday: 1,
        month_day: null,
        minute: 420,
        timezone: "UTC",
        recipients: ["P1"],
      },
    });
    const rig = await createAdminRig(941, {
      role: "manager",
      sites: [SITE_1],
      api: server.handler,
    });
    render(<rig.App path="/settings" routes={ROUTES} />);
    fireEvent.click(await screen.findByRole("link", { name: /^Scheduled reports/ }, SLOW));
    expect((await screen.findByRole("heading", { level: 1 }, SLOW)).textContent).toBe(
      "Scheduled reports",
    );
    const item = await screen.findByTestId("rs-item", {}, SLOW);
    expect(within(item).getByRole("link", { name: "Work by type" }).getAttribute("href")).toBe(
      "/reports/saved/01J0000000000000000000REP1",
    );
    expect(within(item).getByTestId("rs-rule").textContent).toBe("Every Monday at 07:00");
    expect(screen.queryByTestId("rs-email-off")).toBeNull();
  });
});
