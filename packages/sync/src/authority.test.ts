import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { Authority, AuthorityError } from "./authority.ts";
import { fillOpPayload } from "./client.ts";
import { signOp, verifyReceipt } from "./crypto.ts";
import { encodeHlc } from "./hlc.ts";
import { contentHash } from "./op.ts";
import { mulberry32 } from "./prng.ts";
import { entityKey } from "./state.ts";
import {
  authorityOptions,
  createTestNode,
  createWo as createWoKit,
  createWorld,
  enrol,
  ManualClock,
  SITE_1,
  SITE_2,
  type TestNode,
  type World,
} from "./testkit.ts";

const world = (seed = 1) => createWorld(seed);
async function createWo(
  w: World,
  by: TestNode,
  extra: Record<string, unknown> = {},
): Promise<{ id: string; op_id: string }> {
  const { id, op } = await createWoKit(w, by, extra);
  return { id, op_id: op.op_id };
}

const asset = (node: TestNode, extra: Record<string, unknown> = {}) =>
  node.op("asset", node.newId(), "create", { name: "press", site_id: SITE_1, ...extra });

const comment = (node: TestNode, workOrderId: string, body: string, retracts?: string) =>
  node.op("comment", node.newId(), retracts ? "retract" : "append", {
    entity: "work_order",
    entity_id: workOrderId,
    body,
    ...(retracts ? { retracts } : {}),
  });

