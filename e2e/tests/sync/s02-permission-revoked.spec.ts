// Scenario 2 (plan 6, phase 1): permission revoked while an edit is queued. The technician's
// membership is deleted by the admin (op `delete` on `membership`) -> the next sync answers
// `forget` for everything on the site and the queued edit lands in Needs attention. Then the
// same through a plain op: the manager reassigns the operator's work order -> the operator
// forgets it. Mirrors scenarios.test.ts (2) with the real matrix.

import { expect, test } from "@playwright/test";
import { deletion, expectConverged, newWorkOrder, patch, syncAll, useWorld } from "./world.ts";

const world = useWorld("s02");

test("(2a) the manager reassigns the operator's work order: the operator forgets it", async () => {
  const w = world();
  const mine = await newWorkOrder(w, w.manager, { assignee_id: w.operator.person_id });
  expect(w.operator.client.replica.get("work_order", mine)).toBeDefined();

  await w.manager.write({
    entity: "work_order",
    entity_id: mine,
    kind: "update",
    payload: patch({ assignee_id: w.technician.person_id }),
  });
  await syncAll(w.all);
  expect(w.operator.client.replica.get("work_order", mine)).toBeUndefined();
  expect(w.technician.client.replica.get("work_order", mine)).toBeDefined();
  await expectConverged(w.all);
});

test("(2b) membership deleted: the record is forgotten and the queued edit lands in Needs attention", async () => {
  const w = world();
  // A technician of their own, so the rest of the file keeps a working technician.
  const tech = await w.admin.pairPerson("Technician s02 revoked", "technician", w.site_id);
  const nodes = [...w.all, tech];
  const wo = await newWorkOrder(w, w.manager, { assignee_id: tech.person_id });
  await syncAll(nodes);
  expect(tech.client.replica.get("work_order", wo)).toBeDefined();

  // offline edit by the technician
  await tech.write({
    entity: "work_order",
    entity_id: wo,
    kind: "update",
    payload: patch({ priority: "high" }),
  });

  // meanwhile the admin deletes the technician's membership
  const membership = await w.admin.membershipOf(tech.person_id, w.site_id);
  expect(membership, "the technician's membership is in the admin's projection").toBeDefined();
  await w.admin.node.write({
    entity: "membership",
    entity_id: membership?.entity_id ?? "",
    kind: "delete",
    payload: deletion(),
  });
  const adminSync = await w.admin.node.syncOnce();
  expect(adminSync.push?.rejected ?? []).toEqual([]);

  // the technician comes back: the push is refused, the pull says forget
  await tech.syncOnce();
  expect(tech.client.replica.get("work_order", wo)).toBeUndefined(); // forget
  expect(tech.get("work_order", wo)).toBeUndefined(); // the pending op left the outbox
  expect(tech.client.pendingOps()).toEqual([]);
  const items = tech.client.attention();
  expect(items.map((i) => i.op.entity_id)).toEqual([wo]);
  // the matrix's own reason: the membership was the technician's only one, so they are a person
  // without a site now (contracts §118.3) — the web words it as any permission refusal
  expect(items[0]?.reason).toContain(
    "a person without a site may not update work_order (no membership left)",
  );

  await syncAll(nodes);
  await expectConverged(nodes);
});
