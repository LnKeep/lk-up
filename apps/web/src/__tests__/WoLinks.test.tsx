// Work order links in the app (contracts §97), against the in-process authority on the real
// matrix: Link… searches the work orders on this device and appends a `wo_link`; a duplicate shows
// «Duplicate of WO-n» and Close as duplicate finishes it in one batch with the action; a parent
// shows «1 of 2 done» and its children, a child its parent; a manager unlinks; Link… refuses a loop
// before writing anything; the §45 follow-up reads as related without Unlink; an operator gets no
// Link…; the list's Links filter keeps the parents or the duplicates.

import type { Op } from "@lkup/sync";
import { testkit } from "@lkup/sync";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { Route, Routes } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { activateLocale } from "../i18n.ts";
import { filterWorkOrders, type WoListRow } from "../lib/lists/work-orders.tsx";
import { clearSessionToken } from "../lib/session.ts";
import { childProblem, childWorkOrderWrites, linkCandidates, linkEnds } from "../lib/wo-links.ts";
import { WorkOrderDetailPage } from "../pages/WorkOrderDetailPage.tsx";
import { createRig, type Rig, SITE_1, seedWorkOrder } from "./sync-rig.tsx";

const { pushAccepted } = testkit;
const SLOW = { timeout: 10_000 };

function renderAt(rig: Rig, path: string) {
  return render(
    <rig.App path={path}>
      <Routes>
        <Route path="/work-orders/:id" element={<WorkOrderDetailPage />} />
      </Routes>
    </rig.App>,
  );
}

function pushedOps(rig: Rig): Op[] {
  const seen: Op[] = [];
  const push = rig.transport.push.bind(rig.transport);
  vi.spyOn(rig.transport, "push").mockImplementation(async (epoch, ops) => {
    for (const op of ops) if (!seen.some((o) => o.op_id === op.op_id)) seen.push(op);
    return push(epoch, ops);
  });
  return seen;
}

function numberOf(rig: Rig, id: string): string {
  return String(rig.authority.store.get("work_order", id)?.fields.number ?? "");
}

/** A link written by the stand's admin, synced into the rig's replica. */
async function seedLink(rig: Rig, from: string, to: string, kind: string): Promise<string> {
  const { system } = rig.stand;
  const id = system.newId();
  await pushAccepted(rig.authority, system, [
    await system.op("wo_link", id, "append", { from_id: from, to_id: to, kind, site_id: SITE_1 }),
  ]);
  rig.clock.advance(1000);
  await rig.loop.syncNow();
  return id;
}

function liveLinks(rig: Rig) {
  return [...rig.authority.store.scan("wo_link")].filter(
    (s) => s.cls === "row" && s.retracted_by === null && s.fields.retracts == null,
  );
}

/** Link… → kind → search → pick → Link. */
async function linkThrough(kind: string, query: string, pick: string) {
  fireEvent.click(await screen.findByTestId("wo-link-open", {}, SLOW));
  const dialog = await screen.findByTestId("wo-link-dialog");
  fireEvent.change(within(dialog).getByTestId("wo-link-kind"), { target: { value: kind } });
  fireEvent.change(within(dialog).getByTestId("wo-link-search"), { target: { value: query } });
  const list = await within(dialog).findByTestId("wo-link-candidates");
  const label = within(list).getByText(pick).closest("label") as HTMLElement;
  fireEvent.click(within(label).getByRole("radio"));
  fireEvent.click(within(dialog).getByTestId("wo-link-save"));
}

beforeEach(async () => {
  await activateLocale("en");
});
afterEach(() => {
  vi.restoreAllMocks();
  clearSessionToken();
});