describe("authority push", () => {
  it("accepts a valid create, numbers it densely and signs a verifiable receipt", async () => {
    const w = await world();
    const { id, op_id } = await createWo(w, w.manager);
    const receipt = w.authority.receiptOf(op_id);
    expect(receipt?.result).toEqual({
      status: "accepted",
      assigned: { number: "WO-1", _counter: { name: "work_order_number", value: 1 } },
    });
    expect(receipt?.server_seq).toBe(w.authority.seq_high);
    expect(receipt?.epoch_id).toBe(w.authority.epoch);
    expect(await verifyReceipt(receipt as never, w.authority.instanceKey.publicKey)).toBe(true);
    const state = w.authority.store.get("work_order", id);
    expect(state?.fields.number).toBe("WO-1");
    const logged = w.authority.log.at(-1)?.op;
    expect(logged && (await contentHash(logged))).toBe(receipt?.content_hash);
  });

  it("numbering is unique and dense per counter whatever the batching", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.integer({ min: 1, max: 4 }), { minLength: 1, maxLength: 8 }),
        fc.integer({ min: 1, max: 1000 }),
        async (batchSizes, seed) => {
          const w = await world(seed);
          const numbers: string[] = [];
          for (const size of batchSizes) {
            const ops = [];
            for (let i = 0; i < size; i++) {
              const by = i % 2 === 0 ? w.manager : w.technician;
              ops.push(
                await by.op("work_order", by.newId(), "create", { title: "x", site_id: SITE_1 }),
              );
            }
            // both nodes' ops in one push is not allowed (node_mismatch); push per node
            for (const by of [w.manager, w.technician]) {
              const res = await w.authority.push(
                ops.filter((o) => o.node_id === by.node_id),
                { node_id: by.node_id },
              );
              expect(res.rejected).toEqual([]);
              for (const r of res.receipts) numbers.push(String(r.result.assigned?.number));
            }
          }
          const total = batchSizes.reduce((a, b) => a + b, 0);
          const expected = Array.from({ length: total }, (_, i) => `WO-${i + 1}`);
          expect([...numbers].sort()).toEqual(expected.sort());
          expect(new Set(numbers).size).toBe(total);
        },
      ),
      { numRuns: 15 },
    );
  });

  it("is idempotent by op_id: a duplicate returns the original receipt and does not grow the log", async () => {
    const w = await world();
    const logged = w.authority.log.length;
    const op = await asset(w.manager);
    const first = await w.authority.push([op], { node_id: w.manager.node_id });
    const second = await w.authority.push([op], { node_id: w.manager.node_id });
    expect(second.receipts).toEqual(first.receipts);
    expect(second.accepted).toEqual([op.op_id]);
    expect(w.authority.log).toHaveLength(logged + 1);
    expect(w.authority.seq_high).toBe(logged + 1);
  });

  it("refuses a different op under a known op_id without logging it", async () => {
    const w = await world();
    const op = await asset(w.manager);
    await w.authority.push([op], { node_id: w.manager.node_id });
    const logged = w.authority.log.length;
    const forged = await asset(w.manager, { name: "lathe" });
    const res = await w.authority.push([{ ...forged, op_id: op.op_id }], {
      node_id: w.manager.node_id,
    });
    expect(res.rejected).toEqual([{ op_id: op.op_id, reason: "op_id_reused" }]);
    expect(res.receipts).toEqual([]);
    expect(w.authority.log).toHaveLength(logged);
  });

  it("rejects a bad signature, an unknown node and a revoked node without receipts", async () => {
    const w = await world();
    const logged = w.authority.log.length;
    const op = await asset(w.manager);
    const tampered = { ...op, payload: { ...op.payload, name: "drill" } };
    let res = await w.authority.push([tampered], { node_id: w.manager.node_id });
    expect(res.rejected).toEqual([{ op_id: op.op_id, reason: "bad_signature" }]);
    expect(w.authority.log).toHaveLength(logged);

    res = await w.authority.push([op], { node_id: w.technician.node_id });
    expect(res.rejected[0]?.reason).toBe("node_mismatch");
    res = await w.authority.push([op], { node_id: "nobody" });
    expect(res.rejected[0]?.reason).toBe("node_unknown");

    w.authority.revokeNode(w.manager.node_id);
    res = await w.authority.push([op], { node_id: w.manager.node_id });
    expect(res.rejected[0]?.reason).toBe("node_revoked");
    expect(res.receipts).toEqual([]);
    await expect(w.authority.pull(0, { node_id: w.manager.node_id })).rejects.toBeInstanceOf(
      AuthorityError,
    );
  });

  it("logs authentic-but-invalid ops with a rejection receipt: actor, hlc, schema_v", async () => {
    const w = await world();
    const logged = w.authority.log.length;
    const wrongActor = await asset(w.manager);
    w.authority.bindNode(w.manager.node_id, w.technician.actor.actor_id);
    let res = await w.authority.push([wrongActor], { node_id: w.manager.node_id });
    expect(res.rejected).toEqual([{ op_id: wrongActor.op_id, reason: "actor_mismatch" }]);
    expect(res.receipts[0]?.result).toEqual({ status: "rejected", reason: "actor_mismatch" });
    expect(res.receipts[0]?.server_seq).toBe(logged + 1);
    w.authority.bindNode(w.manager.node_id, w.manager.actor.actor_id);

    const ahead = new ManualClock(w.clock.now() + 2 * 60 * 60 * 1000);
    const driftNode = await createTestNode({ seed: 99, actor: w.manager.actor, clock: ahead });
    await enrol(w, driftNode);
    const drift = await asset(driftNode);
    res = await w.authority.push([drift], { node_id: driftNode.node_id });
    expect(res.rejected[0]?.reason).toBe("hlc_drift");

    const future = await w.manager.op(
      "asset",
      w.manager.newId(),
      "create",
      {
        name: "a",
        site_id: SITE_1,
      },
      2,
    );
    res = await w.authority.push([future], { node_id: w.manager.node_id });
    expect(res.rejected[0]?.reason).toBe("schema_v_unsupported");
    expect(w.authority.log).toHaveLength(logged + 3);
  });

  it("enforces the work order status machine from the current status only", async () => {
    const w = await world();
    const { id } = await createWo(w, w.manager);
    const start = await w.technician.op("work_order", id, "update", { status: "in_progress" });
    let res = await w.authority.push([start], { node_id: w.technician.node_id });
    expect(res.accepted).toEqual([start.op_id]);
    w.clock.advance(1000);
    // a stale transition from another node that also thought the WO was open
    const stale = await w.manager.op("work_order", id, "update", { status: "in_progress" });
    res = await w.authority.push([stale], { node_id: w.manager.node_id });
    expect(res.rejected).toEqual([
      { op_id: stale.op_id, reason: "transition in_progress -> in_progress is not allowed" },
    ]);
    const skip = await w.manager.op("work_order", id, "update", { status: "closed" });
    res = await w.authority.push([skip], { node_id: w.manager.node_id });
    expect(res.rejected[0]?.reason).toBe("transition in_progress -> closed is not allowed");
    for (const s of ["done", "closed", "open"]) {
      w.clock.advance(1000);
      const op = await w.manager.op("work_order", id, "update", { status: s });
      res = await w.authority.push([op], { node_id: w.manager.node_id });
      expect(res.accepted).toEqual([op.op_id]);
    }
    expect(w.authority.store.get("work_order", id)?.fields.status).toBe("open");
  });

  it("rejects a status write whose stamp is behind the current value (stale_write)", async () => {
    const w = await world();
    w.clock.advance(5000);
    const { id } = await createWo(w, w.manager);
    // A node whose clock is a few seconds behind and that never pulled the create: its HLC is
    // older than the create's stamp, so LWW would ignore the write. The authority says so.
    const behind = new ManualClock(w.clock.now() - 4000);
    const late = await createTestNode({ seed: 77, actor: w.technician.actor, clock: behind });
    await enrol(w, late);
    const op = await late.op("work_order", id, "update", {
      status: "in_progress",
      priority: "high",
    });
    const res = await w.authority.push([op], { node_id: late.node_id });
    expect(res.rejected).toEqual([{ op_id: op.op_id, reason: "stale_write: status" }]);
    // a non-guarded field with an old stamp is accepted and simply loses LWW
    const old = await late.op("work_order", id, "update", { title: "older title" });
    const res2 = await w.authority.push([old], { node_id: late.node_id });
    expect(res2.accepted).toEqual([old.op_id]);
    expect(w.authority.store.get("work_order", id)?.fields.title).toBe("pump");
  });

  it("applies the payload schema, write permissions and generic invariants", async () => {
    const w = await world();
    const other = await w.operator.op("work_order", w.operator.newId(), "create", {
      title: "x",
      site_id: SITE_1,
    });
    let res = await w.authority.push([other], { node_id: w.operator.node_id });
    expect(res.rejected[0]?.reason).toBe("operator may not create work orders (use a request)");

    const { id: s2 } = await createWo(w, w.manager, { site_id: SITE_2 });
    const edit = await w.technician.op("work_order", s2, "update", { priority: "low" });
    res = await w.authority.push([edit], { node_id: w.technician.node_id });
    expect(res.rejected[0]?.reason).toBe("work_order row is outside the actor's sites");

    const { id } = await createWo(w, w.manager);
    const again = await w.manager.op("work_order", id, "create", { title: "dup", site_id: SITE_1 });
    const ghost = await w.manager.op("work_order", w.manager.newId(), "update", { title: "g" });
    const badField = await w.manager.op("work_order", id, "update", { colour: "red" });
    const badValue = await w.manager.op("work_order", id, "update", { priority: 3 });
    const proto = await w.manager.op("work_order", id, "update", {
      title: "ok",
      ["__proto__"]: { polluted: true },
    });
    const wrongKind = await w.manager.op("work_order", id, "append", { body: "x" });
    res = await w.authority.push([again, ghost, badField, badValue, proto, wrongKind], {
      node_id: w.manager.node_id,
    });
    expect(res.rejected.map((r) => r.reason)).toEqual([
      "already_exists",
      "not_found",
      "field_not_allowed: colour",
      expect.stringMatching(/^invalid update payload for work_order at priority: /),
      "payload_key_forbidden",
      "kind_mismatch",
    ]);

    const c1 = await comment(w.manager, id, "hi");
    const retractMissing = await comment(w.manager, id, "x", w.manager.newId());
    const retract = await comment(w.manager, id, "hi", c1.entity_id);
    const retractTwice = await comment(w.manager, id, "hi", c1.entity_id);
    res = await w.authority.push([c1, retractMissing, retract, retractTwice], {
      node_id: w.manager.node_id,
    });
    expect(res.accepted).toEqual([c1.op_id, retract.op_id]);
    expect(res.rejected.map((r) => r.reason)).toEqual([
      "retract_target_not_found",
      "already_retracted",
    ]);
  });
});

