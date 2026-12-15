// `/work-orders/:id` (contracts §19, §20): the page with the sticky action bar. Every action is one
// `work_order` update followed by one `wo_status_transition` append, confirmed by the in-process
// authority; the badge follows the view at once. Done opens a sheet whose cause and action ride
// in the same update; the timeline holds transitions, comments and photos, newest last.
// Contracts §184: the section tabs under the header (a tab for each run the role sees), the runs
// in the order of the tabs below 1280 px and in two columns from there.

import { testkit } from "@lkup/sync";
import { PageHeaderCrumbs, type PageMenuItem, PageMenuSink } from "@lkup/ui";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { Route, Routes } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { activateLocale } from "../i18n.ts";
import { clearSessionToken } from "../lib/session.ts";
import { WorkOrderDetailPage } from "../pages/WorkOrderDetailPage.tsx";
import { type SyncContextValue, useSync } from "../sync/context.tsx";
import { createAdminRig } from "./admin-rig.tsx";
import { createRig, type Rig, SITE_1, seedWorkOrder } from "./sync-rig.tsx";

const { pushAccepted } = testkit;

function transitionsOf(rig: Rig, workOrderId: string) {
  return [...rig.authority.store.scan("wo_status_transition")]
    .filter((s) => s.cls === "row" && s.fields.work_order_id === workOrderId)
    .map((s) => [s.fields.from_status, s.fields.to_status, s.fields.reason ?? null]);
}

const CHECKLIST = {
  version: 2,
  items: [
    { id: "i1", label: "Grease the bearings", kind: "pass_fail" },
    { id: "i2", label: "Oil level", kind: "text" },
  ],
};

/**
 * jsdom has no `matchMedia`: this one answers the page's width queries (`(max-width: Npx)` holds
 * while the screen is at most N wide) and tells the listeners when the width moves.
 */
function screenWidth(initial: number): (width: number) => void {
  let width = initial;
  const listeners = new Set<() => void>();
  vi.stubGlobal("matchMedia", (query: string) => {
    const max = Number(/max-width:\s*(\d+)px/.exec(query)?.[1] ?? Number.NaN);
    return {
      get matches() {
        return width <= max;
      },
      media: query,
      addEventListener: (_type: string, on: () => void) => listeners.add(on),
      removeEventListener: (_type: string, on: () => void) => listeners.delete(on),
    };
  });
  return (next) => {
    width = next;
    act(() => {
      for (const on of listeners) on();
    });
  };
}

/** The runs of the page (`data-wo-group`) in document order. */
const runs = () =>
  [...document.querySelectorAll("[data-wo-group]")].map((el) => el.getAttribute("data-wo-group"));

/** True when `a` comes before `b` in the document. */
const before = (a: Element, b: Element) =>
  Boolean(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);

function renderPage(rig: Rig, id: string) {
  return render(
    <rig.App path={`/work-orders/${id}`}>
      <Routes>
        <Route path="/work-orders/:id" element={<WorkOrderDetailPage />} />
        <Route path="/work-orders" element={<h1>List</h1>} />
      </Routes>
    </rig.App>,
  );
}

/** The authority's update ops of one work order, payload keys without the op metadata. */
function updateKeysOf(rig: Rig, workOrderId: string): string[][] {
  return rig.authority.log
    .filter(
      (e) =>
        e.op.entity === "work_order" &&
        e.op.entity_id === workOrderId &&
        e.op.kind === "update" &&
        e.receipt.result.status === "accepted",
    )
    .map((e) =>
      Object.keys(e.op.payload)
        .filter((k) => !k.startsWith("_"))
        .sort(),
    );
}

