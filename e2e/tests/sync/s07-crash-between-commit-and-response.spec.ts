// Scenario 7 (plan 6, phase 1; plan 5.2 "acceptance and receipt"): the server commits, the push
// response never reaches the phone. Emulated by pushing and not applying the response, then
// pushing the same outbox again: same receipt, one log entry (`seq_high` unchanged), and the
// pull confirms the op exactly once.

import { expect, test } from "@playwright/test";
import { expectConverged, syncAll, useWorld, workOrder } from "./world.ts";

const world = useWorld("s07");

test("(7) a push retried after a lost response is applied once, with the same seq and receipt", async () => {
  const w = world();
  const op = await w.manager.write({
    entity: "work_order",
    kind: "create",
    payload: workOrder({ site_id: w.site_id, title: "pushed twice" }),
  });
  const seqBefore = (await w.admin.journal()).seq_high;

  // commit happens, the response is lost: nothing is applied on the client
  const first = await w.manager.push(w.manager.client.pendingOps());
  expect(first.accepted).toEqual([op.op_id]);
  expect(first.receipts).toHaveLength(1);
  const seqAfterFirst = (await w.admin.journal()).seq_high;
  expect(seqAfterFirst).toBe(seqBefore + 1);
  expect(first.receipts[0]?.server_seq).toBe(seqAfterFirst);

  // the client still holds the op and simply pushes again
  expect(w.manager.client.pendingOps()).toHaveLength(1);
  const retry = await w.manager.push(w.manager.client.pendingOps());
  expect(retry.accepted).toEqual([op.op_id]);
  expect(retry.receipts).toEqual(first.receipts);
  expect(retry.seq_high).toBe(seqAfterFirst);
  expect((await w.admin.journal()).seq_high).toBe(seqAfterFirst);

  // the pull confirms it exactly once
  const out = await w.manager.syncOnce();
  expect(w.manager.client.pendingOps()).toEqual([]);
  expect(out.pull?.receipts.filter((r) => r.op_id === op.op_id)).toHaveLength(1);
  expect(out.pull?.ops.filter((o) => o.entity_id === op.entity_id)).toHaveLength(1);
  const box = w.manager.client.outboxes.get(w.manager.person_id);
  expect(box?.confirmed.get(op.op_id)?.receipt).toEqual(first.receipts[0]);
  const state = w.manager.client.replica.get("work_order", op.entity_id);
  expect(state?.fields.number).toMatch(/^WO-\d+$/);
  expect(state?.fields.number).toBe(first.receipts[0]?.result.assigned?.number);

  await syncAll(w.all);
  await expectConverged(w.all);
});