describe("concurrent calls (the server handles requests in parallel)", () => {
  /** A commit hook with the server's `UNIQUE(epoch_id, server_seq)` and a dense sequence. */
  function uniqueSeqHook() {
    const seen = new Set<string>();
    let last = 0;
    return {
      seen,
      hooks: {
        commit(entry: { op: { epoch_id: string; server_seq: number } }, apply: () => void) {
          const key = `${entry.op.epoch_id}/${entry.op.server_seq}`;
          if (seen.has(key)) throw new Error(`UNIQUE constraint failed: ops ${key}`);
          if (entry.op.server_seq !== last + 1) {
            throw new Error(`gap: expected ${last + 1}, got ${entry.op.server_seq}`);
          }
          seen.add(key);
          last = entry.op.server_seq;
          apply();
        },
      },
    };
  }

  it("parallel pushes from several nodes commit one at a time: dense seqs, unique numbers", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.tuple(fc.integer({ min: 0, max: 2 }), fc.integer({ min: 1, max: 3 })), {
          minLength: 2,
          maxLength: 8,
        }),
        fc.integer({ min: 1, max: 1000 }),
        async (batches, seed) => {
          const hook = uniqueSeqHook();
          const w = await createWorld(seed, { hooks: hook.hooks });
          const base = w.authority.seq_high;
          const writers = [w.manager, w.technician, w.manager];
          const calls: Array<Promise<Awaited<ReturnType<Authority["push"]>>>> = [];
          let total = 0;
          for (const [who, size] of batches) {
            const by = writers[who] ?? w.manager;
            const ops = [];
            for (let i = 0; i < size; i++) {
              ops.push(
                await by.op("work_order", by.newId(), "create", { title: "x", site_id: SITE_1 }),
              );
            }
            total += size;
            // not awaited: every push is in flight at once, like parallel HTTP requests
            calls.push(w.authority.push(ops, { node_id: by.node_id }));
          }
          const results = await Promise.all(calls);
          const numbers = results.flatMap((r) =>
            r.receipts.map((x) => String(x.result.assigned?.number)),
          );
          expect(results.flatMap((r) => r.rejected)).toEqual([]);
          expect(new Set(numbers).size).toBe(total);
          expect(w.authority.seq_high).toBe(base + total);
          expect(w.authority.log.map((e) => e.op.server_seq)).toEqual(
            Array.from({ length: base + total }, (_, i) => i + 1),
          );
        },
      ),
      { numRuns: 20 },
    );
  });

  it("the same op pushed twice in parallel is logged once and both calls get its receipt", async () => {
    const hook = uniqueSeqHook();
    const w = await createWorld(5, { hooks: hook.hooks });
    const base = w.authority.seq_high;
    const op = await asset(w.manager);
    const ctx = { node_id: w.manager.node_id };
    const [a, b] = await Promise.all([w.authority.push([op], ctx), w.authority.push([op], ctx)]);
    expect(a.receipts[0]).toEqual(b.receipts[0]);
    expect(w.authority.seq_high).toBe(base + 1);
  });

  it("a status change racing another one is judged against the committed state", async () => {
    const hook = uniqueSeqHook();
    const w = await createWorld(6, { hooks: hook.hooks });
    const { id } = await createWo(w, w.manager);
    // two writers move the same open work order at once; one wins, the other sees its result
    const start = await w.technician.op("work_order", id, "update", { status: "in_progress" });
    const hold = await w.manager.op("work_order", id, "update", {
      status: "on_hold",
      hold_reason: "parts",
    });
    const [r1, r2] = await Promise.all([
      w.authority.push([start], { node_id: w.technician.node_id }),
      w.authority.push([hold], { node_id: w.manager.node_id }),
    ]);
    expect(r1.accepted).toEqual([start.op_id]);
    // the manager's stamp is later, so LWW takes it; what matters is that both were validated in
    // turn and logged under distinct seqs
    expect(r1.receipts[0]?.server_seq).not.toBe(r2.receipts[0]?.server_seq);
    expect(w.authority.store.get("work_order", id)?.fields.status).toBe(
      r2.accepted.length === 1 ? "on_hold" : "in_progress",
    );
  });

  it("recover and push running at the same time do not interleave", async () => {
    const hook = uniqueSeqHook();
    const w = await createWorld(7, { hooks: hook.hooks });
    const base = w.authority.seq_high;
    const unsent = await asset(w.manager);
    const other = await w.technician.op("work_order", w.technician.newId(), "create", {
      title: "x",
      site_id: SITE_1,
    });
    const [report, pushed] = await Promise.all([
      w.authority.recover({ node_id: w.manager.node_id, held: [], outbox: [unsent] }),
      w.authority.push([other], { node_id: w.technician.node_id }),
    ]);
    expect(report.revalidated.accepted).toBe(1);
    expect(pushed.accepted).toEqual([other.op_id]);
    expect(w.authority.seq_high).toBe(base + 2);
  });
});

