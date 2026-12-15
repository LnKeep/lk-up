// Contracts §25 in the app: the unread count on More and on the Notifications entry, the list
// (newest first, unread marked, the text rendered from kind + params in the reader's language), a
// tap that opens the record and sets `read_at`, and Mark all read. The notifications are seeded by
// the stand's system the way the server's instance-signed ops create them.

import { I18nProvider } from "@lingui/react";
import { schemaRegistry, testkit } from "@lkup/sync";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { activateLocale, i18n } from "../i18n.ts";
import { kindsForRole } from "../lib/notifications.tsx";
import { clearSessionToken } from "../lib/session.ts";
import { NotificationsPage } from "../pages/NotificationsPage.tsx";
import { Shell } from "../shell/Shell.tsx";
import { SyncProvider } from "../sync/context.tsx";
import { createRig, type Rig, SITE_1, seedWorkOrder } from "./sync-rig.tsx";

async function notify(
  rig: Rig,
  kind: string,
  entityId: string,
  params: Record<string, unknown>,
  entity = "work_order",
): Promise<string> {
  const { system } = rig.stand;
  const id = system.newId();
  await testkit.pushAccepted(rig.authority, system, [
    await system.op("notification", id, "create", {
      person_id: rig.person.actor_id,
      kind,
      entity,
      entity_id: entityId,
      params,
      read_at: null,
    }),
  ]);
  rig.clock.advance(1000);
  await rig.loop.syncNow();
  return id;
}

function ShellApp({ rig, path }: { rig: Rig; path: string }) {
  return (
    <I18nProvider i18n={i18n}>
      <SyncProvider
        runtime={{
          db: rig.db,
          transport: rig.transport,
          policies: schemaRegistry(),
          live: null,
          timerMs: 0,
          clock: rig.clock,
        }}
      >
        <MemoryRouter initialEntries={[path]}>
          <Routes>
            <Route path="/" element={<Shell />}>
              <Route index element={<h1>Home</h1>} />
              <Route path="notifications" element={<NotificationsPage />} />
              <Route path="work-orders" element={<h1>Work orders list</h1>} />
              <Route path="work-orders/:id" element={<h1>Work order page</h1>} />
              <Route path="requests/:id" element={<h1>Request page</h1>} />
            </Route>
          </Routes>
        </MemoryRouter>
      </SyncProvider>
    </I18nProvider>
  );
}

/** The `read_at` of a notification on the server. */
function readAt(rig: Rig, id: string): unknown {
  return rig.authority.store.get("notification", id)?.fields.read_at;
}

