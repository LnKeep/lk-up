// The Sync conflicts section (contracts §45 item 8): a field this device changed offline while
// another device changed it too loses to the later write when the queue goes out; the merge
// notes the loss in this app's replica, and the record's page lists it — the field, the kept
// and the discarded value, who and when — for a technician and up, never for an operator, and
// nothing when there is no note. The notes live in the node the page runs on (`rig.App`'s own
// provider), so the conflict is made through the page, and a seeded note goes into that node.

import { type ConflictNote, testkit } from "@lkup/sync";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useEffect } from "react";
import { Route, Routes } from "react-router";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { actorOfOp, ConflictNotes, conflictValue } from "../components/ConflictNotes.tsx";
import { activateLocale } from "../i18n.ts";
import { clearSessionToken } from "../lib/session.ts";
import { WorkOrderDetailPage } from "../pages/WorkOrderDetailPage.tsx";
import { WorkOrderEditPage } from "../pages/WorkOrderFormPage.tsx";
import { type SyncContextValue, useSync } from "../sync/context.tsx";
import { createRig, type Rig, seedWorkOrder } from "./sync-rig.tsx";

const { pushAccepted } = testkit;
const SLOW = { timeout: 10_000 };

/** Hands the page's sync context (its own node) to the test. */
function Capture({ into }: { into: { value: SyncContextValue | null } }) {
  const sync = useSync();
  useEffect(() => {
    into.value = sync;
  });
  return null;
}

function renderWorkOrder(rig: Rig, path: string, captured?: { value: SyncContextValue | null }) {
  return render(
    <rig.App path={path}>
      {captured ? <Capture into={captured} /> : null}
      <Routes>
        <Route path="/work-orders/:id" element={<WorkOrderDetailPage />} />
        <Route path="/work-orders/:id/edit" element={<WorkOrderEditPage />} />
      </Routes>
    </rig.App>,
  );
}

function wake(): void {
  act(() => {
    window.dispatchEvent(new Event("online"));
  });
}

describe("ConflictNotes (contracts §45)", () => {
  beforeEach(async () => {
    await activateLocale("en");
  });
  afterEach(() => {
    clearSessionToken();
  });

  it("an offline edit that loses to a later one on another device is listed with who and when", async () => {
    const rig = await createRig(480, "technician");
    const id = await seedWorkOrder(rig, { title: "Original title" });
    const captured = { value: null as SyncContextValue | null };
    renderWorkOrder(rig, `/work-orders/${id}/edit`, captured);
    const form = await screen.findByRole("form", { name: "Work order" }, SLOW);

    // this device, offline: a new title through the form
    rig.flags.offline = true;
    rig.clock.advance(1000);
    fireEvent.change(within(form).getByLabelText("Title"), {
      target: { value: "Mine, written offline" },
    });
    fireEvent.click(within(form).getByRole("button", { name: "Save changes" }));
    expect(
      await screen.findByRole("heading", { level: 1, name: "Mine, written offline" }, SLOW),
    ).toBeTruthy();
    expect(screen.queryByTestId("conflict-notes")).toBeNull();

    // another device, a second later, on the server
    rig.clock.advance(1000);
    const { system } = rig.stand;
    await pushAccepted(rig.authority, system, [
      await system.op("work_order", id, "update", { title: "Theirs, a second later" }),
    ]);

    // the network is back: the queue goes out and loses, the pull brings the winner
    rig.flags.offline = false;
    wake();
    expect(
      await screen.findByRole("heading", { level: 1, name: "Theirs, a second later" }, SLOW),
    ).toBeTruthy();
    const section = await screen.findByTestId("conflict-notes", {}, SLOW);
    expect(section.textContent).toContain("Kept until this app restarts");
    const notes = within(section).getAllByTestId("conflict-note");
    expect(notes).toHaveLength(1);
    expect(notes[0]?.getAttribute("data-field")).toBe("title");
    expect(within(section).getByTestId("conflict-kept").textContent).toBe("Theirs, a second later");
    expect(within(section).getByTestId("conflict-discarded").textContent).toBe(
      "Mine, written offline",
    );
    // who: this technician's own op is named by their person row
    const node = captured.value?.node ?? null;
    const note = node?.node.replica.conflictNotes[0] as ConflictNote;
    expect(note.field).toBe("title");
    expect(actorOfOp(node, note.losing_op_id)).toBe(rig.person.actor_id);
    const myName = rig.node.view().get("person", rig.person.actor_id)?.fields.name;
    expect(typeof myName).toBe("string");
    expect(notes[0]?.textContent).toContain(`(${myName})`);
    // when: the later of the two writes, as a date and time
    expect(notes[0]?.textContent).toMatch(/\d{1,2}:\d{2}/);
  });

  it("renders nothing without a note", async () => {
    const rig = await createRig(481, "technician");
    const id = await seedWorkOrder(rig, { title: "No conflict" });
    renderWorkOrder(rig, `/work-orders/${id}`);
    await screen.findByRole("heading", { level: 1, name: "No conflict" }, SLOW);
    expect(screen.queryByTestId("conflict-notes")).toBeNull();
  });

  it("a seeded note shows for a manager and never for an operator", async () => {
    const seededNote = (entityId: string, at: number): ConflictNote => ({
      entity: "work_order",
      entity_id: entityId,
      field: "priority",
      losing_op_id: "01LOSER",
      winning_op_id: "01WINNER",
      losing_value: "low",
      winning_value: "high",
      at,
    });

    const manager = await createRig(482, "manager");
    const id = await seedWorkOrder(manager, { title: "Seeded" });
    const captured = { value: null as SyncContextValue | null };
    const first = render(
      <manager.App path="/">
        <Capture into={captured} />
        <ConflictNotes entity="work_order" entityId={id} />
      </manager.App>,
    );
    await waitFor(() => expect(captured.value?.node).toBeTruthy());
    expect(screen.queryByTestId("conflict-notes")).toBeNull();
    captured.value?.node?.node.replica.conflictNotes.push(seededNote(id, manager.clock.now()));
    wake();
    const section = await screen.findByTestId("conflict-notes", {}, SLOW);
    expect(within(section).getByTestId("conflict-kept").textContent).toBe("high");
    expect(within(section).getByTestId("conflict-discarded").textContent).toBe("low");
    // an op this node does not hold: "someone"
    expect(section.textContent).toContain("(someone)");
    first.unmount();
    clearSessionToken();

    const operator = await createRig(483, "operator");
    const other = await seedWorkOrder(operator, {
      title: "Operator's",
      assignee_id: operator.person.actor_id,
    });
    const seen = { value: null as SyncContextValue | null };
    render(
      <operator.App path="/">
        <Capture into={seen} />
        <ConflictNotes entity="work_order" entityId={other} />
      </operator.App>,
    );
    await waitFor(() => expect(seen.value?.node).toBeTruthy());
    seen.value?.node?.node.replica.conflictNotes.push(seededNote(other, operator.clock.now()));
    wake();
    await waitFor(() => expect(seen.value?.state.lastSyncAt).not.toBeNull(), SLOW);
    expect(screen.queryByTestId("conflict-notes")).toBeNull();
  });

  it("shows values as one line", () => {
    expect(conflictValue("text")).toBe("text");
    expect(conflictValue(null)).toBe("—");
    expect(conflictValue("")).toBe("—");
    expect(conflictValue(3)).toBe("3");
    expect(conflictValue({ a: 1 })).toBe('{"a":1}');
  });
});