describe("Link…, the duplicate banner and Close as duplicate (contracts §97.2)", {
  timeout: 60_000,
}, () => {
  it("a technician marks a work order as a duplicate and closes it as one in one batch", async () => {
    const rig = await createRig(9701, "technician");
    const original = await seedWorkOrder(rig, { title: "Conveyor stops" });
    const dup = await seedWorkOrder(rig, {
      title: "Conveyor stopped again",
      assignee_id: rig.person.actor_id,
    });
    const originalNumber = numberOf(rig, original);
    expect(originalNumber).not.toBe("");
    renderAt(rig, `/work-orders/${dup}`);
    await linkThrough("duplicate_of", "stops", originalNumber);
    await waitFor(() => expect(liveLinks(rig)).toHaveLength(1), SLOW);
    expect(liveLinks(rig)[0]?.fields).toMatchObject({
      from_id: dup,
      to_id: original,
      kind: "duplicate_of",
      site_id: SITE_1,
    });
    const banner = await screen.findByTestId("wo-duplicate-banner", {}, SLOW);
    expect(banner.textContent).toContain(`Duplicate of ${originalNumber}`);
    const pushed = pushedOps(rig);
    fireEvent.click(within(banner).getByTestId("wo-close-duplicate"));
    await waitFor(
      () => expect(rig.authority.store.get("work_order", dup)?.fields.status).toBe("done"),
      SLOW,
    );
    expect(rig.authority.store.get("work_order", dup)?.fields.action).toBe(
      `Duplicate of ${originalNumber}`,
    );
    // open → in_progress → done: two status changes and their transitions, one batch
    expect(pushed.map((o) => o.entity)).toEqual([
      "work_order",
      "wo_status_transition",
      "work_order",
      "wo_status_transition",
    ]);
    await waitFor(() => expect(screen.queryByTestId("wo-close-duplicate")).toBeNull(), SLOW);
    expect(screen.getByTestId("wo-duplicate-banner").textContent).toContain(originalNumber);
  });

  it("a parent shows its children's progress, a child its parent; a manager unlinks; a loop is refused before anything is written", async () => {
    const rig = await createRig(9702, "manager");
    const parent = await seedWorkOrder(rig, { title: "Line 2 overhaul" });
    const done = await seedWorkOrder(rig, { title: "Replace belt", status: "done" });
    const open = await seedWorkOrder(rig, { title: "Align rollers" });
    await seedLink(rig, parent, done, "parent_of");
    const second = await seedLink(rig, parent, open, "parent_of");
    const view = renderAt(rig, `/work-orders/${parent}`);
    expect((await screen.findByTestId("wo-children-progress", {}, SLOW)).textContent).toBe(
      "1 of 2 done",
    );
    const rows = screen.getAllByTestId("wo-link");
    expect(rows.map((r) => r.getAttribute("data-role"))).toEqual(["child", "child"]);
    expect(rows[1]?.textContent).toContain("Align rollers");
    // unlink the second child
    fireEvent.click(within(rows[1] as HTMLElement).getByTestId("wo-unlink"));
    await waitFor(() => expect(liveLinks(rig).map((l) => l.entity_id)).not.toContain(second), SLOW);
    await waitFor(
      () => expect(screen.getByTestId("wo-children-progress").textContent).toBe("1 of 1 done"),
      SLOW,
    );
    view.unmount();

    // the child reads its parent; making the parent its child would close a loop
    renderAt(rig, `/work-orders/${done}`);
    const childRow = await screen.findByTestId("wo-link", {}, SLOW);
    expect(childRow.getAttribute("data-role")).toBe("parent");
    const before = (await rig.db.outbox()).length;
    await linkThrough("parent_of", "overhaul", numberOf(rig, parent));
    expect(
      await within(screen.getByTestId("wo-link-dialog")).findByText(
        "This link would close a loop: a work order would end up under itself.",
      ),
    ).toBeTruthy();
    expect((await rig.db.outbox()).length).toBe(before);
  });

  it("the §45 follow-up reads as related without Unlink; an operator gets no Link…", async () => {
    const rig = await createRig(9703, "technician");
    const source = await seedWorkOrder(rig, { title: "Pump leaks" });
    const follow = await seedWorkOrder(rig, {
      title: "Order a new seal",
      source_work_order_id: source,
    });
    const first = renderAt(rig, `/work-orders/${source}`);
    const row = await screen.findByTestId("wo-link", {}, SLOW);
    expect(row.getAttribute("data-role")).toBe("follow_up");
    expect(row.textContent).toContain(numberOf(rig, follow));
    expect(within(row).queryByTestId("wo-unlink")).toBeNull();
    expect(liveLinks(rig)).toEqual([]);
    first.unmount();

    const opRig = await createRig(9704, "operator");
    const mine = await seedWorkOrder(opRig, { assignee_id: opRig.person.actor_id });
    renderAt(opRig, `/work-orders/${mine}`);
    await screen.findAllByTestId("work-order", {}, SLOW);
    expect(screen.queryByTestId("wo-link-open")).toBeNull();
    expect(screen.queryByTestId("wo-links")).toBeNull();
  });
});

