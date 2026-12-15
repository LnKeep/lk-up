// Free tasks and Take it in the app (contracts §168), on the real matrix through the in-process
// authority: the Home tile and its count by role, the page (the pool, its order, the stopped machine,
// the buttons of each kind), Take it on a work order (the assignee and nothing else), on a request
// (Accept's batch, a work order of the person's own) and on the work order's and the request's pages,
// Take and start, a Take that loses the race (Needs attention, in words), and the page for a role that
// is no mechanic.

import { takeWrite, testkit } from "@lkup/sync";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { Route, Routes } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { activateLocale } from "../i18n.ts";
import { clearSessionToken } from "../lib/session.ts";
import { DashboardPage } from "../pages/DashboardPage.tsx";
import { FreeTasksPage } from "../pages/FreeTasksPage.tsx";
import { RequestDetailPage } from "../pages/RequestDetailPage.tsx";
import { SyncPage } from "../pages/SyncPage.tsx";
import { WorkOrderDetailPage } from "../pages/WorkOrderDetailPage.tsx";
import { createRig, type Rig, SITE_1, seedWorkOrder } from "./sync-rig.tsx";

const { pushAccepted } = testkit;
const SLOW = { timeout: 10_000 };
const SLOW_MS = 30_000;

function renderAt(rig: Rig, path: string) {
  return render(
    <rig.App path={path}>
      <Routes>
        <Route path="/" element={<DashboardPage />} />
        <Route path="/free" element={<FreeTasksPage />} />
        <Route path="/work-orders/:id" element={<WorkOrderDetailPage />} />
        <Route path="/requests/:id" element={<RequestDetailPage />} />
        <Route path="/sync" element={<SyncPage />} />
      </Routes>
    </rig.App>,
  );
}

/** A record created by the stand's system admin (someone else), pulled into the rig. */
async function seed(rig: Rig, entity: string, payload: Record<string, unknown>): Promise<string> {
  const { system } = rig.stand;
  const id = system.newId();
  await pushAccepted(rig.authority, system, [await system.op(entity, id, "create", payload)]);
  rig.clock.advance(1000);
  await rig.loop.syncNow();
  return id;
}

let assetNo = 0;
const asset = (rig: Rig, name = "Press 4") =>
  seed(rig, "asset", { site_id: SITE_1, name, code: `P-${++assetNo}` });

const request = (rig: Rig, extra: Record<string, unknown> = {}) =>
  seed(rig, "request", {
    site_id: SITE_1,
    title: "Caps jam",
    status: "new",
    reporter_id: null,
    reporter_name: "Night shift",
    ...extra,
  });

const remark = (rig: Rig, extra: Record<string, unknown> = {}) =>
  seed(rig, "request", {
    site_id: SITE_1,
    kind: "remark",
    floor_only: false,
    title: "Belt squeaks",
    status: "new",
    reporter_id: rig.stand.system.actor.actor_id,
    reporter_name: "Rosa",
    ...extra,
  });

function tileLabels(): string[] {
  const nav = screen.getByRole("navigation", { name: "Quick actions" });
  return within(nav)
    .getAllByRole("link")
    .map((a) => `${a.textContent} → ${a.getAttribute("href")}`);
}

/** The titles of the rows on the page, in order. */
function titles(): string[] {
  return screen
    .getAllByTestId("free-row")
    .map((row) => row.querySelector(".home-row__title")?.textContent ?? "");
}

const fieldsOf = (rig: Rig, entity: string, id: string) => {
  const state = rig.authority.store.get(entity, id);
  return state?.cls === "editable" ? state.fields : {};
};

beforeEach(async () => {
  await activateLocale("en");
  vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(null, { status: 404 }));
});

afterEach(() => {
  vi.restoreAllMocks();
  clearSessionToken();
});

