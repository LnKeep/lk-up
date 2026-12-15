// Contracts §56 on the rendered pages: the filter bar (chips, the Filter menu — the phone's sheet
// is the same panel — the sort select and sortable headers, the count, Clear) with the state in
// the URL; Views (a built-in, save, apply, rename, reorder through writeMany, delete); Export CSV
// of every filtered row, not only the hundred on screen; the print view's markup; "Show 100
// more"; and the Work orders page rendering 100 rows of 10 000.

import { PersistentClientNode } from "@lkup/db-client";
import { type EditableState, testkit } from "@lkup/sync";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useLocation } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { activateLocale } from "../i18n.ts";
import { clearSessionToken } from "../lib/session.ts";
import { AssetsPage } from "../pages/AssetsPage.tsx";
import { RequestsPage } from "../pages/RequestsPage.tsx";
import { WorkOrdersPage } from "../pages/WorkOrdersPage.tsx";
import { createRig, type Rig, SITE_1, seedWorkOrder } from "./sync-rig.tsx";

const { pushAccepted } = testkit;

const SLOW = { timeout: 10_000 };
const DAY = 86_400_000;

function Url() {
  const location = useLocation();
  return <output data-testid="url">{`${location.pathname}${location.search}`}</output>;
}

function page(rig: Rig, path: string, element = <WorkOrdersPage />) {
  return render(
    <rig.App path={path}>
      {element}
      <Url />
    </rig.App>,
  );
}

/** A record created by the stand's system admin (someone else), pulled into the rig. */
async function seedBySystem(
  rig: Rig,
  entity: string,
  payload: Record<string, unknown>,
): Promise<string> {
  const { system } = rig.stand;
  const id = system.newId();
  await pushAccepted(rig.authority, system, [await system.op(entity, id, "create", payload)]);
  rig.clock.advance(1000);
  await rig.loop.syncNow();
  return id;
}

const url = () => screen.getByTestId("url").textContent ?? "";

function bodyRows(): HTMLElement[] {
  return within(screen.getByRole("table", { name: "Work orders" }))
    .getAllByRole("row")
    .slice(1);
}

/** `n` work orders straight into the device's database (no server round per record). */
async function injectWorkOrders(rig: Rig, n: number, now: number): Promise<void> {
  const states: EditableState[] = [];
  for (let i = 0; i < n; i += 1) {
    states.push({
      cls: "editable",
      entity: "work_order",
      entity_id: `01K0000000000000000${String(i).padStart(7, "0")}`,
      fields: {
        number: `WO-${i + 1}`,
        title: `Generated job ${i + 1}`,
        status: i % 5 === 4 ? "done" : "open",
        priority: ["low", "medium", "high", "critical"][i % 4],
        type: "corrective",
        site_id: SITE_1,
        due_at: now + (i % 30) * DAY,
        created_at: now - i * 60_000,
        updated_at: now - i * 60_000,
      },
      _clocks: {},
    });
  }
  await rig.db.write(states.map((state) => ({ t: "state" as const, state })));
  // The injected rows are this device's alone: no round may ask the server about them.
  rig.flags.offline = true;
}