describe("the pure parts (contracts §97.2, §97.3)", () => {
  it("child_of writes the other's parent_of; the search finds by number or title, never itself", () => {
    expect(linkEnds("child_of", "A", "B")).toEqual({ from: "B", to: "A", kind: "parent_of" });
    expect(linkEnds("duplicate_of", "A", "B")).toEqual({
      from: "A",
      to: "B",
      kind: "duplicate_of",
    });
    const wo = (id: string, number: string, title: string, deleted = false) => ({
      cls: "editable" as const,
      entity: "work_order",
      entity_id: id,
      fields: { number, title, deleted_at: deleted ? 1 : null },
      clocks: {},
      hlc: "",
    });
    const all = [
      wo("a", "WO-9", "Pump leaks"),
      wo("b", "WO-10", "Pump seal"),
      wo("c", "WO-11", "Belt"),
      wo("d", "WO-12", "Pump gone", true),
    ];
    expect(linkCandidates(all as never, "pump", "a").map((w) => w.entity_id)).toEqual(["b"]);
    expect(linkCandidates(all as never, "wo-1", "x").map((w) => w.entity_id)).toEqual(["c", "b"]);
  });

  it("a child's writes are the create with its id, the rider, then the parent's parent_of row; a child at another site or under a second parent is refused", () => {
    const parent = {
      cls: "editable" as const,
      entity: "work_order",
      entity_id: "P",
      fields: { site_id: "S1" },
      clocks: {},
      hlc: "",
    } as never;
    const create = { entity: "work_order", kind: "create", payload: { title: "x" } } as const;
    const rider = {
      entity: "work_order_asset",
      kind: "append",
      payload: { asset_id: "A" },
    } as const;
    expect(childWorkOrderWrites({ parent, childId: "C", create, rider: [rider] })).toEqual([
      { ...create, entity_id: "C" },
      rider,
      {
        entity: "wo_link",
        kind: "append",
        payload: { from_id: "P", to_id: "C", kind: "parent_of", site_id: "S1" },
      },
    ]);
    expect(childProblem({ lines: [], parent, childId: "C", childSite: "S1" })).toBeNull();
    expect(childProblem({ lines: [], parent, childId: "C", childSite: "S2" })).toBe(
      "child_other_site",
    );
    const lines = [{ id: "L", from: "Q", to: "C", kind: "parent_of", by: "u" }] as never;
    expect(childProblem({ lines, parent, childId: "C", childSite: "S1" })).not.toBeNull();
  });

  it("the Links filter keeps the parents or the duplicates", () => {
    const row = (id: string, extra: Partial<WoListRow>): WoListRow => ({
      id,
      number: id,
      numberKey: id,
      title: id,
      status: "open",
      priority: "medium",
      type: "corrective",
      siteId: SITE_1,
      assetId: null,
      assetLabel: "",
      assigneeId: null,
      assigneeName: "",
      categoryId: null,
      teamId: null,
      teamName: "",
      pmId: null,
      due: null,
      created: 0,
      updated: 0,
      ...extra,
    });
    const rows = [row("p", { hasChildren: true }), row("d", { isDuplicate: true }), row("x", {})];
    const ctx = {
      personId: null,
      now: 0,
      zoneOf: () => "UTC",
      places: {} as never,
    };
    const ids = (value: string) =>
      filterWorkOrders(rows, { filters: { links: [value] }, q: "", sort: null }, ctx).map(
        (r) => r.id,
      );
    expect(ids("has_children")).toEqual(["p"]);
    expect(ids("duplicate")).toEqual(["d"]);
  });
});