describe("WorkOrderDetailPage (contracts §19, §20)", () => {
  beforeEach(async () => {
    await activateLocale("en");
  });
  afterEach(() => {
    clearSessionToken();
    vi.unstubAllGlobals();
  });

  it("Start then Done: two ops each, the badge follows, closed_at and closed_by are set", async () => {
    const rig = await createRig(130, "technician");
    const id = await seedWorkOrder(rig, {
      title: "Conveyor belt slipping",
      description: "Belt slips under load on line 2.",
      priority: "high",
      assignee_id: rig.person.actor_id,
    });
    renderPage(rig, id);
    expect((await screen.findByRole("heading", { level: 1 })).textContent).toBe(
      "Conveyor belt slipping",
    );
    expect(screen.getByText("WO-1")).toBeTruthy();
    expect(screen.getByTestId("wo-status").textContent).toBe("Open");
    expect(screen.getByText("Belt slips under load on line 2.")).toBeTruthy();
    expect(screen.getByText("No status changes, comments or photos yet.")).toBeTruthy();
    // a technician may edit the work order
    expect(screen.getByRole("link", { name: "Edit" }).getAttribute("href")).toBe(
      `/work-orders/${id}/edit`,
    );
    const bar = screen.getByRole("group", { name: "Status actions" });
    // from open only Start is allowed
    expect(
      within(bar)
        .getAllByRole("button")
        .map((b) => b.textContent),
    ).toEqual(["Start"]);

    fireEvent.click(within(bar).getByRole("button", { name: "Start" }));
    await waitFor(() => expect(screen.getByTestId("wo-status").textContent).toBe("In progress"));
    await waitFor(() =>
      expect(rig.authority.store.get("work_order", id)?.fields.status).toBe("in_progress"),
    );
    await waitFor(() => expect(transitionsOf(rig, id)).toEqual([["open", "in_progress", null]]));
    const history = screen.getByTestId("wo-timeline");
    expect(within(history).getAllByRole("listitem")).toHaveLength(1);
    expect(history.textContent).toContain("Open → In progress");
    expect(history.textContent).toContain(rig.person.actor_id.slice(-6));
    // from in_progress: on_hold, done, open (Close is the manager's)
    expect(
      within(bar)
        .getAllByRole("button")
        .map((b) => b.textContent),
    ).toEqual(["Hold", "Done", "Reopen"]);

    // Done opens the sheet: cause and action are optional and ride in the same update
    fireEvent.click(within(bar).getByRole("button", { name: "Done" }));
    const sheet = within(bar).getByTestId("wo-done");
    fireEvent.change(within(sheet).getByLabelText(/^Cause(optional)?$/), {
      target: { value: "  Worn belt  " },
    });
    fireEvent.change(within(sheet).getByLabelText(/Action taken/), {
      target: { value: "Replaced the belt and set the tension." },
    });
    fireEvent.click(within(sheet).getByRole("button", { name: "Confirm done" }));
    await waitFor(() => expect(screen.getByTestId("wo-status").textContent).toBe("Done"));
    await waitFor(() =>
      expect(rig.authority.store.get("work_order", id)?.fields.status).toBe("done"),
    );
    const fields = rig.authority.store.get("work_order", id)?.fields ?? {};
    expect(typeof fields.closed_at).toBe("number");
    expect(fields.closed_by).toBe(rig.person.actor_id);
    expect(fields.cause).toBe("Worn belt");
    expect(fields.action).toBe("Replaced the belt and set the tension.");
    // one update carried the status and the close-out together
    expect(updateKeysOf(rig, id).at(-1)).toEqual([
      "action",
      "cause",
      "closed_at",
      "closed_by",
      "status",
      "updated_at",
    ]);
    await waitFor(() =>
      expect(transitionsOf(rig, id)).toEqual([
        ["open", "in_progress", null],
        ["in_progress", "done", null],
      ]),
    );
    expect(within(history).getAllByRole("listitem")).toHaveLength(2);
    // newest last
    expect(within(history).getAllByRole("listitem")[1]?.textContent).toContain(
      "In progress → Done",
    );
    expect(screen.getByTestId("wo-cause").textContent).toBe("Worn belt");
    expect(screen.queryByTestId("wo-done")).toBeNull();
    // a technician may reopen but not close
    expect(
      within(bar)
        .getAllByRole("button")
        .map((b) => b.textContent),
    ).toEqual(["Reopen"]);
    // the outbox is empty: both rounds were confirmed
    await waitFor(async () => expect(await rig.appPending()).toEqual([]));
  });

  it("Hold asks for a reason and refuses without one; the reason lands on both ops", async () => {
    const rig = await createRig(131, "technician");
    const id = await seedWorkOrder(rig, {
      title: "Press stuck",
      status: "in_progress",
      assignee_id: rig.person.actor_id,
    });
    renderPage(rig, id);
    const bar = await screen.findByRole("group", { name: "Status actions" });
    fireEvent.click(within(bar).getByRole("button", { name: "Hold" }));
    const hold = screen.getByTestId("wo-hold");
    fireEvent.click(within(hold).getByRole("button", { name: "Confirm hold" }));
    expect((await within(hold).findByRole("alert")).textContent).toBe(
      "Choose a reason to put the work order on hold.",
    );
    expect(transitionsOf(rig, id)).toEqual([]);
    expect(screen.getByTestId("wo-status").textContent).toBe("In progress");

    fireEvent.change(within(hold).getByLabelText("Hold reason"), {
      target: { value: "waiting_parts" },
    });
    fireEvent.click(within(hold).getByRole("button", { name: "Confirm hold" }));
    await waitFor(() => expect(screen.getByTestId("wo-status").textContent).toBe("On hold"));
    await waitFor(() =>
      expect(rig.authority.store.get("work_order", id)?.fields).toMatchObject({
        status: "on_hold",
        hold_reason: "waiting_parts",
      }),
    );
    await waitFor(() =>
      expect(transitionsOf(rig, id)).toEqual([["in_progress", "on_hold", "waiting_parts"]]),
    );
    expect(screen.getByText("Waiting for parts")).toBeTruthy();
    expect(screen.queryByTestId("wo-hold")).toBeNull();
    expect(screen.getByTestId("wo-timeline").textContent).toContain(
      "In progress → On hold · Waiting for parts",
    );
  });

  it("Done without cause and action writes neither; Cancel closes the sheet without a write", async () => {
    const rig = await createRig(134, "technician");
    const id = await seedWorkOrder(rig, {
      title: "Filler leaking",
      status: "in_progress",
      assignee_id: rig.person.actor_id,
    });
    renderPage(rig, id);
    const bar = await screen.findByRole("group", { name: "Status actions" });
    fireEvent.click(within(bar).getByRole("button", { name: "Done" }));
    fireEvent.click(within(screen.getByTestId("wo-done")).getByRole("button", { name: "Cancel" }));
    expect(screen.queryByTestId("wo-done")).toBeNull();
    expect(await rig.db.outbox()).toEqual([]);

    fireEvent.click(within(bar).getByRole("button", { name: "Done" }));
    fireEvent.click(
      within(screen.getByTestId("wo-done")).getByRole("button", { name: "Confirm done" }),
    );
    await waitFor(() =>
      expect(rig.authority.store.get("work_order", id)?.fields.status).toBe("done"),
    );
    expect(updateKeysOf(rig, id).at(-1)).toEqual([
      "closed_at",
      "closed_by",
      "status",
      "updated_at",
    ]);
    expect(screen.queryByTestId("wo-cause")).toBeNull();
  });

  it("comments and photos join the timeline, newest last", async () => {
    const rig = await createRig(135, "technician");
    const id = await seedWorkOrder(rig, {
      title: "Guard sensor",
      status: "in_progress",
      assignee_id: rig.person.actor_id,
    });
    renderPage(rig, id);
    const composer = await screen.findByTestId("wo-composer");
    expect(screen.getByText("No status changes, comments or photos yet.")).toBeTruthy();

    // an empty comment is refused in the form, nothing is written
    fireEvent.click(within(composer).getByRole("button", { name: "Add comment" }));
    expect((await within(composer).findByRole("alert")).textContent).toBe("Write something first.");
    expect(await rig.db.outbox()).toEqual([]);

    rig.clock.advance(1000);
    fireEvent.change(within(composer).getByLabelText("Add a comment"), {
      target: { value: "Sensor bracket is loose.\nOrdered a new one." },
    });
    fireEvent.click(within(composer).getByRole("button", { name: "Add comment" }));
    const timeline = await screen.findByTestId("wo-timeline");
    await waitFor(() => expect(within(timeline).getAllByRole("listitem")).toHaveLength(1));
    const comment = within(timeline).getAllByRole("listitem")[0] as HTMLElement;
    expect(comment.dataset.kind).toBe("comment");
    expect(comment.textContent).toContain("Sensor bracket is loose.");
    expect((within(composer).getByLabelText("Add a comment") as HTMLTextAreaElement).value).toBe(
      "",
    );
    await waitFor(() => {
      const rows = [...rig.authority.store.scan("comment")].filter(
        (s) => s.cls === "row" && s.fields.entity_id === id,
      );
      expect(rows.map((r) => [r.fields.entity, r.fields.body, r.fields.by])).toEqual([
        ["work_order", "Sensor bracket is loose.\nOrdered a new one.", rig.person.actor_id],
      ]);
    });

    // a photo: the link op and the bytes are queued on the device together, then the sync loop
    // sends the op and uploads the bytes (contracts §23)
    rig.clock.advance(1000);
    const file = new File([new Uint8Array([1, 2, 3, 4])], "belt.jpg", { type: "image/jpeg" });
    fireEvent.change(within(composer).getByLabelText("Add photo"), { target: { files: [file] } });
    await waitFor(() => expect(within(timeline).getAllByRole("listitem")).toHaveLength(2));
    const photo = within(timeline).getAllByRole("listitem")[1] as HTMLElement;
    expect(photo.dataset.kind).toBe("attachment");
    await waitFor(() => expect(rig.transport.blobs.size).toBe(1));
    await waitFor(() => {
      const links = [...rig.authority.store.scan("attachment_link")].filter(
        (s) => s.cls === "row" && s.fields.entity_id === id,
      );
      expect(links.map((l) => [l.fields.entity, l.fields.kind])).toEqual([["work_order", "photo"]]);
    });
    await waitFor(() => {
      const img = within(photo).getByRole("img", { name: "Photo" }) as HTMLImageElement;
      expect(img.getAttribute("src")).toMatch(/^blob:|\/blobs\/[0-9a-f]{64}\?token=/);
    });
  });

  it("the new number reads pending until the authority's receipt brings it", async () => {
    const rig = await createRig(136, "technician");
    rig.flags.offline = true;
    const op = await rig.node.localWrite({
      entity: "work_order",
      kind: "create",
      payload: { title: "Made offline", status: "open", site_id: SITE_1 },
    });
    const grab: { sync?: SyncContextValue } = {};
    function Grab() {
      grab.sync = useSync();
      return null;
    }
    render(
      <rig.App path={`/work-orders/${op.entity_id}`}>
        <Grab />
        <Routes>
          <Route path="/work-orders/:id" element={<WorkOrderDetailPage />} />
        </Routes>
      </rig.App>,
    );
    expect((await screen.findByTestId("wo-number")).textContent).toBe("Number pending");
    rig.flags.offline = false;
    await act(async () => {
      await grab.sync?.syncNow();
      await grab.sync?.syncNow();
    });
    await waitFor(() => expect(screen.getByTestId("wo-number").textContent).toMatch(/^WO-\d+$/));
  });

  it("a manager may close a done work order; an operator sees no bar on someone else's", async () => {
    const manager = await createRig(132, "manager");
    const done = await seedWorkOrder(manager, { title: "Finished", status: "done" });
    const first = renderPage(manager, done);
    const bar = await screen.findByRole("group", { name: "Status actions" });
    expect(
      within(bar)
        .getAllByRole("button")
        .map((b) => b.textContent),
    ).toEqual(["Close", "Reopen"]);
    fireEvent.click(within(bar).getByRole("button", { name: "Close" }));
    await waitFor(() => expect(screen.getByTestId("wo-status").textContent).toBe("Closed"));
    await waitFor(() =>
      expect(manager.authority.store.get("work_order", done)?.fields.status).toBe("closed"),
    );
    first.unmount();

    const operator = await createRig(133, "operator");
    // An operator's replica only holds work orders assigned to them: someone else's is not found.
    const theirs = await seedWorkOrder(operator, { title: "Not mine" });
    const second = renderPage(operator, theirs);
    expect(await screen.findByText("Work order not found")).toBeTruthy();
    expect(screen.getByRole("link", { name: "Back to work orders" }).getAttribute("href")).toBe(
      "/work-orders",
    );
    second.unmount();

    const mine = await seedWorkOrder(operator, {
      title: "Mine to do",
      assignee_id: operator.person.actor_id,
    });
    renderPage(operator, mine);
    const own = await screen.findByRole("group", { name: "Status actions" });
    expect(
      within(own)
        .getAllByRole("button")
        .map((b) => b.textContent),
    ).toEqual(["Start"]);
  });
});