describe("authority pull and bootstrap filter by the node's read predicate", () => {
  const woOrComment = (s: { entity: string }) =>
    s.entity === "work_order" || s.entity === "comment";

  it("an operator never receives another person's work order, via pull or bootstrap", async () => {
    const w = await world();
    const mine = await createWo(w, w.manager, { assignee_id: w.operator.actor.actor_id });
    const theirs = await createWo(w, w.manager, { assignee_id: w.technician.actor.actor_id });
    const onTheirs = await comment(w.manager, theirs.id, "secret");
    const onMine = await comment(w.manager, mine.id, "reply");
    await w.authority.push([onTheirs, onMine], { node_id: w.manager.node_id });
    const own = await comment(w.operator, mine.id, "thanks");
    await w.authority.push([own], { node_id: w.operator.node_id });

    const boot = await w.authority.bootstrap({ node_id: w.operator.node_id });
    expect(
      boot.states
        .filter(woOrComment)
        .map((s) => s.entity_id)
        .sort(),
    ).toEqual([mine.id, onMine.entity_id, own.entity_id].sort());
    expect(boot.receipts.map((r) => r.op_id)).toEqual([own.op_id]);

    const pull = await w.authority.pull(0, { node_id: w.operator.node_id });
    expect(pull.ops.filter(woOrComment).map((o) => o.entity_id)).toEqual([
      mine.id,
      onMine.entity_id,
      own.entity_id,
    ]);
    expect(pull.receipts.map((r) => r.op_id)).toContain(onMine.op_id);
    expect(pull.receipts.map((r) => r.op_id)).not.toContain(onTheirs.op_id);
    expect(pull.forget).toEqual([]);
    expect(pull.resend).toEqual([]);

    const tech = await w.authority.pull(0, { node_id: w.technician.node_id });
    expect(tech.ops.filter(woOrComment)).toHaveLength(5);
    const s2 = await createWo(w, w.manager, { site_id: SITE_2 });
    const tech2 = await w.authority.pull(tech.seq_high, { node_id: w.technician.node_id });
    expect(tech2.ops).toEqual([]);
    const mgr = await w.authority.pull(tech.seq_high, { node_id: w.manager.node_id });
    expect(mgr.ops.map((o) => o.entity_id)).toEqual([s2.id]);
  });

  it("sends forget when a record stops being visible and resend when it becomes visible again", async () => {
    const w = await world();
    const { id } = await createWo(w, w.manager);
    let pull = await w.authority.pull(0, { node_id: w.operator.node_id });
    expect(pull.ops.filter(woOrComment)).toEqual([]);
    const since = pull.seq_high;

    const assign = await w.manager.op("work_order", id, "update", {
      assignee_id: w.operator.actor.actor_id,
    });
    await w.authority.push([assign], { node_id: w.manager.node_id });
    pull = await w.authority.pull(since, { node_id: w.operator.node_id }, pull.cursor);
    // history predates `since`: the record arrives whole, not as the one op in range
    expect(pull.ops).toEqual([]);
    expect(pull.resend.map((s) => s.entity_id)).toEqual([id]);
    expect(pull.resend[0]?.fields.assignee_id).toBe(w.operator.actor.actor_id);
    expect(pull.resend[0]?.fields.number).toBe("WO-1");

    const unassign = await w.manager.op("work_order", id, "update", { assignee_id: null });
    await w.authority.push([unassign], { node_id: w.manager.node_id });
    pull = await w.authority.pull(pull.seq_high, { node_id: w.operator.node_id }, pull.cursor);
    expect(pull.forget).toEqual([{ entity: "work_order", entity_id: id }]);
    expect(pull.ops).toEqual([]);

    // visibility can also change without any op on the record: the person's sites change
    // (the server derives them from memberships; a test may set them directly)
    const s2 = await createWo(w, w.manager, { site_id: SITE_2 });
    let tp = await w.authority.pull(0, { node_id: w.technician.node_id });
    expect(tp.ops.map((o) => o.entity_id)).not.toContain(s2.id);
    w.authority.setActor({ ...w.technician.actor, site_ids: [SITE_1, SITE_2] });
    tp = await w.authority.pull(tp.seq_high, { node_id: w.technician.node_id }, tp.cursor);
    expect(tp.resend.map((s) => s.entity_id)).toContain(s2.id);
    w.authority.setActor({ ...w.technician.actor, site_ids: [SITE_2] });
    tp = await w.authority.pull(tp.seq_high, { node_id: w.technician.node_id }, tp.cursor);
    expect(tp.forget.map((f) => entityKey(f.entity, f.entity_id))).toContain(
      entityKey("work_order", id),
    );
  });

  it("computes forget/resend against the cursor the client echoes, so a lost response is repeated", async () => {
    const w = await world();
    const { id } = await createWo(w, w.manager);
    const first = await w.authority.pull(0, { node_id: w.operator.node_id });
    const assign = await w.manager.op("work_order", id, "update", {
      assignee_id: w.operator.actor.actor_id,
    });
    await w.authority.push([assign], { node_id: w.manager.node_id });
    // this response is lost on the wire: the client never sees the resend
    const lost = await w.authority.pull(
      first.seq_high,
      { node_id: w.operator.node_id },
      first.cursor,
    );
    expect(lost.resend.map((s) => s.entity_id)).toEqual([id]);
    // the client retries with the cursor it actually holds and gets the resend again
    const retry = await w.authority.pull(
      first.seq_high,
      { node_id: w.operator.node_id },
      first.cursor,
    );
    expect(retry.resend.map((s) => s.entity_id)).toEqual([id]);
    expect(retry.base_cursor).toBe(first.cursor);
    expect(retry.cursor).toBeGreaterThan(lost.cursor);
    // a cursor the server no longer knows means: bootstrap again
    await expect(
      w.authority.pull(0, { node_id: w.operator.node_id }, 999_999),
    ).rejects.toMatchObject({ code: "cursor_unknown" });
  });

  it("a node gets receipts for its own rejected ops even though they are never sent as ops", async () => {
    const w = await world();
    const { id } = await createWo(w, w.manager);
    const since = w.authority.seq_high;
    const bad = await w.technician.op("work_order", id, "update", { status: "closed" });
    await w.authority.push([bad], { node_id: w.technician.node_id });
    const pull = await w.authority.pull(since, { node_id: w.technician.node_id });
    expect(pull.ops).toEqual([]);
    expect(pull.receipts.map((r) => [r.op_id, r.result.status])).toEqual([[bad.op_id, "rejected"]]);
    const other = await w.authority.pull(since, { node_id: w.manager.node_id });
    expect(other.receipts).toEqual([]);
  });

  it("rejects a malformed HLC string", async () => {
    const w = await world();
    const op = await asset(w.manager);
    const broken = {
      ...op,
      hlc: encodeHlc({ physical: 1, counter: 0, node_id: w.manager.node_id }).slice(1),
    };
    // re-sign so the signature is valid and only the HLC is at fault
    const signed = await signOp(broken, w.manager.keys.privateKey);
    const res = await w.authority.push([signed], { node_id: w.manager.node_id });
    expect(res.rejected[0]?.reason).toBe("hlc_invalid");
  });
});

