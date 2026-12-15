// Phase-1 tail (docs/PHASE1_CONTRACTS.md §10, plan 5.5): "forget device". The admin forgets a
// paired phone: its next pull (and every other authenticated call) is `403 node_forgotten`,
// pairing again with the same key or the same node id is refused whatever the invite, a fresh
// identity with a new invite works, and `GET /api/admin/nodes` shows the contact report the
// device sent in `X-Lkup-Unsynced`.

import { generateKeyPair, ulid } from "@lkup/sync";
import { expect, test } from "@playwright/test";
import { EmulatedNode } from "./node.ts";
import { codeOf } from "./stand.ts";
import type { ErrorResponse, PairRequest } from "./types.ts";
import { comment, expectConverged, newWorkOrder, syncAll, useWorld } from "./world.ts";

const world = useWorld("s11");

test("(11) a forgotten phone is refused, cannot pair again with its key, a fresh one can; nodes list shows last_unsynced", async () => {
  const w = world();
  const wo = await newWorkOrder(w, w.manager);
  const phone = await w.admin.pairNodeFor(w.technician.person_id, {
    kind: "phone",
    label: "s11 phone",
  });
  expect(phone.get("work_order", wo)).toBeDefined();

  // One queued edit on the phone: the next pull reports `X-Lkup-Unsynced: 1`.
  await phone.write({ entity: "comment", kind: "append", payload: comment(phone, wo, "queued") });
  expect(phone.client.pendingOps()).toHaveLength(1);
  const pull = await phone.pullRaw(phone.client.confirmed_seq, phone.client.cursor);
  expect(pull.status).toBe(200);
  const before = await w.admin.nodes();
  expect(before.nodes.some((n) => n.kind === "server")).toBe(true);
  expect(before.nodes.find((n) => n.node_id === phone.node_id)).toMatchObject({
    person_id: w.technician.person_id,
    kind: "phone",
    label: "s11 phone",
    last_unsynced: 1,
    revoked_at: null,
    forgotten_at: null,
  });

  // Forget it: idempotent, and the answer names the moment.
  const forgotten = await w.admin.forgetNode(phone.node_id);
  expect(forgotten.node_id).toBe(phone.node_id);
  expect(typeof forgotten.forgotten_at).toBe("number");
  expect(await w.admin.forgetNode(phone.node_id)).toEqual(forgotten);

  // The phone's next pull, push and session call are all `403 node_forgotten`.
  const refusedPull = await phone.pullRaw(phone.client.confirmed_seq, phone.client.cursor);
  expect(refusedPull.status).toBe(403);
  expect(codeOf(refusedPull.body)).toBe("node_forgotten");
  const refusedPush = await phone.pushRaw(phone.client.pendingOps(), phone.client.epoch);
  expect(refusedPush.status).toBe(403);
  expect(codeOf(refusedPush.body)).toBe("node_forgotten");
  const refusedSession = await phone.sessionRaw();
  expect(refusedSession.status).toBe(403);
  expect(codeOf(refusedSession.body)).toBe("node_forgotten");

  // Pairing again with the same key is refused, with its old id or a new one; the invite survives.
  const code = await w.admin.createInvite(w.technician.person_id);
  const pairWith = (node_id: string, public_key: string) => {
    const body: PairRequest = { code, node: { node_id, public_key, kind: "phone" } };
    return w.stand.call<ErrorResponse>("POST", "/api/pair", { body });
  };
  const sameId = await pairWith(phone.node_id, phone.keys.publicKeyB64);
  expect(sameId.status).toBe(403);
  expect(codeOf(sameId.body)).toBe("node_forgotten");
  const sameKey = await pairWith(ulid(Date.now(), Math.random), phone.keys.publicKeyB64);
  expect(sameKey.status).toBe(403);
  expect(codeOf(sameKey.body)).toBe("node_forgotten");

  // A fresh identity (new key, new id) with that invite works and sees the work order.
  const fresh = await EmulatedNode.pair(w.stand, code, {
    kind: "phone",
    label: "s11 fresh phone",
    keys: await generateKeyPair(),
  });
  expect(fresh.person_id).toBe(w.technician.person_id);
  await fresh.syncOnce();
  expect(fresh.get("work_order", wo)).toBeDefined();

  // The registry shows the forgotten node as revoked and forgotten; the fresh one is clean.
  const after = await w.admin.nodes();
  expect(after.nodes.find((n) => n.node_id === phone.node_id)).toMatchObject({
    forgotten_at: forgotten.forgotten_at,
    last_unsynced: 1,
  });
  expect(after.nodes.find((n) => n.node_id === phone.node_id)?.revoked_at).not.toBeNull();
  expect(after.nodes.find((n) => n.node_id === fresh.node_id)).toMatchObject({
    person_id: w.technician.person_id,
    label: "s11 fresh phone",
    forgotten_at: null,
    revoked_at: null,
  });

  // The technician's other node and everybody else keep working; the queued comment never landed.
  await syncAll([...w.all, fresh]);
  await expectConverged([...w.all, fresh]);
  expect(
    fresh.client.replica.states().some((s) => s.entity === "comment" && s.fields.body === "queued"),
  ).toBe(false);
});