describe("the section tabs and the runs of the page (contracts §184.2, §184.3)", () => {
  beforeEach(async () => {
    await activateLocale("en");
  });
  afterEach(() => {
    clearSessionToken();
    vi.unstubAllGlobals();
    (Element.prototype as { scrollIntoView?: unknown }).scrollIntoView = undefined;
  });

  const tabsOf = () =>
    within(screen.getByTestId("wo-tabs"))
      .getAllByRole("button")
      .map((b) => b.textContent);

  it("a technician's tabs: Checklist with the item count only when there is one, Parts, Time, Timeline", async () => {
    const rig = await createRig(140, "technician");
    const plain = await seedWorkOrder(rig, { title: "No list" });
    const withList = await seedWorkOrder(rig, {
      title: "With a list",
      checklist_snapshot: CHECKLIST,
    });
    const first = renderPage(rig, plain);
    await screen.findByTestId("wo-tabs");
    expect(tabsOf()).toEqual(["Overview", "Parts", "Time", "Timeline · 0"]);
    // jsdom has no IntersectionObserver: the first tab stays current
    expect(screen.getByTestId("wo-tab-overview").getAttribute("aria-current")).toBe("true");
    first.unmount();

    renderPage(rig, withList);
    await screen.findByTestId("wo-tabs");
    expect(tabsOf()).toEqual(["Overview", "Checklist · 2", "Parts", "Time", "Timeline · 0"]);
  });

  it("an operator has no Parts and no Time; the Timeline count follows the entries", async () => {
    const rig = await createRig(141, "operator");
    const id = await seedWorkOrder(rig, {
      title: "Mine to do",
      assignee_id: rig.person.actor_id,
    });
    renderPage(rig, id);
    await screen.findByTestId("wo-tabs");
    expect(tabsOf()).toEqual(["Overview", "Timeline · 0"]);
    fireEvent.click(
      within(await screen.findByRole("group", { name: "Status actions" })).getByRole("button", {
        name: "Start",
      }),
    );
    await waitFor(() => expect(tabsOf()).toEqual(["Overview", "Timeline · 1"]));
  });

  it("below 1280 one column in the order of the tabs; Details, Documents and Links follow the description", async () => {
    screenWidth(1000);
    const rig = await createRig(142, "technician");
    const id = await seedWorkOrder(rig, { title: "Compressor", checklist_snapshot: CHECKLIST });
    renderPage(rig, id);
    await screen.findByTestId("wo-tabs");
    expect(document.querySelector(".wo__cols")).toBeNull();
    expect(runs()).toEqual(["overview", "checklist", "parts", "time", "timeline"]);
    const overview = document.querySelector('[data-wo-group="overview"]') as HTMLElement;
    const facts = overview.querySelector(".wo__facts") as Element;
    const description = screen.getByRole("heading", { name: "Description" });
    const documents = screen.getByRole("heading", { name: "Documents" });
    const checklist = document.querySelector('[data-wo-group="checklist"]') as Element;
    const timeline = screen.getByRole("heading", { name: "Timeline" });
    expect(overview.contains(description)).toBe(true);
    expect(overview.contains(documents)).toBe(true);
    expect(before(facts, description)).toBe(true);
    expect(before(description, documents)).toBe(true);
    expect(before(documents, checklist)).toBe(true);
    expect(before(checklist, timeline)).toBe(true);
    // the h2 ids the e2e specs and the tabs rely on stay
    expect(timeline.id).toBe("wo-timeline-title");
    expect(document.querySelector('[data-wo-group="timeline"]')?.contains(timeline)).toBe(true);
  });

  it("from 1280 two columns: facts to time on the left, the timeline first on the right", async () => {
    const setWidth = screenWidth(1400);
    const rig = await createRig(143, "technician");
    const id = await seedWorkOrder(rig, { title: "Compressor", checklist_snapshot: CHECKLIST });
    renderPage(rig, id);
    await screen.findByTestId("wo-tabs");
    const columns = [...document.querySelectorAll(".wo__cols > .wo__col")];
    expect(columns).toHaveLength(2);
    const [left, right] = columns as [Element, Element];
    const groups = (col: Element) =>
      [...col.querySelectorAll(":scope > [data-wo-group]")].map((el) =>
        el.getAttribute("data-wo-group"),
      );
    expect(groups(left)).toEqual(["overview", "checklist", "parts", "time"]);
    expect(groups(right)).toEqual(["timeline", "overview"]);
    expect(left.querySelector(".wo__facts")).not.toBeNull();
    expect(left.contains(screen.getByRole("heading", { name: "Description" }))).toBe(true);
    expect(right.contains(screen.getByTestId("wo-composer"))).toBe(true);
    expect(right.contains(screen.getByRole("heading", { name: "Documents" }))).toBe(true);
    // the width drops under 1280: one column again
    setWidth(1100);
    await waitFor(() => expect(document.querySelector(".wo__cols")).toBeNull());
    expect(runs()).toEqual(["overview", "checklist", "parts", "time", "timeline"]);
    expect(screen.getByRole("heading", { name: "Documents" })).toBeTruthy();
  });

  it("a tap on Timeline scrolls the first wrapper of the run; the Comment button still finds the composer", async () => {
    screenWidth(1000);
    const scrollIntoView = vi.fn();
    Element.prototype.scrollIntoView = scrollIntoView;
    const rig = await createRig(144, "technician");
    const id = await seedWorkOrder(rig, {
      title: "Guard sensor",
      status: "in_progress",
      assignee_id: rig.person.actor_id,
    });
    renderPage(rig, id);
    fireEvent.click(await screen.findByTestId("wo-tab-timeline"));
    expect(scrollIntoView).toHaveBeenCalledWith(expect.objectContaining({ block: "start" }));
    const target = scrollIntoView.mock.contexts[0] as HTMLElement;
    expect(target.getAttribute("data-wo-group")).toBe("timeline");
    expect(target.querySelector("#wo-timeline-title")).not.toBeNull();

    fireEvent.click(screen.getByTestId("wo-quick-comment"));
    expect(document.activeElement).toBe(
      screen.getByTestId("wo-composer").querySelector(".wo__composer-text"),
    );
  });
});