describe("notifications in the app (contracts §25)", () => {
  beforeEach(async () => {
    await activateLocale("en");
  });
  afterEach(() => {
    clearSessionToken();
  });

  it("counts unread on the bell; the list is newest first; a tap opens and reads", async () => {
    const rig = await createRig(250, { role: "technician", systemWrites: true });
    const wo = await seedWorkOrder(rig, {
      title: "Pump leaking",
      assignee_id: rig.person.actor_id,
    });
    const first = await notify(rig, "wo_assigned", wo, { number: "WO-1", title: "Pump leaking" });
    const second = await notify(rig, "wo_comment", wo, {
      number: "WO-1",
      title: "Pump leaking",
      by: "Mia Manager",
    });
    render(<ShellApp rig={rig} path="/notifications" />);

    // the bell in the top rail (contracts §182.5): the count, and its name says it in words
    const entry = await screen.findByTestId("rail-bell");
    await waitFor(() => expect(within(entry).getByTestId("count-badge").textContent).toBe("2"));
    expect(entry.getAttribute("aria-label")).toBe("Notifications, 2 unread");
    expect(screen.queryByTestId("nav-notifications")).toBeNull();
    expect(
      within(screen.getByRole("button", { name: /More/ })).queryByTestId("count-badge"),
    ).toBeNull();

    const list = await screen.findByTestId("notification-list");
    const items = within(list).getAllByRole("link");
    expect(items.map((a) => a.textContent)).toEqual([
      expect.stringContaining("Mia Manager commented on WO-1: Pump leaking"),
      expect.stringContaining("WO-1 assigned to you: Pump leaking"),
    ]);
    expect(items.map((a) => a.getAttribute("data-unread"))).toEqual(["true", "true"]);
    expect(items[0]?.getAttribute("href")).toBe(`/work-orders/${wo}`);

    fireEvent.click(items[1] as HTMLElement);
    expect(await screen.findByRole("heading", { name: "Work order page" })).toBeTruthy();
    await waitFor(() => expect(within(entry).getByTestId("count-badge").textContent).toBe("1"));
    // the provider pushes its own writes: the server has it
    await waitFor(() => expect(typeof readAt(rig, first)).toBe("number"));
    expect(readAt(rig, second)).toBeNull();
  });

  it("a failed checklist item's notice says so (contracts §48); a reading's stays as it was", async () => {
    const rig = await createRig(253, { role: "manager", systemWrites: true });
    const pm = await seedWorkOrder(rig, { title: "Sealer heaters check" });
    const corrective = await seedWorkOrder(rig, {
      title: "Failed: Guards closed — Sealer 1",
      source_work_order_id: pm,
    });
    await notify(rig, "checklist_out_of_limits", corrective, {
      number: "WO-2",
      title: "Failed: Guards closed — Sealer 1",
      item: "Guards closed",
      asset: "Sealer 1",
      pm_number: "WO-1",
      reason: "failed",
    });
    await notify(rig, "checklist_out_of_limits", corrective, {
      number: "WO-3",
      title: "Heater temperature: 190 °C (limits 150–180 °C)",
      item: "Heater temperature",
      value: 190,
      unit: "°C",
      limits: "150–180 °C",
      pm_number: "WO-1",
    });
    render(<ShellApp rig={rig} path="/notifications" />);
    const list = await screen.findByTestId("notification-list");
    const items = within(list).getAllByRole("link");
    expect(items.map((a) => a.textContent)).toEqual([
      expect.stringContaining(
        "Out of limits on WO-1: Heater temperature: 190 °C (limits 150–180 °C) → WO-3",
      ),
      expect.stringContaining("Checklist item failed: Guards closed on Sealer 1 (WO-1)"),
    ]);
    expect(items[1]?.getAttribute("href")).toBe(`/work-orders/${corrective}`);
  });

  it("a daily digest (contracts §73.1) opens the dashboard and lists its counts, each to its filtered list", async () => {
    const rig = await createRig(254, { role: "manager", systemWrites: true });
    const id = await notify(
      rig,
      "daily_digest",
      SITE_1,
      {
        site: "Plant 1",
        date: "2026-10-02",
        open: 5,
        overdue: 2,
        due_today: 1,
        done_yesterday: 3,
        new_requests: 4,
        parts_low: 0,
        pm_generated: 1,
        // Contracts §84.3: warranties ending within 30 days.
        warranties_ending: 2,
        // Contracts §110.6: vendor documents expiring, tools overdue.
        vendor_docs_expiring: 1,
        tools_overdue: 3,
        // Contracts §169.3: the floor — remarks, quick fixes, the floor-only number.
        remarks_new: 3,
        remarks_seen: 2,
        remarks_fixed: 1,
        quick_fixes: 2,
        quick_fix_minutes: 45,
        floor_remarks: 2,
        checks: 6,
        checks_no: 2,
        // Contracts §171.5: the checks asked by moment and the ones not done in time.
        checks_asked: 8,
        checks_missed: 3,
        // Contracts §172.4: the washdowns recorded since yesterday 7:00.
        washdowns: 4,
      },
      "site",
    );
    render(<ShellApp rig={rig} path="/notifications" />);
    const list = await screen.findByTestId("notification-list");
    const main = within(list).getByText("Daily digest for Plant 1: 2 overdue, 1 due today, 5 open");
    expect(main.closest("a")?.getAttribute("href")).toBe("/");
    const counts = within(list).getByTestId("digest-counts");
    const lines = within(counts).getAllByRole("listitem");
    expect(lines.map((li) => li.textContent)).toEqual([
      "Open work orders: 5",
      "Overdue: 2",
      "Due today: 1",
      "Done yesterday: 3",
      "New requests since yesterday 7:00: 4",
      "Parts below minimum: 0",
      "PM work orders generated yesterday: 1",
      "Warranties ending within 30 days: 2",
      "Vendor documents expiring within 30 days: 1",
      "Tools overdue: 3",
      "Remarks sent since yesterday 7:00: 3",
      "Remarks seen: 2",
      "Remarks fixed: 1",
      "Quick fixes: 2",
      "Quick fix time: 45 min",
      "Floor-only remarks since yesterday 7:00: 2 (text not shown)",
      "Checks since yesterday 7:00: 6",
      "No answers in the checks: 2",
      // Contracts §171.5: one line, two counts
      "Checks asked since yesterday 7:00: 8 · not done in time: 3",
      // Contracts §172.4: the washdowns, one count
      "Washdowns since yesterday 7:00: 4",
    ]);
    const href = (name: string) => within(counts).getByRole("link", { name }).getAttribute("href");
    expect(href("Open work orders: 5")).toBe("/work-orders?status=open,in_progress,on_hold");
    expect(href("Overdue: 2")).toBe("/work-orders?due=overdue");
    expect(href("Due today: 1")).toBe("/work-orders?status=open,in_progress,on_hold&due=today");
    expect(href("Done yesterday: 3")).toBe("/work-orders?status=done,closed&sort=-updated");
    expect(href("New requests since yesterday 7:00: 4")).toBe(
      "/requests?created=2026-10-01..2026-10-02",
    );
    expect(href("PM work orders generated yesterday: 1")).toBe(
      "/work-orders?created=2026-10-01..2026-10-01&pm=any",
    );
    expect(href("Warranties ending within 30 days: 2")).toBe("/assets?warranty=ending");
    expect(href("Vendor documents expiring within 30 days: 1")).toBe(
      "/settings/vendors?documents=expiring",
    );
    expect(href("Tools overdue: 3")).toBe("/tools?state=overdue");
    // Contracts §169.3: the remarks lead to the Remarks list, the quick fixes to their filter; the
    // floor-only number leads nowhere (a manager's device holds none of those remarks)
    expect(href("Remarks sent since yesterday 7:00: 3")).toBe("/requests?kind=remark");
    expect(href("Remarks seen: 2")).toBe("/requests?kind=remark");
    expect(href("Remarks fixed: 1")).toBe("/requests?kind=remark");
    expect(href("Quick fixes: 2")).toBe("/work-orders?fix=quick&sort=-updated");
    expect(href("Quick fix time: 45 min")).toBe("/work-orders?fix=quick&sort=-updated");
    expect(
      within(counts).queryByRole("link", {
        name: "Floor-only remarks since yesterday 7:00: 2 (text not shown)",
      }),
    ).toBeNull();
    // Contracts §170.5: the checks have no list of their own, so their lines are said, not linked
    expect(
      within(counts).queryByRole("link", { name: "Checks since yesterday 7:00: 6" }),
    ).toBeNull();
    expect(within(counts).queryByRole("link", { name: "No answers in the checks: 2" })).toBeNull();
    expect(
      within(counts).queryByRole("link", {
        name: "Checks asked since yesterday 7:00: 8 · not done in time: 3",
      }),
    ).toBeNull();
    // Contracts §172.4: no list of washdowns either
    expect(
      within(counts).queryByRole("link", { name: "Washdowns since yesterday 7:00: 4" }),
    ).toBeNull();
    // a zero is said, not linked
    expect(within(counts).queryByRole("link", { name: "Parts below minimum: 0" })).toBeNull();

    fireEvent.click(within(counts).getByRole("link", { name: "Overdue: 2" }));
    expect(await screen.findByRole("heading", { name: "Work orders list" })).toBeTruthy();
    await waitFor(() => expect(typeof readAt(rig, id)).toBe("number"));
  });

  it("a digest without a check asked by moment has no such line, though the other checks lines stay (contracts §171.5)", async () => {
    const rig = await createRig(255, { role: "manager", systemWrites: true });
    await notify(
      rig,
      "daily_digest",
      SITE_1,
      { site: "Plant 1", date: "2026-10-02", open: 1, checks: 2, checks_no: 1, checks_missed: 4 },
      "site",
    );
    render(<ShellApp rig={rig} path="/notifications" />);
    const list = await screen.findByTestId("notification-list");
    const counts = within(list).getByTestId("digest-counts");
    const text = within(counts)
      .getAllByRole("listitem")
      .map((li) => li.textContent);
    expect(text).toContain("Checks since yesterday 7:00: 2");
    expect(text.some((line) => line?.includes("Checks asked"))).toBe(false);
    // and none for washdowns when there was none (contracts §172.4)
    expect(text.some((line) => line?.includes("Washdowns"))).toBe(false);
  });

  it("Mark all read clears both counts and reaches the server", async () => {
    const rig = await createRig(251, { role: "operator", systemWrites: true });
    const wo = await seedWorkOrder(rig, { title: "Belt", assignee_id: rig.person.actor_id });
    const req = rig.stand.system.newId();
    await testkit.pushAccepted(rig.authority, rig.stand.system, [
      await rig.stand.system.op("request", req, "create", {
        site_id: SITE_1,
        title: "Noise",
        reporter_id: rig.person.actor_id,
      }),
    ]);
    const a = await notify(rig, "wo_assigned", wo, { number: "WO-1", title: "Belt" });
    const b = await notify(
      rig,
      "request_rejected",
      req,
      { number: "REQ-1", title: "Noise", reason: "Duplicate" },
      "request",
    );
    render(<ShellApp rig={rig} path="/notifications" />);
    const list = await screen.findByTestId("notification-list");
    const links = within(list).getAllByRole("link");
    expect(links[0]?.textContent).toContain("Your request REQ-1 was rejected: Noise (Duplicate)");
    expect(links[0]?.getAttribute("href")).toBe(`/requests/${req}`);

    fireEvent.click(screen.getByTestId("mark-all-read"));
    await waitFor(() => expect(screen.queryAllByTestId("count-badge")).toHaveLength(0));
    expect((screen.getByTestId("mark-all-read") as HTMLButtonElement).disabled).toBe(true);
    expect(
      within(list)
        .getAllByRole("link")
        .map((l) => l.getAttribute("data-unread")),
    ).toEqual(["false", "false"]);
    await waitFor(() => expect(typeof readAt(rig, a)).toBe("number"));
    await waitFor(() => expect(typeof readAt(rig, b)).toBe("number"));
  });

  it("renders in Spanish, and says so when there is nothing", async () => {
    const rig = await createRig(252, { role: "manager", systemWrites: true });
    const empty = render(<ShellApp rig={rig} path="/notifications" />);
    expect(await screen.findByText("No notifications yet")).toBeTruthy();
    expect(screen.queryByTestId("count-badge")).toBeNull();
    empty.unmount();

    const wo = await seedWorkOrder(rig, { title: "Horno" });
    await notify(rig, "wo_overdue", wo, { number: "WO-1", title: "Horno" });
    await act(async () => {
      await activateLocale("es");
    });
    render(<ShellApp rig={rig} path="/notifications" />);
    const list = await screen.findByTestId("notification-list");
    expect(within(list).getByRole("link").textContent).toContain("WO-1 está vencida: Horno");
    expect(screen.getByRole("button", { name: "Marcar todo como leído" })).toBeTruthy();
  });
});

