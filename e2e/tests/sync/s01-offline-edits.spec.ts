// Scenario 1 (plan 6, phase 1): two nodes edit one work order offline, sync in either order,
// converge on the server projection with exactly one conflict note — on `title`, the one field
// both wrote without seeing the other's value. Mirrors scenarios.test.ts (1) with real entities.

import { expect, test } from "@playwright/test";
import type { EmulatedNode } from "./node.ts";
import {
  expectConverged,
  fieldOf,
  newWorkOrder,
  patch,
  sleep,
  syncAll,
  useWorld,
} from "./world.ts";

const world = useWorld("s01");

/** Conflict notes about one record (the merge never notes `created_at`/`updated_at`). */
function notesOn(node: EmulatedNode, entityId: string) {
  return node.client.replica.conflictNotes.filter((n) => n.entity_id === entityId);
}

for (const managerFirst of [true, false]) {
  const order = managerFirst ? "manager syncs first" : "technician syncs first";
  test(`(1) offline edits of one work order converge with one conflict note (${order})`, async () => {
    const w = world();
    const wo = await newWorkOrder(w, w.manager);

    // both offline: no sync between the two writes
    await w.manager.write({
      entity: "work_order",
      entity_id: wo,
      kind: "update",
      payload: patch({ title: "manager title", priority: "high" }),
    });
    await sleep(5); // the technician's clock is strictly later, as in the in-process scenario
    await w.technician.write({
      entity: "work_order",
      entity_id: wo,
      kind: "update",
      payload: patch({ title: "technician title", status: "in_progress" }),
    });
    expect(fieldOf(w.manager.get("work_order", wo), "title")).toBe("manager title");
    expect(fieldOf(w.technician.get("work_order", wo), "title")).toBe("technician title");

    // back online, in either order
    const nodes = managerFirst ? [w.manager, w.technician] : [w.technician, w.manager];
    for (const n of nodes) await n.syncOnce();
    await syncAll(w.all);
    await expectConverged(w.all);

    const final = w.manager.client.replica.get("work_order", wo);
    expect(final?.fields).toMatchObject({
      title: "technician title", // later HLC wins per field
      priority: "high", // untouched by the technician: the manager's value stays
      status: "in_progress",
    });
    expect(w.technician.client.replica.get("work_order", wo)).toEqual(final);

    // exactly one conflict, whatever the order: the manager's title, written without seeing the
    // technician's; the status change was sequential (it saw the create) and is not one
    for (const n of [w.manager, w.technician]) {
      const notes = notesOn(n, wo);
      expect(
        notes.map((x) => x.field),
        `${n.label}: conflict fields`,
      ).toEqual(["title"]);
      expect(notes[0]?.losing_value).toBe("manager title");
      expect(notes[0]?.winning_value).toBe("technician title");
      expect(n.client.attention()).toEqual([]);
    }
  });
}