describe("the header: status, Edit and the ⋯ menu (contracts §184.1)", () => {
  beforeEach(async () => {
    await activateLocale("en");
  });
  afterEach(() => {
    clearSessionToken();
    vi.unstubAllGlobals();
  });

  async function menuItems(): Promise<string[]> {
    fireEvent.click(await screen.findByTestId("page-menu"));
    return within(await screen.findByTestId("page-menu-sheet"))
      .getAllByRole("menuitem")
      .map((b) => b.textContent ?? "");
  }

  it("a technician: the status and Edit beside the title; the menu holds follow-up, PDF, PDF options and History", async () => {
    const rig = await createRig(150, "technician");
    const id = await seedWorkOrder(rig, { title: "Guard check", assignee_id: rig.person.actor_id });
    renderPage(rig, id);
    expect((await screen.findByRole("heading", { level: 1 })).textContent).toBe("Guard check");
    expect(screen.getByTestId("wo-status").textContent).toBe("Open");
    expect(screen.getByRole("link", { name: "Edit" }).getAttribute("href")).toBe(
      `/work-orders/${id}/edit`,
    );
    // no More… / Fewer any more
    expect(screen.queryByTestId("wo-head-more")).toBeNull();
    expect(await menuItems()).toEqual(["Create follow-up", "PDF", "PDF options…", "History"]);
    // Edit is the page's own button from 900, not a row of the header's menu
    expect(screen.queryByTestId("menu-edit")).toBeNull();
  });

  it("an admin also gets the audit trail (PDF and CSV) and Save as template…, in the order of the contract", async () => {
    const rig = await createAdminRig(151);
    const id = rig.system.newId();
    await pushAccepted(rig.authority, rig.system, [
      await rig.system.op("work_order", id, "create", {
        title: "Guard check",
        status: "open",
        site_id: SITE_1,
      }),
    ]);
    rig.clock.advance(1000);
    await rig.loop.syncNow();
    render(
      <rig.App
        path={`/work-orders/${id}`}
        routes={<Route path="/work-orders/:id" element={<WorkOrderDetailPage />} />}
      />,
    );
    await screen.findByRole("heading", { level: 1, name: "Guard check" });
    expect(await menuItems()).toEqual([
      "Create follow-up",
      "PDF",
      "PDF options…",
      "Audit trail",
      "Audit trail as CSV",
      "Save as template…",
      "History",
    ]);
  });

  it("an operator has History only: no follow-up, no PDF", async () => {
    const rig = await createRig(152, "operator");
    const id = await seedWorkOrder(rig, { title: "Mine", assignee_id: rig.person.actor_id });
    renderPage(rig, id);
    await screen.findByRole("heading", { level: 1, name: "Mine" });
    expect(screen.queryByRole("link", { name: "Edit" })).toBeNull();
    expect(await menuItems()).toEqual(["History"]);
  });

  it("History opens its sheet from the menu", async () => {
    const rig = await createRig(153, "technician");
    const id = await seedWorkOrder(rig, { title: "Guard check", assignee_id: rig.person.actor_id });
    renderPage(rig, id);
    await screen.findByRole("heading", { level: 1, name: "Guard check" });
    await menuItems();
    fireEvent.click(screen.getByTestId("record-history"));
    expect(await screen.findByTestId("history-sheet")).toBeTruthy();
  });

  it("below 900 Edit leaves the header and heads the rail's menu; the title crumb is the number", async () => {
    screenWidth(800);
    const rig = await createRig(154, "technician");
    const id = await seedWorkOrder(rig, { title: "Guard check", assignee_id: rig.person.actor_id });
    let railMenu: readonly PageMenuItem[] | null = null;
    render(
      <rig.App path={`/work-orders/${id}`}>
        <PageMenuSink.Provider
          value={{ label: "More actions", set: (items) => (railMenu = items) }}
        >
          <PageHeaderCrumbs.Provider
            value={{
              label: "Breadcrumb",
              links: [{ key: "list", node: <a href="/">Work orders</a> }],
            }}
          >
            <Routes>
              <Route path="/work-orders/:id" element={<WorkOrderDetailPage />} />
            </Routes>
          </PageHeaderCrumbs.Provider>
        </PageMenuSink.Provider>
      </rig.App>,
    );
    await screen.findByRole("heading", { level: 1, name: "Guard check" });
    expect(screen.queryByRole("link", { name: "Edit" })).toBeNull();
    await waitFor(() => expect(railMenu).not.toBeNull());
    expect(
      (railMenu as unknown as PageMenuItem[]).map((i) => [i.key, i.narrowOnly ?? false]),
    ).toEqual([
      ["edit", true],
      ["follow-up", false],
      ["pdf", false],
      ["pdf-options", false],
      ["history", false],
    ]);
    // the last crumb is the number
    const crumbs = screen.getByRole("navigation", { name: "Breadcrumb" });
    await waitFor(() => expect(within(crumbs).getByText("WO-1")).toBeTruthy());
  });
});
