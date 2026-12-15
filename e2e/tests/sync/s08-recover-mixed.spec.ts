// Scenario 8 (plan 6, phase 1): `POST /sync/recover` receives accepted, rejected and unsent ops
// mixed together. Snapshot -> an accepted op (held by the manager with its receipt) -> a rejected
// op (the manager's stale transition, receipt in Needs attention) -> an unsent op -> restore
// without journal -> the manager's recover reports restored 1, revalidated 1 accepted + 1
// rejected, no gaps. Mirrors scenarios.test.ts (8).

import { transitionError } from "@lkup/schema";
import { expect, test } from "@playwright/test";
import {
  comment,
  expectConverged,
  newWorkOrder,
  patch,
  sleep,
  syncAll,
  useWorld,
} from "./world.ts";

const world = useWorld("s08");

test("(8) recover receives accepted, rejected and unsent ops mixed together", async () => {
  const w = world();
  const wo = await newWorkOrder(w, w.manager);
  const snap = await w.admin.snapshot();

  // accepted after the snapshot
  await w.technician.write({
    entity: "work_order",
    entity_id: wo,
    kind: "update",
    payload: patch({ status: "in_progress" }),
  });
  await syncAll(w.all);
  await sleep(5);
  // rejected after the snapshot: the manager's stale transition
  await w.manager.write({
    entity: "work_order",
    entity_id: wo,
    kind: "update",
    payload: patch({ status: "in_progress" }),
  });
  await w.manager.syncOnce();
  expect(w.manager.client.attention()).toHaveLength(1);
  // unsent: written while offline
  await w.manager.write({
    entity: "comment",
    kind: "append",
    payload: comment(w.manager, wo, "offline note"),
  });

  const restored = await w.admin.restore(snap.file, false);
  expect(restored.restored_seq).toBe(snap.seq_high);

  const m = await w.manager.syncOnce();
  expect(m.recovered, "manager went through recover").toBeDefined();
  expect(m.recovered?.restored).toBe(1); // the technician's transition, held by the manager
  expect(m.recovered?.revalidated).toEqual({ accepted: 1, rejected: 1 });
  expect(m.recovered?.rejected).toHaveLength(1);
  expect(m.recovered?.rejected[0]?.reason).toContain(
    transitionError("in_progress", "in_progress") ?? "",
  );
  expect(m.recovered?.known_gaps).toEqual({ count: 0, ranges: [] });
  expect(w.manager.client.pendingOps()).toEqual([]);
  // the old rejection stays in Needs attention once; the re-validated copy is not added twice
  expect(w.manager.client.attention()).toHaveLength(1);
  expect(w.manager.client.replica.get("work_order", wo)?.fields.status).toBe("in_progress");
  expect(
    w.manager.client.replica
      .states()
      .filter((s) => s.entity === "comment" && s.fields.body === "offline note"),
  ).toHaveLength(1);

  await syncAll(w.all);
  await expectConverged(w.all);
});
