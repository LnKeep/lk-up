// The first checklist answer starts the work order (contracts §60.1): on an open work order the
// answer and the Start ride in one `writeMany` — the status reads «In progress» at once and the
// Timeline shows «Open → In progress»; later answers write only themselves; an answer on a work
// order that is already moving writes no transition; an auto-start the authority refuses because
// the work order was held meanwhile never reaches Needs attention, and the answer stands.

import { AUTO_START_KEY, isAutoStartOp, testkit } from "@lkup/sync";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { Route, Routes } from "react-router";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { activateLocale } from "../i18n.ts";
import { clearSessionToken } from "../lib/session.ts";
import { WorkOrderDetailPage } from "../pages/WorkOrderDetailPage.tsx";
import { createRig, type Rig, seedWorkOrder } from "./sync-rig.tsx";

const { pushAccepted } = testkit;

const CHECKLIST = {
  version: 1,
  items: [
    { id: "g", label: "Guard intact?", kind: "pass_fail" },
    { id: "n", label: "Note", kind: "text" },
  ],
};

function renderPage(rig: Rig, id: string) {
  return render(
    <rig.App path={`/work-orders/${id}`}>
      <Routes>
        <Route path="/work-orders/:id" element={<WorkOrderDetailPage />} />
      </Routes>
    </rig.App>,
  );
}

function item(id: string): HTMLElement {
  const found = screen
    .getAllByTestId("wo-checklist-item")
    .find((li) => li.getAttribute("data-item") === id);
  if (!found) throw new Error(`item ${id} not shown`);
  return found;
}

function transitions(rig: Rig, wo: string) {
  return [...rig.authority.store.scan("wo_status_transition")]
    .filter((s) => s.fields.work_order_id === wo)
    .map((s) => [s.fields.from_status, s.fields.to_status]);
}

function answers(rig: Rig, wo: string): number {
  return [...rig.authority.store.scan("checklist_result")].filter(
    (s) => s.fields.work_order_id === wo,
  ).length;
}

describe("the first checklist answer starts the work order (contracts §60.1)", () => {
  beforeEach(async () => {
    await activateLocale("en");
  });
  afterEach(() => {
    clearSessionToken();
  });

  it("a technician's first answer: «In progress» at once, «Open → In progress» in the Timeline, one batch; the next answer writes only itself", async () => {
    const rig = await createRig(6011, "technician");
    const wo = await seedWorkOrder(rig, { title: "Guard check", checklist_snapshot: CHECKLIST });
    renderPage(rig, wo);
    expect(await screen.findByTestId("wo-status")).toHaveProperty("textContent", "Open");

    fireEvent.click(within(item("g")).getByRole("button", { name: "Pass" }));
    await waitFor(() => expect(screen.getByTestId("wo-status").textContent).toBe("In progress"));
    const timeline = screen.getByTestId("wo-timeline");
    await waitFor(() => expect(within(timeline).getByText("Open → In progress")).toBeTruthy());
    await waitFor(() => expect(transitions(rig, wo)).toEqual([["open", "in_progress"]]));
    expect(rig.authority.store.get("work_order", wo)?.fields.status).toBe("in_progress");
    // the answer, the update and the transition: one batch, the two Start ops marked
    const ops = rig.authority.log.map((e) => e.op).filter((op) => op.node_id === rig.node.node_id);
    expect(ops.map((op) => [op.entity, isAutoStartOp(op)])).toEqual([
      ["checklist_result", false],
      ["work_order", true],
      ["wo_status_transition", true],
    ]);
    expect(ops[1]?.payload).toMatchObject({ status: "in_progress", [AUTO_START_KEY]: "checklist" });

    // a later answer finds it started: the answer only
    fireEvent.change(within(item("n")).getByLabelText("Answer to Note"), {
      target: { value: "tight" },
    });
    fireEvent.click(within(item("n")).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(answers(rig, wo)).toBe(2));
    expect(transitions(rig, wo)).toEqual([["open", "in_progress"]]);
    // the bar offers what follows a start
    const bar = screen.getByRole("group", { name: "Status actions" });
    expect(within(bar).queryByRole("button", { name: "Start" })).toBeNull();
    expect(within(bar).getByRole("button", { name: "Done" })).toBeTruthy();
  });

  it("an answer on a work order on hold writes no transition and leaves it on hold", async () => {
    const rig = await createRig(6012, "technician");
    const wo = await seedWorkOrder(rig, {
      title: "Guard check",
      checklist_snapshot: CHECKLIST,
      status: "on_hold",
    });
    renderPage(rig, wo);
    expect(await screen.findByTestId("wo-status")).toHaveProperty("textContent", "On hold");
    fireEvent.click(within(item("g")).getByRole("button", { name: "Fail" }));
    await waitFor(() => expect(answers(rig, wo)).toBe(1));
    expect(transitions(rig, wo)).toEqual([]);
    expect(rig.authority.store.get("work_order", wo)?.fields.status).toBe("on_hold");
    expect(screen.getByTestId("wo-status").textContent).toBe("On hold");
  });

  it("offline, the work order held meanwhile: the auto-start is refused silently, the answer stands, Needs attention stays empty", async () => {
    const rig = await createRig(6013, "technician");
    const wo = await seedWorkOrder(rig, { title: "Guard check", checklist_snapshot: CHECKLIST });
    renderPage(rig, wo);
    expect(await screen.findByTestId("wo-status")).toHaveProperty("textContent", "Open");
    rig.flags.offline = true;
    fireEvent.click(within(item("g")).getByRole("button", { name: "Pass" }));
    // offline: the phone shows its own start at once
    await waitFor(() => expect(screen.getByTestId("wo-status").textContent).toBe("In progress"));
    // meanwhile the desk starts and holds it
    rig.clock.advance(1000);
    const { system } = rig.stand;
    await pushAccepted(rig.authority, system, [
      await system.op("work_order", wo, "update", { status: "in_progress" }),
    ]);
    rig.clock.advance(1000);
    await pushAccepted(rig.authority, system, [
      await system.op("work_order", wo, "update", { status: "on_hold", hold_reason: "other" }),
    ]);
    rig.clock.advance(1000);
    rig.flags.offline = false;
    act(() => {
      globalThis.dispatchEvent(new Event("online"));
    });
    await waitFor(() => expect(answers(rig, wo)).toBe(1));
    await waitFor(() => expect(screen.getByTestId("wo-status").textContent).toBe("On hold"));
    expect(rig.authority.store.get("work_order", wo)?.fields.status).toBe("on_hold");
    expect(transitions(rig, wo)).toEqual([]);
    // both refused Start ops are kept as evidence, born discarded: nothing in Needs attention
    await waitFor(async () =>
      expect(
        (await rig.db.attention()).map((r) => [
          r.item.op.entity,
          isAutoStartOp(r.item.op),
          r.item.status,
        ]),
      ).toEqual([
        ["work_order", true, "discarded"],
        ["wo_status_transition", true, "discarded"],
      ]),
    );
  });
});