describe("the notification tails in the app (contracts §110)", () => {
  beforeEach(async () => {
    await activateLocale("en");
  });

  it("a PO waiting for approval, a server draft, a tool overdue and a contractor's comment: texts and links", async () => {
    const rig = await createRig(255, { role: "manager", systemWrites: true });
    const wo = await seedWorkOrder(rig, { title: "Pump" });
    const [po1, po2, t1, t2] = [1, 2, 3, 4].map(() => rig.stand.system.newId());
    await notify(
      rig,
      "po_approval_requested",
      po1 as string,
      { number: "PO-7", vendor: "Valley Supply", by: "Tom" },
      "purchase_order",
    );
    await notify(
      rig,
      "po_drafted",
      po2 as string,
      { number: "PO-8", vendor: "World" },
      "purchase_order",
    );
    await notify(
      rig,
      "tool_overdue",
      t1 as string,
      { number: "T-7", title: "Wrench", name: "Ann" },
      "asset",
    );
    await notify(rig, "tool_overdue", t2 as string, { title: "Drill", due_at: 1 }, "asset");
    await notify(rig, "wo_comment", wo, {
      number: "WO-1",
      title: "Pump",
      by: "Acme Electric",
      by_kind: "contractor",
    });
    await notify(rig, "wo_done", wo, {
      number: "WO-1",
      title: "Pump",
      by: "Acme Electric",
      by_kind: "contractor",
    });
    render(<ShellApp rig={rig} path="/notifications" />);
    const list = await screen.findByTestId("notification-list");
    const links = within(list).getAllByRole("link");
    const said = links.map((a) => [
      a.querySelector(".notif__text")?.textContent,
      a.getAttribute("href"),
    ]);
    expect(said).toEqual([
      ["Acme Electric (contractor link) marked WO-1 done: Pump", `/work-orders/${wo}`],
      ["Acme Electric (contractor link) commented on WO-1: Pump", `/work-orders/${wo}`],
      ["Tool Drill is overdue: please check it in", `/assets/${t2}`],
      ["Tool T-7 Wrench is overdue: Ann has it", `/assets/${t1}`],
      ["The server drafted PO-8 for World", `/purchase-orders/${po2}`],
      ["Tom asks to approve PO-7 for Valley Supply", `/purchase-orders/${po1}`],
    ]);

    await act(async () => {
      await activateLocale("es");
    });
    await waitFor(() =>
      expect(within(list).getAllByRole("link")[1]?.textContent).toContain(
        "Acme Electric (enlace de contratista) comentó en WO-1: Pump",
      ),
    );
  });

  it("an operator's remark reads «Remark from … on …» (or without the machine), opens the remark, in both languages (contracts §165.5)", async () => {
    const rig = await createRig(258, { role: "technician", systemWrites: true });
    const [r1, r2] = [1, 2].map(() => rig.stand.system.newId());
    await notify(
      rig,
      "remark_new",
      r1 as string,
      { number: "REQ-9", title: "Belt squeaks", by: "Olga", asset: "Press 4" },
      "request",
    );
    await notify(
      rig,
      "remark_new",
      r2 as string,
      { number: "REQ-10", title: "Guard is loose", by: "Omar", asset: null },
      "request",
    );
    render(<ShellApp rig={rig} path="/notifications" />);
    const list = await screen.findByTestId("notification-list");
    const said = () =>
      within(list)
        .getAllByRole("link")
        .map((a) => [a.querySelector(".notif__text")?.textContent, a.getAttribute("href")]);
    expect(said()).toEqual([
      ["Remark from Omar: Guard is loose", `/requests/${r2}`],
      ["Remark from Olga on Press 4: Belt squeaks", `/requests/${r1}`],
    ]);
    await act(async () => {
      await activateLocale("es");
    });
    await waitFor(() =>
      expect(said()[1]?.[0]).toBe("Observación de Olga en Press 4: Belt squeaks"),
    );
    expect(said()[0]?.[0]).toBe("Observación de Omar: Guard is loose");
  });

  it("a mechanic's «Seen» reads «Tom saw your remark: …», opens the remark, in both languages (contracts §166.2)", async () => {
    const rig = await createRig(259, { role: "operator", systemWrites: true });
    const remarkId = rig.stand.system.newId();
    await notify(
      rig,
      "remark_seen",
      remarkId,
      { number: "REQ-9", title: "Belt squeaks", by: "Tom" },
      "request",
    );
    render(<ShellApp rig={rig} path="/notifications" />);
    const list = await screen.findByTestId("notification-list");
    const said = () =>
      within(list)
        .getAllByRole("link")
        .map((a) => [a.querySelector(".notif__text")?.textContent, a.getAttribute("href")]);
    expect(said()).toEqual([["Tom saw your remark: Belt squeaks", `/requests/${remarkId}`]]);
    await act(async () => {
      await activateLocale("es");
    });
    await waitFor(() => expect(said()[0]?.[0]).toBe("Tom vio su observación: Belt squeaks"));
  });

  it("the switch for «Seen» is offered to everyone who may write a remark — an operator included — not to a viewer", () => {
    for (const role of ["operator", "technician", "manager", "admin"] as const) {
      expect(kindsForRole(role), role).toContain("remark_seen");
    }
    expect(kindsForRole("viewer")).not.toContain("remark_seen");
  });

  it("a mechanic's «Fixed» reads «Tom fixed “…”: belt tightened», opens the remark, in both languages, with and without the words (contracts §166.3)", async () => {
    const rig = await createRig(260, { role: "operator", systemWrites: true });
    const withWords = rig.stand.system.newId();
    const without = rig.stand.system.newId();
    await notify(
      rig,
      "remark_fixed",
      withWords,
      { number: "REQ-9", title: "Belt squeaks", by: "Tom", text: "belt tightened" },
      "request",
    );
    rig.clock.advance(1000);
    await notify(
      rig,
      "remark_fixed",
      without,
      { number: "REQ-10", title: "Caps jam", by: "Tom" },
      "request",
    );
    render(<ShellApp rig={rig} path="/notifications" />);
    const list = await screen.findByTestId("notification-list");
    const said = () =>
      within(list)
        .getAllByRole("link")
        .map((a) => [a.querySelector(".notif__text")?.textContent, a.getAttribute("href")]);
    expect(said()).toEqual([
      ["Tom fixed “Caps jam”", `/requests/${without}`],
      ["Tom fixed “Belt squeaks”: belt tightened", `/requests/${withWords}`],
    ]);
    await act(async () => {
      await activateLocale("es");
    });
    await waitFor(() =>
      expect(said().map((row) => row[0])).toEqual([
        "Tom arregló «Caps jam»",
        "Tom arregló «Belt squeaks»: belt tightened",
      ]),
    );
  });

  it("the switch for «Fixed» is offered to everyone who may write a remark — an operator included — not to a viewer", () => {
    for (const role of ["operator", "technician", "manager", "admin"] as const) {
      expect(kindsForRole(role), role).toContain("remark_fixed");
    }
    expect(kindsForRole("viewer")).not.toContain("remark_fixed");
  });

  it("the switch for a remark is offered to mechanics and up, not to an operator or a viewer", () => {
    expect(kindsForRole("operator")).not.toContain("remark_new");
    expect(kindsForRole("viewer")).not.toContain("remark_new");
    for (const role of ["technician", "manager", "admin"] as const) {
      expect(kindsForRole(role), role).toContain("remark_new");
    }
  });

  it("the switches: the PO notices for managers and up, a tool overdue for everyone", () => {
    expect(kindsForRole("operator")).toContain("tool_overdue");
    expect(kindsForRole("technician")).not.toContain("po_approval_requested");
    expect(kindsForRole("technician")).not.toContain("po_drafted");
    expect(kindsForRole("manager")).toEqual(
      expect.arrayContaining(["po_approval_requested", "po_drafted", "tool_overdue"]),
    );
    // Contracts §114.1: whoever may submit a PO hears its decision
    expect(kindsForRole("operator")).not.toContain("po_approved");
    expect(kindsForRole("technician")).toEqual(
      expect.arrayContaining(["po_approved", "po_rejected"]),
    );
  });

  it("an out-of-limits or failed answer of a contractor's link names them; a staff member's does not (contracts §114.5)", async () => {
    const rig = await createRig(257, { role: "manager", systemWrites: true });
    const wo = await seedWorkOrder(rig, { title: "Heater" });
    const reading = {
      number: "WO-30",
      title: "Heater temperature: 190 °C (limits 150–180 °C)",
      pm_number: "WO-12",
    };
    await notify(rig, "checklist_out_of_limits", wo, reading);
    await notify(rig, "checklist_out_of_limits", wo, {
      ...reading,
      by: "Acme Electric",
      by_kind: "contractor",
    });
    await notify(rig, "checklist_out_of_limits", wo, {
      number: "WO-31",
      title: "Failed: Guards closed — Sealer 1",
      item: "Guards closed",
      asset: "Sealer 1",
      pm_number: "WO-12",
      reason: "failed",
      by: "Acme Electric",
      by_kind: "contractor",
    });
    render(<ShellApp rig={rig} path="/notifications" />);
    const list = await screen.findByTestId("notification-list");
    const said = within(list)
      .getAllByRole("link")
      .map((a) => a.querySelector(".notif__text")?.textContent);
    expect(said).toEqual([
      "Acme Electric (contractor link) reported a failed checklist item: Guards closed on Sealer 1 (WO-12)",
      "Acme Electric (contractor link) reported out of limits on WO-12: Heater temperature: 190 °C (limits 150–180 °C) → WO-30",
      "Out of limits on WO-12: Heater temperature: 190 °C (limits 150–180 °C) → WO-30",
    ]);
    await act(async () => {
      await activateLocale("es");
    });
    await waitFor(() =>
      expect(within(list).getAllByRole("link")[1]?.textContent).toContain(
        "Acme Electric (enlace de contratista) informó fuera de límites en WO-12",
      ),
    );
  });

  it("the decision of a PO for the asker: texts, with the reason, and the link to the PO (contracts §114.1)", async () => {
    const rig = await createRig(256, { role: "technician", systemWrites: true });
    const [po1, po2] = [1, 2].map(() => rig.stand.system.newId());
    await notify(
      rig,
      "po_approved",
      po1 as string,
      { number: "PO-7", vendor: "Valley Supply", by: "Mia" },
      "purchase_order",
    );
    await notify(
      rig,
      "po_rejected",
      po2 as string,
      { number: "PO-8", vendor: "World", by: "Mia", reason: "Ask for a better price" },
      "purchase_order",
    );
    render(<ShellApp rig={rig} path="/notifications" />);
    const list = await screen.findByTestId("notification-list");
    const said = within(list)
      .getAllByRole("link")
      .map((a) => [a.querySelector(".notif__text")?.textContent, a.getAttribute("href")]);
    expect(said).toEqual([
      ["Mia rejected PO-8 for World: Ask for a better price", `/purchase-orders/${po2}`],
      ["Mia approved PO-7 for Valley Supply", `/purchase-orders/${po1}`],
    ]);
    await act(async () => {
      await activateLocale("es");
    });
    await waitFor(() =>
      expect(within(list).getAllByRole("link")[0]?.textContent).toContain(
        "Mia rechazó PO-8 de World: Ask for a better price",
      ),
    );
  });
});