describe("commit hook and loadLog (server persistence contract, plan 5.2)", () => {
  /** A rebuilt authority with the same key and chain, every node registered, actors set. */
  async function rebuildFrom(w: World, seed: number, epochs = w.authority.epochs) {
    const rebuilt = new Authority(
      authorityOptions({
        instanceKey: w.authority.instanceKey,
        clock: w.clock,
        random: mulberry32(seed).next,
        epochs,
      }),
    );
    for (const n of [w.system, ...w.nodes]) {
      await rebuilt.registerNode({
        node_id: n.node_id,
        actor_id: n.actor.actor_id,
        public_key: n.keys.publicKeyB64,
        revoked: false,
      });
      rebuilt.setActor(n.actor);
    }
    return rebuilt;
  }

  it("calls the commit hook once per logged op with the entry and applies inside it", async () => {
    const seen: Array<{ seq: number; status: string; appliedBefore: boolean }> = [];
    let authority: Authority | undefined;
    const w = await createWorld(3, {
      hooks: {
        commit(entry, apply) {
          const stateBefore = authority?.store.get(entry.op.entity, entry.op.entity_id);
          apply();
          seen.push({
            seq: entry.op.server_seq,
            status: entry.op.result.status,
            appliedBefore: stateBefore !== undefined,
          });
          expect(authority?.seq_high ?? entry.op.server_seq).toBe(entry.op.server_seq);
        },
      },
    });
    authority = w.authority;
    const base = w.authority.seq_high;
    expect(seen).toHaveLength(base);
    seen.length = 0;
    const { id } = await createWo(w, w.manager);
    const bad = await w.technician.op("work_order", id, "update", { status: "closed" });
    await w.authority.push([bad], { node_id: w.technician.node_id });
    expect(seen).toEqual([
      { seq: base + 1, status: "accepted", appliedBefore: false },
      { seq: base + 2, status: "rejected", appliedBefore: true },
    ]);
    expect(w.authority.log.length).toBe(base + 2);
  });

  it("a throwing commit hook leaves the log and state untouched and surfaces the error", async () => {
    let fail = false;
    const w = await createWorld(4, {
      hooks: {
        commit(_entry, apply) {
          if (fail) throw new Error("disk full");
          apply();
        },
      },
    });
    await createWo(w, w.manager);
    const before = w.authority.seq_high;
    fail = true;
    const id = w.manager.newId();
    const op = await w.manager.op("work_order", id, "create", {
      title: "second",
      status: "open",
      site_id: SITE_1,
    });
    await expect(w.authority.push([op], { node_id: w.manager.node_id })).rejects.toThrow(
      "disk full",
    );
    expect(w.authority.seq_high).toBe(before);
    expect(w.authority.log.length).toBe(before);
    expect(w.authority.receiptOf(op.op_id)).toBeUndefined();
    expect(w.authority.store.get("work_order", id)).toBeUndefined();
  });

  it("a hook that forgets to apply is an error, and applying twice is too", async () => {
    // The stand's seed ops go through the hook too, so a broken hook fails the world itself.
    await expect(createWorld(5, { hooks: { commit() {} } })).rejects.toThrow(/without applying/);
    await expect(
      createWorld(6, {
        hooks: {
          commit(_e, apply) {
            apply();
            apply();
          },
        },
      }),
    ).rejects.toThrow(/twice/);
  });

  it("onAccepted runs right after the commit hook with no await between, for accepted ops only, never in loadLog (contracts §116.2)", async () => {
    // The server's log follower marks an op loud inside `onAccepted` and reads `seq_high` in a pass
    // on a later task: that is sound only while nothing can run between the commit hook and the
    // hook, so a pass never sees a new entry that `onAccepted` has not yet marked. A microtask
    // queued by the commit hook is the earliest thing that could slip in between.
    const trace: string[] = [];
    const w = await createWorld(10, {
      hooks: {
        commit(entry, apply) {
          apply();
          trace.push(`commit ${entry.op.server_seq} ${entry.op.result.status}`);
          queueMicrotask(() => trace.push(`microtask ${entry.op.server_seq}`));
        },
        onAccepted(op, authority) {
          const last = authority.log.at(-1)?.op.server_seq;
          const state = authority.store.get(op.entity, op.entity_id) !== undefined;
          trace.push(
            `accepted ${op.server_seq} high=${authority.seq_high} last=${last} state=${state}`,
          );
        },
      },
    });
    trace.length = 0;
    const base = w.authority.seq_high;
    const { id } = await createWo(w, w.manager);
    const bad = await w.technician.op("work_order", id, "update", { status: "closed" });
    await w.authority.push([bad], { node_id: w.technician.node_id });
    const n = base + 1;
    expect(trace).toEqual([
      `commit ${n} accepted`,
      `accepted ${n} high=${n} last=${n} state=true`,
      `microtask ${n}`,
      // a rejected entry is committed and logged, and nothing is announced
      `commit ${n + 1} rejected`,
      `microtask ${n + 1}`,
    ]);

    // A rebuild from the durable log runs no hook: its entries were announced when committed.
    const announced: number[] = [];
    const rebuilt = new Authority(
      authorityOptions({
        instanceKey: w.authority.instanceKey,
        clock: w.clock,
        random: mulberry32(10).next,
        epochs: w.authority.epochs,
        hooks: { onAccepted: (op) => announced.push(op.server_seq) },
      }),
    );
    await rebuilt.loadLog(w.authority.log.map((e) => e.op));
    expect(rebuilt.seq_high).toBe(n + 1);
    expect(announced).toEqual([]);
  });

  it("loadLog rebuilds state, receipts, idempotency, counters and cursors from the ops alone", async () => {
    const w = await createWorld(7);
    const { id } = await createWo(w, w.manager);
    await createWo(w, w.technician);
    const bad = await w.technician.op("work_order", id, "update", { status: "closed" });
    await w.authority.push([bad], { node_id: w.technician.node_id });
    const good = await w.technician.op("work_order", id, "update", { status: "in_progress" });
    await w.authority.push([good], { node_id: w.technician.node_id });
    const original = w.authority;

    const rebuilt = await rebuildFrom(w, 7);
    const { loaded } = await rebuilt.loadLog(original.log.map((e) => e.op));
    expect(loaded).toBe(original.log.length);
    expect(rebuilt.seq_high).toBe(original.seq_high);
    expect(rebuilt.epoch).toBe(original.epoch);
    expect(rebuilt.store.snapshot()).toEqual(original.store.snapshot());
    // Ed25519 is deterministic: re-signed receipts are byte-identical to the originals.
    expect(rebuilt.log.map((e) => e.receipt)).toEqual(original.log.map((e) => e.receipt));
    // Idempotent retry after a restart returns the original receipt.
    const again = await rebuilt.push([good], { node_id: w.technician.node_id });
    expect(again.receipts[0]).toEqual(original.receiptOf(good.op_id));
    expect(rebuilt.seq_high).toBe(original.seq_high);
    // Counters continue where the log left them.
    const third = await w.manager.op("work_order", w.manager.newId(), "create", {
      title: "third",
      status: "open",
      site_id: SITE_1,
    });
    const next = await rebuilt.push([third], { node_id: w.manager.node_id });
    expect(next.receipts[0]?.result.assigned?.number).toBe("WO-3");
    // firstSeq is rebuilt: a pull past the record's creation resends nothing.
    const boot = await rebuilt.bootstrap({ node_id: w.manager.node_id });
    const pull = await rebuilt.pull(boot.seq_high, { node_id: w.manager.node_id }, boot.cursor);
    expect(pull.ops).toEqual([]);
    expect(pull.resend).toEqual([]);
  });

  it("loadLog keeps older epochs for idempotency and refuses gaps and unknown epochs", async () => {
    const w = await createWorld(8);
    const { op } = await createWoKit(w, w.manager);
    const oldEpoch = w.authority.epoch;
    const newEpoch = {
      id: "01ARZ3NDEKTSV4RRFFQ69G5FAZ",
      restored_from_epoch: oldEpoch,
      restored_seq: w.authority.seq_high,
    };
    const rebuilt = await rebuildFrom(w, 8, [...w.authority.epochs, newEpoch]);
    await rebuilt.loadLog(w.authority.log.map((e) => e.op));
    expect(rebuilt.epoch).toBe(newEpoch.id);
    expect(rebuilt.seq_high).toBe(0);
    expect(rebuilt.log).toEqual([]);
    expect(rebuilt.store.snapshot()).toEqual(w.authority.store.snapshot());
    const dup = await rebuilt.push([op], { node_id: w.manager.node_id });
    expect(dup.receipts[0]?.epoch_id).toBe(oldEpoch);

    const gapped = await rebuildFrom(w, 9);
    const entry = w.authority.log[0]?.op as never as { server_seq: number };
    await expect(gapped.loadLog([{ ...entry, server_seq: 2 } as never])).rejects.toThrow(/gap/);
    await expect(gapped.loadLog([{ ...entry, epoch_id: "nope" } as never])).rejects.toThrow(
      /unknown epoch/,
    );
  });
});