describe("Home: the Free tile (contracts §168.5)", { timeout: SLOW_MS }, () => {
  it("technician: Free · N beside My work, N = what nobody has taken, a team's only for its members", async () => {
    const rig = await createRig(1680, "technician");
    const me = rig.person.actor_id;
    const mine = await seed(rig, "team", {
      site_id: SITE_1,
      name: "Mechanics",
      member_ids: [me],
      lead_id: null,
    });
    const theirs = await seed(rig, "team", {
      site_id: SITE_1,
      name: "Electricians",
      member_ids: [],
      lead_id: null,
    });
    await seedWorkOrder(rig, { title: "Free pump" });
    await seedWorkOrder(rig, { title: "Team job", team_id: mine });
    await seedWorkOrder(rig, { title: "Electrical job", team_id: theirs });
    await seedWorkOrder(rig, { title: "Held", assignee_id: me });
    await seedWorkOrder(rig, { title: "Started", status: "in_progress" });
    await remark(rig);
    await request(rig);
    const old = await request(rig, { title: "Old news" });
    const { system } = rig.stand;
    await pushAccepted(rig.authority, system, [
      await system.op("request", old, "update", { status: "rejected", reject_reason: "dup" }),
    ]);
    await rig.loop.syncNow();
    renderAt(rig, "/");
    await waitFor(
      () =>
        expect(tileLabels()).toEqual([
          "Scan → /scan",
          "My work · 1 → /work-orders",
          "Free · 4 → /free",
          "New work order → /work-orders/new",
        ]),
      SLOW,
    );
  });

  it("operator: no Free tile", async () => {
    const rig = await createRig(1681, "operator");
    await seedWorkOrder(rig, { title: "Free pump" });
    renderAt(rig, "/");
    await screen.findByRole("navigation", { name: "Quick actions" }, SLOW);
    expect(tileLabels().some((label) => label.startsWith("Free"))).toBe(false);
  });
});