describe("a paused webhook in the app (contracts §116.11)", () => {
  beforeEach(async () => {
    await activateLocale("en");
  });

  it("the bell line names the webhook, the tap opens its page, the Spanish line follows the language", async () => {
    const rig = await createRig(256, { role: "manager", systemWrites: true });
    const webhook = rig.stand.system.newId();
    await notify(rig, "webhook_paused", webhook, { name: "ERP" }, "webhook");
    render(<ShellApp rig={rig} path="/notifications" />);
    const list = await screen.findByTestId("notification-list");
    const link = within(list).getByRole("link");
    expect(link.querySelector(".notif__text")?.textContent).toBe(
      "Webhook ERP was paused: its deliveries keep failing",
    );
    expect(link.getAttribute("href")).toBe(`/settings/webhooks/${webhook}`);
    await act(async () => {
      await activateLocale("es");
    });
    await waitFor(() =>
      expect(within(list).getByRole("link").textContent).toContain(
        "El webhook ERP se pausó: sus envíos siguen fallando",
      ),
    );
  });

  it("the switch is for administrators only", () => {
    for (const role of ["operator", "technician", "manager"] as const) {
      expect(kindsForRole(role)).not.toContain("webhook_paused");
    }
    expect(kindsForRole("admin")).toContain("webhook_paused");
  });
});