/** What `<a download>` clicks saved. */
function captureDownloads(): Array<{ name: string; blob: Blob }> {
  const saved: Array<{ name: string; blob: Blob }> = [];
  const blobs = new Map<string, Blob>();
  URL.createObjectURL = vi.fn((blob: Blob) => {
    const href = `blob:list-${blobs.size}`;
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
  vi.restoreAllMocks();
  clearSessionToken();
  document.documentElement.classList.remove("lkup-list-printing");
});

describe("the filter bar on Work orders (contracts §56)", { timeout: 60_000 }, () => {
  it("filters from the URL and the Filter menu, chips, sort by header and select, Clear", async () => {
    const rig = await createRig(5601, "manager");
    const now = rig.clock.now();
    await seedWorkOrder(rig, { title: "Belt slipping", priority: "high", due_at: now + 3 * DAY });
    await seedWorkOrder(rig, { title: "Oil leak", priority: "high", due_at: now + DAY });
    await seedWorkOrder(rig, { title: "Paint guard", priority: "low" });
    await seedWorkOrder(rig, { title: "Old fix", priority: "high", status: "done" });
    page(rig, "/work-orders?status=open&priority=high");
    await waitFor(() => expect(bodyRows()).toHaveLength(2), SLOW);
    expect(screen.getByTestId("wo-count").textContent).toBe("2 work orders");
    const chips = screen.getByRole("list", { name: "Active filters" });
    expect(
      within(chips)
        .getAllByRole("button")
        .map((b) => b.textContent),
    ).toEqual(["Status: Open×", "Priority: High×", "Clear"]);
    // The Filter menu (the phone's sheet is this panel): its boxes reflect the URL.
    fireEvent.click(screen.getByTestId("filter-button"));
    const panel = screen.getByRole("dialog", { name: "Filters" });
    expect(within(panel).getByRole("checkbox", { name: "Open" })).toHaveProperty("checked", true);
    fireEvent.click(within(panel).getByRole("checkbox", { name: "Done" }));
    expect(url()).toBe("/work-orders?status=open,done&priority=high");
    await waitFor(() => expect(bodyRows()).toHaveLength(3));
    expect(within(panel).getByLabelText("Assignee")).toBeTruthy();
    expect(within(panel).getByLabelText("Due")).toBeTruthy();
    expect(within(panel).getByLabelText("Created")).toBeTruthy();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "Filters" })).toBeNull();

    // Sort by the Due header: aria-sort and the URL follow; the rows go soonest first.
    const due = screen.getByRole("columnheader", { name: /Due/ });
    fireEvent.click(within(due).getByRole("button"));
    expect(due.getAttribute("aria-sort")).toBe("ascending");
    expect(url()).toContain("sort=due");
    expect(bodyRows().map((r) => within(r).getAllByRole("cell")[1]?.textContent)).toEqual([
      "Oil leak",
      "Belt slipping",
      "Old fix", // no due date: last
    ]);
    fireEvent.click(within(due).getByRole("button"));
    expect(due.getAttribute("aria-sort")).toBe("descending");
    expect((screen.getByLabelText("Sort") as HTMLSelectElement).value).toBe("-due");
    fireEvent.change(screen.getByLabelText("Sort"), { target: { value: "" } });
    expect(url()).not.toContain("sort=");

    // A chip removes its value; Clear empties everything, the URL too.
    fireEvent.click(screen.getByRole("button", { name: "Remove Status: Done" }));
    await waitFor(() => expect(bodyRows()).toHaveLength(2));
    fireEvent.click(screen.getByTestId("clear-filters"));
    expect(url()).toBe("/work-orders");
    await waitFor(() => expect(bodyRows()).toHaveLength(4));
    expect(screen.getByRole("button", { name: "All" }).getAttribute("aria-pressed")).toBe("true");

    // The search box writes `q`.
    fireEvent.change(screen.getByRole("searchbox", { name: "Search" }), {
      target: { value: "leak" },
    });
    expect(url()).toBe("/work-orders?q=leak");
    await waitFor(() => expect(bodyRows()).toHaveLength(1));
  });

  it("Mine is the assignee filter: the URL carries it and a reload keeps it", async () => {
    const rig = await createRig(5602, "technician");
    await seedWorkOrder(rig, { title: "Mine", assignee_id: rig.person.actor_id });
    await seedWorkOrder(rig, { title: "Theirs" });
    const first = page(rig, "/work-orders");
    await waitFor(() => expect(bodyRows()).toHaveLength(1), SLOW);
    fireEvent.click(screen.getByRole("button", { name: "All" }));
    expect(url()).toBe("/work-orders");
    await waitFor(() => expect(bodyRows()).toHaveLength(2));
    fireEvent.click(screen.getByRole("button", { name: "Mine" }));
    expect(url()).toBe("/work-orders?assignee=me");
    first.unmount();
    page(rig, "/work-orders?assignee=me");
    await waitFor(() => expect(bodyRows()).toHaveLength(1), SLOW);
    expect(screen.getByRole("button", { name: "Mine" }).getAttribute("aria-pressed")).toBe("true");
    // Contracts §138.2: Mine is the segment's state, not a chip (no «Assignee: Me», no badge).
    expect(screen.queryByRole("button", { name: "Remove Assignee: Me" })).toBeNull();
    expect(screen.queryByRole("list", { name: "Active filters" })).toBeNull();
  });

  it("the chips write the filters: Overdue shows its count, a second tap clears it, a lit chip raises no × chip and no badge (contracts §186.3)", async () => {
    const rig = await createRig(5604, "technician");
    // The filter reads the wall clock, not the rig's.
    const now = Date.now();
    await seedWorkOrder(rig, { title: "Late one", due_at: now - 2 * DAY });
    await seedWorkOrder(rig, { title: "Late two", due_at: now - 3 * DAY });
    await seedWorkOrder(rig, { title: "Later", due_at: now + 5 * DAY });
    await seedWorkOrder(rig, { title: "Paused", status: "on_hold" });
    page(rig, "/work-orders");
    await waitFor(() => expect(bodyRows()).toHaveLength(4), SLOW);
    const scope = screen.getByTestId("wo-scope");
    // the group is named by today's legend; the count is part of the chip's name
    expect(within(scope).getByRole("group", { name: "Which work orders" })).toBeTruthy();
    const overdue = within(scope).getByRole("button", { name: /^Overdue/ });
    expect(overdue.textContent).toBe("Overdue2");
    expect(overdue.getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(overdue);
    expect(url()).toBe("/work-orders?due=overdue");
    await waitFor(() => expect(bodyRows()).toHaveLength(2));
    expect(
      within(scope)
        .getByRole("button", { name: /^Overdue/ })
        .getAttribute("aria-pressed"),
    ).toBe("true");
    // its field has no × chip and no badge
    expect(screen.queryByRole("list", { name: "Active filters" })).toBeNull();
    expect(screen.getByTestId("filter-button").textContent).toBe("Filter");
    // Today writes the same field: it replaces Overdue, and Overdue still counts what it would show
    fireEvent.click(within(scope).getByRole("button", { name: "Today" }));
    expect(url()).toBe("/work-orders?due=today");
    await screen.findByTestId("list-empty");
    expect(screen.getByTestId("wo-count").textContent).toBe("0 work orders");
    expect(within(scope).getByRole("button", { name: /^Overdue/ }).textContent).toBe("Overdue2");
    // a second tap on the lit chip clears it
    fireEvent.click(within(scope).getByRole("button", { name: "Today" }));
    expect(url()).toBe("/work-orders");
    await waitFor(() => expect(bodyRows()).toHaveLength(4));
    // On hold writes `status`; the Filter sheet agrees (its box is on)
    fireEvent.click(within(scope).getByRole("button", { name: "On hold" }));
    expect(url()).toBe("/work-orders?status=on_hold");
    await waitFor(() => expect(bodyRows()).toHaveLength(1));
    expect(screen.queryByRole("list", { name: "Active filters" })).toBeNull();
    fireEvent.click(screen.getByTestId("filter-button"));
    const filters = screen.getByRole("dialog", { name: "Filters" });
    expect(within(filters).getByRole("checkbox", { name: "On hold" })).toHaveProperty(
      "checked",
      true,
    );
    fireEvent.click(within(filters).getByRole("button", { name: "Done" }));
    // another status beside it is no chip's state: On hold goes out, the × chips show both
    fireEvent.click(screen.getByTestId("filter-button"));
    fireEvent.click(
      within(screen.getByRole("dialog", { name: "Filters" })).getByRole("checkbox", {
        name: "Open",
      }),
    );
    await waitFor(() => expect(url()).toBe("/work-orders?status=open,on_hold"));
    expect(
      within(scope).getByRole("button", { name: "On hold" }).getAttribute("aria-pressed"),
    ).toBe("false");
    expect(
      within(screen.getByRole("list", { name: "Active filters" }))
        .getAllByRole("button")
        .map((b) => b.textContent),
    ).toEqual(["Status: Open×", "Status: On hold×", "Clear"]);
  });

  it("Views: a built-in, save, apply, rename, reorder in one unit, delete", async () => {
    const rig = await createRig(5603, "manager");
    const now = rig.clock.now();
    await seedWorkOrder(rig, { title: "Late", due_at: now - 2 * DAY });
    await seedWorkOrder(rig, { title: "Urgent", priority: "critical" });
    page(rig, "/work-orders");
    await waitFor(() => expect(bodyRows()).toHaveLength(2), SLOW);

    fireEvent.click(screen.getByRole("button", { name: "Views" }));
    let panel = screen.getByRole("dialog", { name: "Views" });
    const builtIns = within(panel).getByRole("list", { name: "Built-in views" });
    expect(
      within(builtIns)
        .getAllByRole("button")
        .map((b) => b.textContent),
    ).toEqual(["My open work orders", "Overdue", "Unassigned"]);
    fireEvent.click(within(builtIns).getByRole("button", { name: "Overdue" }));
    expect(url()).toBe("/work-orders?due=overdue&sort=due");
    await waitFor(() => expect(bodyRows()).toHaveLength(1));
    expect(screen.getByTestId("active-view").textContent).toBe("Overdue");

    // Save the current filters under a name.
    fireEvent.change(screen.getByRole("searchbox", { name: "Search" }), { target: { value: "l" } });
    fireEvent.click(screen.getByRole("button", { name: "Views" }));
    fireEvent.click(screen.getByRole("button", { name: "Save view…" }));
    let dialog = screen.getByTestId("view-dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Save" }));
    expect(within(dialog).getByRole("alert").textContent).toBe("Give the view a name.");
    fireEvent.change(within(dialog).getByLabelText("Name"), { target: { value: "Line 2 urgent" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(screen.queryByTestId("view-dialog")).toBeNull());
    expect(screen.getByTestId("active-view").textContent).toBe("Line 2 urgent");
    await waitFor(() => {
      const saved = [...rig.authority.store.scan("saved_view")];
      expect(saved.map((s) => [s.fields.name, s.fields.query, s.fields.person_id])).toEqual([
        ["Line 2 urgent", "due=overdue&sort=due&q=l", rig.person.actor_id],
      ]);
    }, SLOW);

    // A second view, then apply the first from the menu.
    fireEvent.click(screen.getByTestId("clear-filters"));
    fireEvent.click(screen.getByRole("button", { name: "Views" }));
    fireEvent.click(screen.getByRole("button", { name: "Save view…" }));
    dialog = screen.getByTestId("view-dialog");
    fireEvent.change(within(dialog).getByLabelText("Name"), { target: { value: "Everything" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(screen.queryByTestId("view-dialog")).toBeNull());
    fireEvent.click(screen.getByRole("button", { name: "Views" }));
    panel = screen.getByRole("dialog", { name: "Views" });
    const names = () =>
      within(screen.getByTestId("saved-views"))
        .getAllByRole("listitem")
        .map((li) => within(li).getAllByRole("button")[0]?.textContent);
    expect(names()).toEqual(["Line 2 urgent", "Everything"]);
    fireEvent.click(within(panel).getByRole("button", { name: "Line 2 urgent" }));
    expect(url()).toBe("/work-orders?due=overdue&sort=due&q=l");

    // Reorder: both renumbered positions go out as one unit (writeMany).
    const many = vi.spyOn(PersistentClientNode.prototype, "localWriteMany");
    fireEvent.click(screen.getByRole("button", { name: "Views" }));
    fireEvent.click(screen.getByRole("button", { name: "Move Everything up" }));
    await waitFor(() => expect(names()).toEqual(["Everything", "Line 2 urgent"]));
    expect(many).toHaveBeenCalledTimes(1);
    expect(many.mock.calls[0]?.[0]).toHaveLength(2);

    // Rename, then delete.
    fireEvent.click(screen.getByRole("button", { name: "Rename Line 2 urgent" }));
    dialog = screen.getByTestId("view-dialog");
    fireEvent.change(within(dialog).getByLabelText("Name"), { target: { value: "Overdue L" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Rename" }));
    await waitFor(() => expect(screen.queryByTestId("view-dialog")).toBeNull());
    fireEvent.click(screen.getByRole("button", { name: "Views" }));
    expect(names()).toEqual(["Everything", "Overdue L"]);
    fireEvent.click(screen.getByRole("button", { name: "Delete Everything" }));
    dialog = screen.getByTestId("view-dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Delete view" }));
    await waitFor(() => expect(screen.queryByTestId("view-dialog")).toBeNull());
    fireEvent.click(screen.getByRole("button", { name: "Views" }));
    expect(names()).toEqual(["Overdue L"]);
    await waitFor(() => {
      const live = [...rig.authority.store.scan("saved_view")].filter((s) => !s.fields.deleted_at);
      expect(live.map((s) => s.fields.name)).toEqual(["Overdue L"]);
    }, SLOW);
  });
});

describe("CSV, print and Show more (contracts §56)", { timeout: 60_000 }, () => {
  it("Export CSV writes every filtered row; the print view lists them all; Show 100 more", async () => {
    const rig = await createRig(5604, "manager");
    const now = Date.now();
    await injectWorkOrders(rig, 250, now);
    const saved = captureDownloads();
    page(rig, "/work-orders?status=open");
    // 200 of the 250 are open; the first hundred render.
    await waitFor(() => expect(bodyRows()).toHaveLength(100), SLOW);
    expect(screen.getByTestId("wo-count").textContent).toBe("200 work orders");

    fireEvent.click(screen.getByTestId("export-csv"));
    await waitFor(() => expect(saved).toHaveLength(1));
    expect(saved[0]?.name).toMatch(/^lkup-work-orders-\d{4}-\d{2}-\d{2}\.csv$/);
    const text = (await saved[0]?.blob.text()) ?? "";
    const lines = text.replace(/^﻿/, "").split("\r\n").filter(Boolean);
    expect(lines).toHaveLength(201);
    // contracts §69.4: the Team column beside the assignee; contracts §78.5: the hold reason last
    expect(lines[0]).toBe(
      "Number,Title,Status,Priority,Type,Asset,Assignee,Team,Due,Created,Hold reason",
    );

    const print = vi.fn();
    window.print = print;
    fireEvent.click(screen.getByTestId("print-list"));
    const view = await screen.findByTestId("list-print");
    expect(document.documentElement.classList.contains("lkup-list-printing")).toBe(true);
    expect(within(view).getByText("Test org")).toBeTruthy();
    expect(within(view).getByRole("heading", { name: "Work orders" })).toBeTruthy();
    expect(view.textContent).toContain("Status: Open");
    expect(view.textContent).toMatch(/Printed .+ · 200 rows/);
    expect(within(view).getAllByRole("row")).toHaveLength(201);
    await waitFor(() => expect(print).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.queryByTestId("list-print")).toBeNull());
    expect(document.documentElement.classList.contains("lkup-list-printing")).toBe(false);

    fireEvent.click(screen.getByRole("button", { name: "Show 100 more" }));
    expect(bodyRows()).toHaveLength(200);
    expect(screen.queryByTestId("show-more")).toBeNull();
    // A new filter starts from the first hundred again.
    fireEvent.change(screen.getByLabelText("Sort"), { target: { value: "number" } });
    expect(bodyRows()).toHaveLength(100);
  });

  it("the Work orders page renders 100 rows of 10 000", async () => {
    const rig = await createRig(5605, "manager");
    await injectWorkOrders(rig, 10_000, Date.now());
    const t0 = performance.now();
    await act(async () => {
      page(rig, "/work-orders");
    });
    await waitFor(() => expect(bodyRows()).toHaveLength(100), { timeout: 30_000 });
    const ms = performance.now() - t0;
    console.log(
      `[perf §56] /work-orders with 10 000 work orders: first 100 rows in ${ms.toFixed(0)} ms (jsdom)`,
    );
    expect(screen.getByTestId("wo-count").textContent).toBe("10,000 work orders");
    expect(screen.getByRole("button", { name: "Show 100 more" })).toBeTruthy();
  });
});

describe("requests and assets (contracts §56)", { timeout: 60_000 }, () => {
  it("the manager's triage tabs are ?status=; the other filters narrow every tab's count", async () => {
    const rig = await createRig(5606, "manager");
    const press = await seedBySystem(rig, "asset", { site_id: SITE_1, name: "Press", code: "P-1" });
    const req = (title: string, extra: Record<string, unknown>) =>
      seedBySystem(rig, "request", { site_id: SITE_1, title, status: "new", ...extra });
    await req("Press squeal", { asset_id: press, priority: "high" });
    await req("Floor wet", { priority: "high" });
    await req("Light out", { priority: "low" });
    page(rig, "/requests", <RequestsPage />);
    const panel = await screen.findByRole("tabpanel", {}, SLOW);
    await waitFor(() => expect(within(panel).getAllByRole("row").slice(1)).toHaveLength(3));
    expect(screen.getByRole("tab", { name: /^New/ }).getAttribute("aria-selected")).toBe("true");
    fireEvent.click(screen.getByRole("tab", { name: /^Accepted/ }));
    expect(url()).toBe("/requests?status=accepted");
    expect(
      within(screen.getByRole("tabpanel")).getByText("No accepted requests yet."),
    ).toBeTruthy();
    fireEvent.click(screen.getByRole("tab", { name: /^New/ }));
    // Status is the tabs' own: the Filter menu has no Status field for triage.
    fireEvent.click(screen.getByTestId("filter-button"));
    const filters = screen.getByRole("dialog", { name: "Filters" });
    expect(within(filters).queryByRole("group", { name: "Status" })).toBeNull();
    fireEvent.click(within(filters).getByRole("checkbox", { name: "High" }));
    expect(url()).toBe("/requests?status=new&priority=high");
    await waitFor(() =>
      expect(within(screen.getByRole("tabpanel")).getAllByRole("row").slice(1)).toHaveLength(2),
    );
    expect(screen.getByRole("tab", { name: /^New/ }).textContent).toBe("New2");
    expect(screen.getByTestId("request-count").textContent).toBe("2 requests");
  });

  it("the trees stay the default view; a filter or a sort switches to the flat list", async () => {
    const rig = await createRig(5607, "manager");
    const hall = await seedBySystem(rig, "location", { site_id: SITE_1, name: "Hall 1" });
    await seedBySystem(rig, "asset", { site_id: SITE_1, name: "Press", location_id: hall });
    await seedBySystem(rig, "asset", { site_id: SITE_1, name: "Loose pump", status: "down" });
    page(rig, "/assets", <AssetsPage />);
    expect(await screen.findByTestId("asset-tree-locations", {}, SLOW)).toBeTruthy();
    expect(screen.getByTestId("asset-count").textContent).toBe("2 assets");
    fireEvent.change(screen.getByLabelText("Sort"), { target: { value: "-name" } });
    expect(url()).toBe("/assets?sort=-name");
    const flat = screen.getByTestId("asset-results");
    expect(
      within(flat)
        .getAllByRole("link")
        .map((a) => a.textContent),
    ).toEqual(["Press", "Loose pump"]);
    fireEvent.change(screen.getByLabelText("Sort"), { target: { value: "" } });
    expect(screen.getByTestId("asset-tree-locations")).toBeTruthy();
    fireEvent.click(screen.getByTestId("filter-button"));
    const filters = screen.getByRole("dialog", { name: "Filters" });
    fireEvent.change(within(filters).getByLabelText("Location"), { target: { value: hall } });
    expect(url()).toBe(`/assets?location=${hall}`);
    expect(
      within(screen.getByTestId("asset-results"))
        .getAllByRole("link")
        .map((a) => a.textContent),
    ).toEqual(["Press"]);
    expect(screen.getByRole("button", { name: "Remove Location: Hall 1 and below" })).toBeTruthy();
  });
});
