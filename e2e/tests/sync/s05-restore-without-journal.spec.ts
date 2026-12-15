// Scenario 5 (plan 6, phase 1; plan 5.2 recovery layer 2): restore without the journal. The
// lost tail comes back from the nodes through `POST /sync/recover` in the original order with
// the original `WO-n` numbers, unsent ops are re-validated, `known_gaps` is reported by the first
// returning node and 0 once everyone is back. Mirrors scenarios.test.ts (5) with real entities:
// site 2 exists so a work order can be visible to the manager and the operator but not to the
// technician.
//
// The admin node holds receipts for everything it pulled, so it must not sync between the
// restore and the three person nodes (it would bring the tail back itself); `admin.states()` is
// a raw bootstrap and does not count.
//
// Since contracts §25 the tail also holds the server's notifications: wo2 assigned to the
// technician and wo3 to the operator each commit a `notification` right after the push that
// assigned them, and only its recipient holds it — so they come back with the technician and the
// operator, and the operator's is a gap until the operator returns.

import { expect, test } from "@playwright/test";
import {
  comment,
  expectConverged,
  fieldOf,
  membership,
  newWorkOrder,
  patch,
  site,
  syncAll,
  useWorld,
} from "./world.ts";

const world = useWorld("s05");

test("(5) restore without journal: the nodes bring back the lost tail in order, gaps reported", async () => {
  const w = world();

  // site 2 with the manager and the operator on it (before the snapshot: part of the backup);
  // the admin joins too — the matrix scopes work orders to the actor's sites for every role
  const site2 = await w.admin.node.write({
    entity: "site",
    kind: "create",
    payload: site(w.org_id, "Site 2 s05", "S2"),
  });
  for (const [node, role] of [
    [w.admin.node, "admin"],
    [w.manager, "manager"],
    [w.operator, "operator"],
  ] as const) {
    await w.admin.node.write({
      entity: "membership",
      kind: "create",
      payload: membership(node.person_id, site2.entity_id, role),
    });
  }
  const seeded = await w.admin.node.syncOnce();
  expect(seeded.push?.rejected ?? []).toEqual([]);
  await syncAll(w.all);

  const wo1 = await newWorkOrder(w, w.manager); // assigned to the technician
  const snap = await w.admin.snapshot(); // backup taken here
  const wo2 = await newWorkOrder(w, w.manager); // lost with the disk
  await w.technician.write({
    entity: "work_order",
    entity_id: wo1,
    kind: "update",
    payload: patch({ status: "in_progress" }),
  });
  await syncAll(w.all);
  // on site 2, assigned to the operator: visible to the manager and the operator only
  const wo3 = await newWorkOrder(w, w.manager, {
    site_id: site2.entity_id,
    assignee_id: w.operator.person_id,
  });
  await w.operator.write({
    entity: "comment",
    kind: "append",
    payload: comment(w.operator, wo3, "still broken"),
  });
  await w.operator.syncOnce();
  await w.operator.syncOnce();
  // one more op everyone can see, so the technician holds a receipt *after* the comment's seq
  await w.manager.write({
    entity: "work_order",
    entity_id: wo1,
    kind: "update",
    payload: patch({ title: "renamed" }),
  });
  await syncAll(w.all);
  expect(w.technician.client.replica.get("work_order", wo3)).toBeUndefined();

  const before = await w.admin.states();
  const numberBefore = (id: string) =>
    fieldOf(
      before.find((s) => s.entity_id === id),
      "number",
    );
  expect(numberBefore(wo2)).toMatch(/^WO-\d+$/);
  expect(numberBefore(wo3)).toMatch(/^WO-\d+$/);

  // the disk dies; the server is restored from the snapshot alone
  const restored = await w.admin.restore(snap.file, false);
  expect(restored.restored_from_epoch).toBe(snap.epoch);
  expect(restored.restored_seq).toBe(snap.seq_high);
  expect(restored.replayed).toBe(0);
  const lost = await w.admin.states();
  expect(lost.find((s) => s.entity_id === wo2)).toBeUndefined();
  expect(
    fieldOf(
      lost.find((s) => s.entity_id === wo1),
      "status",
    ),
  ).toBe("open");

  // an unsent op written while the server was down
  await w.technician.write({
    entity: "comment",
    kind: "append",
    payload: comment(w.technician, wo1, "written during the outage"),
  });

  // the technician comes back first: it never received the site-2 work order, the operator's
  // notification about it nor the comment on it, so those three sequence numbers are known gaps
  // until a device that holds them returns
  const t = await w.technician.syncOnce();
  expect(t.recovered, "technician went through recover").toBeDefined();
  expect(t.recovered?.restored).toBe(4); // wo2, its notification, its own transition, the rename
  expect(t.recovered?.revalidated).toEqual({ accepted: 1, rejected: 0 });
  expect(t.recovered?.known_gaps.count).toBe(3);
  expect(t.recovered?.known_gaps.ranges).toHaveLength(1);
  const m = await w.manager.syncOnce();
  expect(m.recovered?.restored).toBe(2); // wo3 and the operator's comment
  expect(m.recovered?.known_gaps.count).toBe(1); // the operator's notification
  const o = await w.operator.syncOnce();
  expect(o.recovered?.restored).toBe(1); // its notification; the rest is already back
  expect(o.recovered?.known_gaps.count).toBe(0);

  // everything after the snapshot is back, in the original order, with the original numbers
  const cursor = (await w.admin.node.bootstrap()).cursor;
  const log = await w.admin.node.pull(0, cursor);
  const creates = log.ops.filter(
    (op) => op.kind === "create" && op.entity === "work_order" && [wo2, wo3].includes(op.entity_id),
  );
  expect(creates.map((op) => op.entity_id)).toEqual([wo2, wo3]);
  expect(creates.map((op) => op.result.assigned?.number)).toEqual([
    numberBefore(wo2),
    numberBefore(wo3),
  ]);

  // same state as before the crash, plus the outage comment
  const after = await w.admin.states();
  expect(
    fieldOf(
      after.find((s) => s.entity_id === wo1),
      "status",
    ),
  ).toBe("in_progress");
  expect(
    fieldOf(
      after.find((s) => s.entity_id === wo1),
      "title",
    ),
  ).toBe("renamed");
  const outage = after.filter(
    (s) => s.entity === "comment" && s.fields.body === "written during the outage",
  );
  expect(outage).toHaveLength(1);
  expect(after.filter((s) => !outage.includes(s))).toEqual(before);

  // and every replica matches the new server
  await syncAll(w.all);
  await expectConverged(w.all);
  const admin = await w.admin.node.syncOnce(); // the admin catches up last: nothing new to add
  expect(admin.recovered?.restored ?? 0).toBe(0);
});