describe("a rule's notice and its pause in the app (contracts §119.22)", () => {
  beforeEach(async () => {
    await activateLocale("en");
  });

  it("the notice says the rule's line with its note, the base line for a line it does not know; the tap opens the record; Spanish follows", async () => {
    const rig = await createRig(257, { role: "technician", systemWrites: true });
    const request = rig.stand.system.newId();
    const wo = rig.stand.system.newId();
    await notify(
      rig,
      "automation_notice",
      request,
      {
        rule: "Route requests",
        line: "request_created",
        number: "REQ-7",
        title: "Sparks from the panel",
        note: "Look at it first",
      },
      "request",
    );
    await notify(rig, "automation_notice", wo, {
      rule: "Escalate",
      line: "work_order_unassigned",
      number: "WO-9",
      title: "Pump leaking",
      minutes: 15,
    });
    await notify(rig, "automation_notice", wo, {
      rule: "Escalate",
      line: "work_order_status_changed",
      number: "WO-9",
      title: "Pump leaking",
      to: "in_progress",
    });
    await notify(rig, "automation_notice", wo, {
      rule: "Later rule",
      line: "from_the_future",
      number: "WO-9",
      title: "Pump leaking",
    });
    render(<ShellApp rig={rig} path="/notifications" />);
    const list = await screen.findByTestId("notification-list");
    const texts = () =>
      within(list)
        .getAllByRole("link")
        .map((a) => a.querySelector(".notif__text")?.textContent);
    expect(texts()).toEqual([
      "Later rule: WO-9 Pump leaking",
      "Escalate: WO-9 Pump leaking is now In progress",
      "Escalate: WO-9 has had no assignee for 15 min: Pump leaking",
      "Route requests: new request REQ-7: Sparks from the panel — Look at it first",
    ]);
    const hrefs = within(list)
      .getAllByRole("link")
      .map((a) => a.getAttribute("href"));
    expect(hrefs).toEqual([
      `/work-orders/${wo}`,
      `/work-orders/${wo}`,
      `/work-orders/${wo}`,
      `/requests/${request}`,
    ]);
    await act(async () => {
      await activateLocale("es");
    });
    await waitFor(() =>
      expect(texts()).toEqual([
        "Later rule: WO-9 Pump leaking",
        "Escalate: WO-9 Pump leaking ahora está En curso",
        "Escalate: WO-9 lleva 15 min sin responsable: Pump leaking",
        "Route requests: nueva solicitud REQ-7: Sparks from the panel — Look at it first",
      ]),
    );
  });

  it("the pause names the rule and the reason, the tap opens its page, Spanish follows; the switch is for managers and administrators", async () => {
    const rig = await createRig(258, { role: "manager", systemWrites: true });
    const rule = rig.stand.system.newId();
    await notify(
      rig,
      "automation_paused",
      rule,
      { name: "Escalate", reason: "owner" },
      "automation",
    );
    render(<ShellApp rig={rig} path="/notifications" />);
    const list = await screen.findByTestId("notification-list");
    const link = within(list).getByRole("link");
    expect(link.querySelector(".notif__text")?.textContent).toBe(
      "Rule Escalate was switched off: the person who saved it can no longer make these changes",
    );
    expect(link.getAttribute("href")).toBe(`/settings/automations/${rule}`);
    await act(async () => {
      await activateLocale("es");
    });
    await waitFor(() =>
      expect(within(list).getByRole("link").textContent).toContain(
        "La regla Escalate se desactivó: quien la guardó ya no puede hacer estos cambios",
      ),
    );
    for (const role of ["operator", "technician"] as const) {
      expect(kindsForRole(role)).not.toContain("automation_paused");
      expect(kindsForRole(role)).toContain("automation_notice");
    }
    for (const role of ["manager", "admin"] as const) {
      expect(kindsForRole(role)).toContain("automation_paused");
    }
  });
});