describe("the page (contracts §168.1, §168.4, §168.5)", { timeout: SLOW_MS }, () => {
  it("lists what is free: a stopped machine first, then the priority; each kind with its own buttons", async () => {
    const rig = await createRig(1682, "technician");
    const press = await asset(rig);
    await seed(rig, "downtime_event", {
      site_id: SITE_1,
      asset_id: press,
      started_at: Date.now() - 3_600_000,
      reason: "breakdown",
    });
    await seedWorkOrder(rig, { title: "Quiet job", priority: "low" });
    await seedWorkOrder(rig, { title: "Critical belt", priority: "critical" });
    await seedWorkOrder(rig, { title: "Press jam", priority: "medium", asset_id: press });
    await seedWorkOrder(rig, { title: "Not free", assignee_id: rig.person.actor_id });
    await request(rig, { priority: "high" });
    await remark(rig, { asset_id: await asset(rig, "Press 5") });
    renderAt(rig, "/free");
    await screen.findByTestId("free-list", {}, SLOW);
    expect(titles()).toEqual([
      "Press jam",
      "Critical belt",
      "Caps jam",
      "Belt squeaks",
      "Quiet job",
    ]);
    const rows = screen.getAllByTestId("free-row");
    expect(rows.map((r) => r.getAttribute("data-kind"))).toEqual([
      "work_order",
      "work_order",
      "request",
      "remark",
      "work_order",
    ]);
    // the stopped machine's row carries its tag, the others none
    expect(within(rows[0] as HTMLElement).getByTestId("free-stopped").textContent).toBe("Stopped");
    expect(screen.getAllByTestId("free-stopped")).toHaveLength(1);
    // a work order and a request: Take it; a remark: Seen, Fixed…, Make a work order — and no Take
    for (const i of [0, 1, 2, 4]) {
      expect(within(rows[i] as HTMLElement).getByTestId("free-take").textContent).toBe("Take it");
    }
    const remarkRow = within(rows[3] as HTMLElement);
    expect(remarkRow.queryByTestId("free-take")).toBeNull();
    expect(remarkRow.getByTestId("free-remark-seen").textContent).toBe("Seen");
    expect(remarkRow.getByTestId("free-remark-fixed").textContent).toBe("Fixed…");
    expect(remarkRow.getByTestId("free-remark-make-wo").textContent).toBe("Make a work order");
    // a title links to its record
    expect(
      (rows[2] as HTMLElement).querySelector(".home-row__title")?.getAttribute("href"),
    ).toMatch(/^\/requests\//);
  });

  it("Seen on a remark writes the comment and leaves it in the list, pressed", async () => {
    const rig = await createRig(1683, "technician");
    const press = await asset(rig);
    const id = await remark(rig, { asset_id: press });
    renderAt(rig, "/free");
    const button = await screen.findByTestId("free-remark-seen", {}, SLOW);
    fireEvent.click(button);
    await waitFor(
      () =>
        expect(
          [...rig.authority.store.scan("comment")].some(
            (c) => c.cls === "row" && c.fields.entity_id === id && c.fields.kind === "seen",
          ),
        ).toBe(true),
      SLOW,
    );
    await waitFor(
      () =>
        expect(screen.getByTestId("free-remark-seen").getAttribute("aria-pressed")).toBe("true"),
      SLOW,
    );
    expect(screen.getAllByTestId("free-row")).toHaveLength(1);
  });

  it("empty: nothing is waiting for anyone", async () => {
    const rig = await createRig(1684, "technician");
    await seedWorkOrder(rig, { title: "Mine", assignee_id: rig.person.actor_id });
    renderAt(rig, "/free");
    expect(
      await screen.findByText("Nothing is waiting for anyone. Well done.", {}, SLOW),
    ).toBeTruthy();
    expect(screen.queryByTestId("free-list")).toBeNull();
  });

  it("an operator and a viewer: the page is for mechanics; a manager has the list", async () => {
    for (const [seedNo, role] of [
      [1685, "operator"],
      [1686, "viewer"],
    ] as const) {
      const rig = await createRig(seedNo, role);
      await seedWorkOrder(rig, { title: "Free pump" });
      const view = renderAt(rig, "/free");
      expect(await screen.findByText("Free tasks are for mechanics", {}, SLOW), role).toBeTruthy();
      expect(screen.queryByTestId("free-list"), role).toBeNull();
      view.unmount();
      clearSessionToken();
    }
    const rig = await createRig(1687, "manager");
    await seedWorkOrder(rig, { title: "Free pump" });
    renderAt(rig, "/free");
    await screen.findByTestId("free-list", {}, SLOW);
    expect(titles()).toEqual(["Free pump"]);
    expect(screen.getByTestId("free-take")).toBeTruthy();
  });
});

describe("Take it (contracts §168.2, §168.3)", { timeout: SLOW_MS }, () => {
  it("on a work order: the assignee is the person and nothing else changes; it leaves the list and My work counts it", async () => {
    const rig = await createRig(1688, "technician");
    const id = await seedWorkOrder(rig, { title: "Press jam", priority: "high" });
    const before = { ...fieldsOf(rig, "work_order", id) };
    renderAt(rig, "/free");
    fireEvent.click(await screen.findByTestId("free-take", {}, SLOW));
    await waitFor(
      () => expect(fieldsOf(rig, "work_order", id).assignee_id).toBe(rig.person.actor_id),
      SLOW,
    );
    const after = fieldsOf(rig, "work_order", id);
    expect(after).toMatchObject({ status: "open", priority: "high", title: "Press jam" });
    expect(after.team_id ?? null).toBe(before.team_id ?? null);
    expect(after).not.toHaveProperty("_take");
    const taken = await screen.findByTestId("free-taken", {}, SLOW);
    expect(within(taken).getByRole("link").getAttribute("href")).toBe(`/work-orders/${id}`);
    await waitFor(() => expect(screen.queryByTestId("free-list")).toBeNull(), SLOW);
  });

  it("on a request: Accept's batch — a work order of their own, the request accepted and stamped", async () => {
    const rig = await createRig(1689, "technician");
    const press = await asset(rig);
    const id = await request(rig, {
      asset_id: press,
      priority: "high",
      description: "Jams hourly",
    });
    renderAt(rig, "/free");
    fireEvent.click(await screen.findByTestId("free-take", {}, SLOW));
    await waitFor(() => expect(fieldsOf(rig, "request", id).status).toBe("accepted"), SLOW);
    const req = fieldsOf(rig, "request", id);
    expect(req.triaged_by).toBe(rig.person.actor_id);
    const woId = String(req.work_order_id);
    expect(fieldsOf(rig, "work_order", woId)).toMatchObject({
      title: "Caps jam",
      description: "Jams hourly",
      asset_id: press,
      priority: "high",
      type: "corrective",
      status: "open",
      assignee_id: rig.person.actor_id,
      source_request_id: id,
    });
    const taken = await screen.findByTestId("free-taken", {}, SLOW);
    expect(within(taken).getByRole("link").getAttribute("href")).toBe(`/work-orders/${woId}`);
  });

  it("the work order's page: Take it beside the assignee; none once it is held", async () => {
    const rig = await createRig(1690, "technician");
    const id = await seedWorkOrder(rig, { title: "Press jam" });
    const held = await seedWorkOrder(rig, {
      title: "Held",
      assignee_id: rig.stand.system.actor.actor_id,
    });
    const view = renderAt(rig, `/work-orders/${id}`);
    fireEvent.click(await screen.findByTestId("wo-take", {}, SLOW));
    await waitFor(
      () => expect(fieldsOf(rig, "work_order", id).assignee_id).toBe(rig.person.actor_id),
      SLOW,
    );
    await waitFor(() => expect(screen.queryByTestId("wo-take")).toBeNull(), SLOW);
    expect(screen.queryByTestId("wo-take-start")).toBeNull();
    view.unmount();
    renderAt(rig, `/work-orders/${held}`);
    await screen.findByTestId("work-order", {}, SLOW);
    expect(screen.queryByTestId("wo-take")).toBeNull();
    expect(screen.queryByTestId("wo-take-start")).toBeNull();
  });

  it("Take and start: the assignee and the Start in one go", async () => {
    const rig = await createRig(1691, "technician");
    const id = await seedWorkOrder(rig, { title: "Press jam" });
    renderAt(rig, `/work-orders/${id}`);
    fireEvent.click(await screen.findByTestId("wo-take-start", {}, SLOW));
    await waitFor(() => expect(fieldsOf(rig, "work_order", id).status).toBe("in_progress"), SLOW);
    expect(fieldsOf(rig, "work_order", id).assignee_id).toBe(rig.person.actor_id);
    const transitions = [...rig.authority.store.scan("wo_status_transition")].filter(
      (r) => r.cls === "row" && r.fields.work_order_id === id,
    );
    expect(transitions).toHaveLength(1);
  });

  it("the request's page: a technician gets Take it, a manager Accept and no Take", async () => {
    const rig = await createRig(1692, "technician");
    const id = await request(rig);
    renderAt(rig, `/requests/${id}`);
    expect(await screen.findByTestId("request-take", {}, SLOW)).toBeTruthy();
    fireEvent.click(screen.getByTestId("request-take"));
    await waitFor(() => expect(fieldsOf(rig, "request", id).status).toBe("accepted"), SLOW);
    const woId = String(fieldsOf(rig, "request", id).work_order_id);
    expect(fieldsOf(rig, "work_order", woId).assignee_id).toBe(rig.person.actor_id);
    clearSessionToken();
    const manager = await createRig(1693, "manager");
    const other = await request(manager);
    renderAt(manager, `/requests/${other}`);
    await screen.findByTestId("req-actions", {}, SLOW);
    expect(screen.queryByTestId("request-take")).toBeNull();
  });
});

describe("the race (contracts §168.2)", { timeout: SLOW_MS }, () => {
  it("a Take that arrives after someone else's is refused: the list drops the row, Needs attention says why in words", async () => {
    const rig = await createRig(1694, "technician");
    const id = await seedWorkOrder(rig, { title: "Press jam" });
    const { system } = rig.stand;
    const view = renderAt(rig, "/free");
    const button = await screen.findByTestId("free-take", {}, SLOW);
    // a colleague takes it on the server while this device still shows it free
    await pushAccepted(rig.authority, system, [
      await system.op("work_order", id, "update", { assignee_id: system.actor.actor_id }),
    ]);
    fireEvent.click(button);
    // the round that pushes the Take pulls the colleague's: the row goes, and the server kept theirs
    await waitFor(() => expect(screen.queryByTestId("free-list")).toBeNull(), SLOW);
    expect(fieldsOf(rig, "work_order", id).assignee_id).toBe(system.actor.actor_id);
    // …and the refused Take is waiting in Needs attention, in words
    view.unmount();
    renderAt(rig, "/sync");
    const card = await screen.findByTestId("attention-card", {}, SLOW);
    expect(within(card).getByTestId("attention-record").textContent).toBe("WO-1 · Press jam");
    expect(within(card).getByTestId("attention-reason").textContent).toBe(
      "Not saved: Someone else took this work order first. Discard this change.",
    );
  });

  it("the card reads «Someone else took this work order first»", async () => {
    const rig = await createRig(1695, "technician");
    const id = await seedWorkOrder(rig, { title: "Press jam" });
    const { system } = rig.stand;
    await pushAccepted(rig.authority, system, [
      await system.op("work_order", id, "update", { assignee_id: system.actor.actor_id }),
    ]);
    await rig.node.localWrite(takeWrite(id, rig.person.actor_id));
    await rig.loop.syncNow();
    await rig.loop.syncNow();
    renderAt(rig, "/sync");
    const card = await screen.findByTestId("attention-card", {}, SLOW);
    expect(within(card).getByTestId("attention-reason").textContent).toBe(
      "Not saved: Someone else took this work order first. Discard this change.",
    );
  });
});
