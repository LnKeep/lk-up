// Scenario 3 (plan 6, phase 1): a stale status transition is rejected by the authority's status
// machine (`transitionError` from @lkup/schema), lands in Needs attention, and is fixed and
// retried (on_hold needs a hold_reason) or discarded. Mirrors scenarios.test.ts (3).

import { transitionError } from "@lkup/schema";
import { expect, test } from "@playwright/test";
import {
  expectConverged,
  fieldOf,
  newWorkOrder,
  patch,
  sleep,
  syncAll,
  useWorld,
} from "./world.ts";

const world = useWorld("s03");

test("(3) a stale status transition is rejected and can be fixed and retried or discarded", async () => {
  const w = world();
  const wo = await newWorkOrder(w, w.manager);

  await w.manager.write({
    entity: "work_order",
    entity_id: wo,
    kind: "update",
    payload: patch({ status: "in_progress" }),
  });
  await w.manager.syncOnce();
  await sleep(5);
  // the technician has not pulled: its view still says open, its clock is later than the manager's
  expect(fieldOf(w.technician.get("work_order", wo), "status")).toBe("open");
  await w.technician.write({
    entity: "work_order",
    entity_id: wo,
    kind: "update",
    payload: patch({ status: "in_progress" }),
  });
  await w.technician.syncOnce();

  const [item] = w.technician.client.attention();
  expect(item?.op.entity_id).toBe(wo);
  const expected = transitionError("in_progress", "in_progress") ?? "";
  expect(expected).not.toBe("");
  expect(item?.reason).toContain(expected);
  // the view shows the server's truth, not the rejected write
  expect(fieldOf(w.technician.get("work_order", wo), "status")).toBe("in_progress");
  expect(w.technician.client.pendingOps()).toEqual([]);

  // fix and retry: on_hold is a valid next step, and needs a reason
  const retried = await w.technician.client.retry(item?.op.op_id ?? "", () =>
    patch({ status: "on_hold", hold_reason: "waiting_parts" }),
  );
  expect(w.technician.client.attention()).toEqual([]);
  expect(retried.payload).toMatchObject({ status: "on_hold", hold_reason: "waiting_parts" });
  await syncAll(w.all);
  expect(fieldOf(w.manager.client.replica.get("work_order", wo), "status")).toBe("on_hold");
  expect(w.technician.client.attention()).toEqual([]);
  await expectConverged(w.all);

  // discard path: the operator may not touch a work order that is not theirs
  await w.operator.write({
    entity: "work_order",
    entity_id: wo,
    kind: "update",
    payload: patch({ title: "operator cannot" }),
  });
  await w.operator.syncOnce();
  const open = w.operator.client.attention();
  expect(open).toHaveLength(1);
  expect(open[0]?.reason).toContain("operator may only update work orders assigned to them");
  w.operator.client.discard(open[0]?.op.op_id ?? "");
  expect(w.operator.client.attention()).toEqual([]);
  expect(w.operator.client.needsAttention.at(-1)?.status).toBe("discarded");
  expect(fieldOf(w.manager.client.replica.get("work_order", wo), "title")).not.toBe(
    "operator cannot",
  );
  await expectConverged(w.all);
});