describe("contracts §90: a station node acts only through the nodeActor hook", () => {
  /** A world with a station node bound to the technician and a set of people "signed in" on it. */
  async function stationWorld() {
    const live = new Set<string>();
    let stationId = "";
    const w = await createWorld(7, {
      hooks: {
        nodeActor: (node, actorId) => {
          if (node.node_id !== stationId) return undefined;
          if (!live.has(actorId)) return "station_session_required";
          const a = w.authority.getActor(actorId);
          if (!a?.site_ids.includes(SITE_1)) return "station_not_member";
          return { actor_id: actorId, role: a.role, site_ids: [SITE_1] };
        },
      },
    });
    const station = await createTestNode({ seed: 99, actor: w.technician.actor, clock: w.clock });
    stationId = station.node_id;
    await w.authority.registerNode({
      node_id: station.node_id,
      actor_id: w.technician.actor.actor_id,
      public_key: station.keys.publicKeyB64,
      revoked: false,
    });
    /** A work order create signed by the station's key for `actorId`. */
    const woAs = async (actorId: string, siteId = SITE_1) => {
      const id = station.newId();
      const now = w.clock.now();
      const op = await signOp(
        {
          op_id: station.newId(),
          hlc: station.hlc.send(),
          node_id: station.node_id,
          actor_id: actorId,
          entity: "work_order",
          entity_id: id,
          kind: "create",
          payload: fillOpPayload(
            "create",
            { title: "pump", status: "open", site_id: siteId },
            actorId,
            now,
          ),
          schema_v: 1,
        },
        station.keys.privateKey,
      );
      w.clock.advance(1000);
      return op;
    };
    return { w, live, station, woAs };
  }

  it("refuses with a receipt while nobody has a live session, accepts once the person has", async () => {
    const { w, live, station, woAs } = await stationWorld();
    const tech = w.technician.actor.actor_id;
    const early = await woAs(tech);
    const refused = await w.authority.push([early], { node_id: station.node_id });
    expect(refused.rejected).toEqual([{ op_id: early.op_id, reason: "station_session_required" }]);
    expect(w.authority.receiptOf(early.op_id)?.result.reason).toBe("station_session_required");

    live.add(tech);
    const later = await woAs(tech);
    const ok = await w.authority.push([later], { node_id: station.node_id });
    expect(ok.accepted).toEqual([later.op_id]);
  });

  it("another person than the bound one is no actor_mismatch on a station, only the hook decides", async () => {
    const { w, live, station, woAs } = await stationWorld();
    // the station is bound to the technician; the manager signed in on it acts as themself
    const mgr = w.manager.actor.actor_id;
    live.add(mgr);
    const mine = await woAs(mgr);
    const res = await w.authority.push([mine], { node_id: station.node_id });
    expect(res.accepted).toEqual([mine.op_id]);
    // the default rule still holds for an ordinary node
    const forged = await signOp(
      {
        ...(await w.operator.op("asset", w.operator.newId(), "create", {
          name: "x",
          site_id: SITE_1,
        })),
        actor_id: tech(w),
      },
      w.operator.keys.privateKey,
    );
    const refused = await w.authority.push([forged], { node_id: w.operator.node_id });
    expect(refused.rejected[0]?.reason).toBe("actor_mismatch");
  });

  it("the scoped actor of the hook is what the write check sees: another site is refused", async () => {
    const { w, live, station, woAs } = await stationWorld();
    const mgr = w.manager.actor.actor_id;
    live.add(mgr);
    const elsewhere = await woAs(mgr, SITE_2);
    const res = await w.authority.push([elsewhere], { node_id: station.node_id });
    expect(res.accepted).toEqual([]);
    expect(res.rejected[0]?.reason).not.toBe("station_session_required");
    const here = await woAs(mgr, SITE_1);
    expect((await w.authority.push([here], { node_id: station.node_id })).accepted).toEqual([
      here.op_id,
    ]);
  });

  it("pull and bootstrap of a station without a live session throw the hook's reason", async () => {
    const { w, live, station } = await stationWorld();
    await expect(w.authority.pull(0, { node_id: station.node_id })).rejects.toThrow(
      new AuthorityError("station_session_required"),
    );
    await expect(w.authority.bootstrap({ node_id: station.node_id })).rejects.toBeInstanceOf(
      AuthorityError,
    );
    live.add(w.technician.actor.actor_id);
    await expect(w.authority.pull(0, { node_id: station.node_id })).resolves.toBeTruthy();
  });
});

function tech(w: World): string {
  return w.technician.actor.actor_id;
}
