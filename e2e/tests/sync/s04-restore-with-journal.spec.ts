// Scenario 4 (plan 6, phase 1; plan 5.2 recovery layer 1): restore from a snapshot plus the
// exported journal loses nothing. Ops -> `POST /api/admin/snapshot` -> more ops -> wait for the
// background export to catch up -> `POST /api/admin/restore { journal: true }` (in process, no
// restart) -> new epoch, every op present, numbers unchanged; the clients go through recover
// with nothing to restore and converge.

import { expect, test } from "@playwright/test";
import {
  comment,
  expectConverged,
  fieldOf,
  newWorkOrder,
  patch,
  syncAll,
  useWorld,
} from "./world.ts";

const world = useWorld("s04");

test("(4) restore from snapshot + journal: new epoch, nothing lost, numbers unchanged", async () => {
  const w = world();
  const wo1 = await newWorkOrder(w, w.manager, { title: "before the snapshot" });

  const snap = await w.admin.snapshot();
  expect(snap.file).toBeTruthy();
  expect(snap.epoch).toBe(w.manager.client.epoch);

  // more ops after the snapshot: a create (numbered), an update, an append
  const wo2 = await newWorkOrder(w, w.manager, { title: "after the snapshot" });
  await w.technician.write({
    entity: "work_order",
    entity_id: wo1,
    kind: "update",
    payload: patch({ status: "in_progress" }),
  });
  await w.technician.write({
    entity: "comment",
    kind: "append",
    payload: comment(w.technician, wo1, "started"),
  });
  await syncAll(w.all);
  const wo3 = await newWorkOrder(w, w.manager, { title: "third" });

  // The export runs every 2 s; restore only after it has everything. The server also writes on its
  // own clock (the notices that follow the ops above, the overdue sweep 30 s after its start, rules):
  // an op that lands after the numbers below were read would be replayed and counted too. So the
  // numbers are taken at a quiet moment — the export has everything and nothing came meanwhile.
  let journal = await w.admin.journal();
  let exported = await w.admin.waitForJournal(journal.seq_high);
  let before = await w.admin.states();
  let rounds = 0;
  for (;;) {
    const now = await w.admin.journal();
    if (now.seq_high === journal.seq_high && now.lag_ops === 0) break;
    rounds += 1;
    expect(rounds, "the server never went quiet").toBeLessThan(15);
    journal = now;
    exported = await w.admin.waitForJournal(journal.seq_high);
    before = await w.admin.states();
  }
  expect(journal.seq_high).toBeGreaterThan(snap.seq_high);
  expect(exported.exported_seq).toBeGreaterThanOrEqual(journal.seq_high);
  const numberOf = (id: string) =>
    fieldOf(
      before.find((s) => s.entity_id === id),
      "number",
    );
  const numbers = [wo1, wo2, wo3].map(numberOf);
  for (const n of numbers) expect(n).toMatch(/^WO-\d+$/);

  const restored = await w.admin.restore(snap.file, true);
  expect(restored.restored_from_epoch).toBe(snap.epoch);
  expect(restored.epoch).not.toBe(snap.epoch);
  expect(restored.restored_seq).toBeGreaterThanOrEqual(snap.seq_high);
  // every journal entry past the snapshot came back (all accepted here)
  expect(restored.replayed).toBe(journal.seq_high - snap.seq_high);
  const health = await w.stand.health();
  expect(health?.epoch).toBe(restored.epoch);

  // the projection is exactly what it was, numbers included
  const after = await w.admin.states();
  expect(after).toEqual(before);

  // the clients notice the epoch, recover (nothing to restore: it is all there) and converge
  for (const n of w.all) {
    const out = await n.syncOnce();
    expect(out.recovered, `${n.label}: went through recover`).toBeDefined();
    expect(out.recovered?.restored).toBe(0);
    expect(out.recovered?.revalidated).toEqual({ accepted: 0, rejected: 0 });
    expect(out.recovered?.known_gaps.count).toBe(0);
    expect(n.client.epoch).toBe(restored.epoch);
  }
  await syncAll(w.all);
  await expectConverged(w.all);
  expect(w.manager.client.attention()).toEqual([]);
  expect(w.technician.client.attention()).toEqual([]);

  // "every op present": an op replayed from the journal is a duplicate for the log and answers
  // with the receipt the replay gave it in the new epoch (same op, hash and result, numbers
  // unchanged), not with a second commit — the log does not grow
  const box = w.manager.client.outboxes.get(w.manager.person_id);
  const held = [...(box?.confirmed.values() ?? [])].filter(
    (h) => h.receipt.epoch_id === snap.epoch && h.receipt.server_seq > snap.seq_high,
  );
  expect(held.length).toBeGreaterThan(0);
  const seqBefore = (await w.admin.journal()).seq_high;
  const again = await w.manager.push(held.map((h) => h.op));
  expect(again.receipts.map((r) => r.op_id)).toEqual(held.map((h) => h.receipt.op_id));
  for (const [i, receipt] of again.receipts.entries()) {
    const original = held[i]?.receipt;
    expect(receipt.epoch_id).toBe(restored.epoch);
    expect(receipt.content_hash).toBe(original?.content_hash);
    expect(receipt.result).toEqual(original?.result);
    expect(receipt.server_seq).toBeLessThanOrEqual(seqBefore);
  }
  expect(again.seq_high).toBe(seqBefore);
  expect((await w.admin.journal()).seq_high).toBe(seqBefore);
});
