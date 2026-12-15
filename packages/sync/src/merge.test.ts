import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { encodeHlc } from "./hlc.ts";
import { CONFLICT_WINDOW_MS, EntityStore } from "./merge.ts";
import type { AcceptedOp, Op, OpKind, Payload } from "./op.ts";
import { mulberry32 } from "./prng.ts";
import { schemaRegistry } from "./schema/index.ts";
import { ulid } from "./ulid.ts";

const rng = mulberry32(3);
const NODES = [ulid(1, rng.next), ulid(2, rng.next), ulid(3, rng.next)];
const ACTOR = ulid(9, rng.next);
const WO_IDS = [ulid(100, rng.next), ulid(101, rng.next)];
const COMMENT_IDS = Array.from({ length: 6 }, (_, i) => ulid(200 + i, rng.next));
const rowId = (i: number): string => ulid(200 + i, mulberry32(200 + i).next);

function hlcAt(physical: number, counter: number, node: number): string {
  const nodeId = NODES[node % NODES.length];
  if (!nodeId) throw new Error("node");
  return encodeHlc({ physical, counter, node_id: nodeId });
}

function mkOp(
  idx: number,
  entity: string,
  entityId: string,
  kind: OpKind,
  payload: Payload,
  hlc: string,
): Op {
  return {
    op_id: ulid(idx + 1, mulberry32(idx + 1).next),
    hlc,
    node_id: NODES[idx % NODES.length] ?? NODES[0] ?? "",
    actor_id: ACTOR,
    entity,
    entity_id: entityId,
    kind,
    payload,
    schema_v: 1,
    sig: "test",
  };
}

/** A random but self-consistent set of ops over two work orders and a handful of comments. */
const arbOpSet: fc.Arbitrary<Op[]> = fc
  .array(
    fc.record({
      target: fc.integer({ min: 0, max: 1 }),
      kind: fc.constantFrom<"create" | "update" | "delete" | "append" | "retract">(
        "create",
        "update",
        "update",
        "update",
        "delete",
        "append",
        "append",
        "retract",
      ),
      physical: fc.integer({ min: 1_000_000, max: 1_000_000 + 3 * CONFLICT_WINDOW_MS }),
      counter: fc.integer({ min: 0, max: 3 }),
      node: fc.integer({ min: 0, max: 2 }),
      title: fc.constantFrom("pump", "belt", "motor", "valve"),
      priority: fc.constantFrom("low", "medium", "high", "critical"),
      comment: fc.integer({ min: 0, max: 30 }),
    }),
    { minLength: 1, maxLength: 24 },
  )
  .map((items) =>
    items.map((it, idx) => {
      const woId = WO_IDS[it.target] ?? "";
      const hlc = hlcAt(it.physical, it.counter, it.node);
      switch (it.kind) {
        case "create":
          return mkOp(idx, "work_order", woId, "create", { title: it.title, status: "open" }, hlc);
        case "update":
          return mkOp(
            idx,
            "work_order",
            woId,
            "update",
            { title: it.title, priority: it.priority },
            hlc,
          );
        case "delete":
          return mkOp(idx, "work_order", woId, "delete", {}, hlc);
        case "append":
          // Row ids are unique per op, as the authority guarantees for accepted ops.
          return mkOp(
            idx,
            "comment",
            rowId(idx),
            "append",
            { entity: "work_order", entity_id: woId, body: it.title },
            hlc,
          );
        case "retract":
          // Target: the row of some other item (may be a non-append, i.e. a row that never exists).
          return mkOp(
            idx,
            "comment",
            rowId(idx),
            "retract",
            {
              entity: "work_order",
              entity_id: woId,
              body: "typo",
              retracts: rowId(it.comment % items.length),
            },
            hlc,
          );
        default:
          throw new Error("unreachable");
      }
    }),
  );

const arbPermutation = (n: number) =>
  fc.shuffledSubarray(
    Array.from({ length: n }, (_, i) => i),
    { minLength: n, maxLength: n },
  );

function applyAll(ops: Op[], order: number[], duplicateEvery: number): EntityStore {
  const store = new EntityStore(schemaRegistry());
  order.forEach((i, pos) => {
    const op = ops[i];
    if (!op) throw new Error("order");
    store.apply(op);
    if (duplicateEvery > 0 && pos % duplicateEvery === 0) store.apply(op);
  });
  return store;
}

describe("merge is order-independent", () => {
  it("any permutation with duplicates yields the same state (commutative, associative, idempotent)", () => {
    fc.assert(
      fc.property(
        arbOpSet.chain((ops) =>
          fc.tuple(
            fc.constant(ops),
            arbPermutation(ops.length),
            arbPermutation(ops.length),
            fc.integer({ min: 0, max: 3 }),
          ),
        ),
        ([ops, orderA, orderB, dup]) => {
          const a = applyAll(ops, orderA, 0);
          const b = applyAll(ops, orderB, dup);
          expect(b.snapshot()).toEqual(a.snapshot());
          // Associativity: applying a prefix then the rest through a clone equals the whole.
          const cut = Math.floor(orderA.length / 2);
          const partial = applyAll(ops, orderA.slice(0, cut), 0).clone();
          for (const i of orderA.slice(cut)) {
            const op = ops[i];
            if (op) partial.apply(op);
          }
          expect(partial.snapshot()).toEqual(a.snapshot());
        },
      ),
      { numRuns: 300 },
    );
  });
});

describe("merge rules", () => {
  const woId = WO_IDS[0] ?? "";

  it("create seeds clocks; update wins per field by HLC then op_id", () => {
    const store = new EntityStore(schemaRegistry());
    const create = mkOp(
      1,
      "work_order",
      woId,
      "create",
      { title: "pump", status: "open" },
      hlcAt(1000, 0, 0),
    );
    const early = mkOp(2, "work_order", woId, "update", { title: "belt" }, hlcAt(900, 0, 1));
    const late = mkOp(3, "work_order", woId, "update", { priority: "low" }, hlcAt(2000, 0, 2));
    store.apply(create);
    const s1 = store.get("work_order", woId);
    expect(s1?.cls === "editable" && s1._clocks.title?.op_id).toBe(create.op_id);
    store.apply(early); // older than the create: loses on `title`
    store.apply(late);
    const s = store.get("work_order", woId);
    expect(s?.fields).toEqual({ title: "pump", status: "open", priority: "low" });
    expect(s?.cls === "editable" && s._clocks.priority?.op_id).toBe(late.op_id);
    // same HLC, different op_id: the larger op_id wins
    const tieA = {
      ...mkOp(4, "work_order", woId, "update", { title: "A" }, hlcAt(3000, 0, 0)),
      op_id: "0000000000000000000000000A",
    };
    const tieB = { ...tieA, op_id: "0000000000000000000000000B", payload: { title: "B" } };
    store.apply(tieB);
    store.apply(tieA);
    expect(store.get("work_order", woId)?.fields.title).toBe("B");
  });

  it("applying the same op_id twice is a no-op", () => {
    const store = new EntityStore(schemaRegistry());
    const op = mkOp(1, "work_order", woId, "create", { title: "pump" }, hlcAt(1000, 0, 0));
    expect(store.apply(op)).toEqual({ applied: true });
    expect(store.apply(op)).toEqual({ applied: false, reason: "duplicate" });
    expect(store.apply({ ...op, kind: "append" })).toEqual({ applied: false, reason: "duplicate" });
  });

  it("delete is LWW on deleted_at/deleted_by and can be undone by a later update", () => {
    const store = new EntityStore(schemaRegistry());
    store.apply(mkOp(1, "work_order", woId, "create", { title: "pump" }, hlcAt(1000, 0, 0)));
    store.apply(mkOp(2, "work_order", woId, "delete", {}, hlcAt(2000, 0, 0)));
    let s = store.get("work_order", woId);
    expect(s?.fields.deleted_at).toBe(2000);
    expect(s?.fields.deleted_by).toBe(ACTOR);
    store.apply(mkOp(3, "work_order", woId, "update", { deleted_at: null }, hlcAt(3000, 0, 0)));
    s = store.get("work_order", woId);
    expect(s?.fields.deleted_at).toBeNull();
  });

  it("append-only rows are immutable; retract references the row and works in either order", () => {
    const target = COMMENT_IDS[0] ?? "";
    const retractRowId = COMMENT_IDS[1] ?? "";
    const append = mkOp(
      1,
      "comment",
      target,
      "append",
      { entity: "work_order", entity_id: woId, body: "hi" },
      hlcAt(1000, 0, 0),
    );
    const correction = { entity: "work_order", entity_id: woId, body: "dup", retracts: target };
    const retract = mkOp(2, "comment", retractRowId, "retract", correction, hlcAt(2000, 0, 1));
    const a = new EntityStore(schemaRegistry());
    a.apply(append);
    a.apply(retract);
    const b = new EntityStore(schemaRegistry());
    b.apply(retract);
    b.apply(append);
    expect(b.snapshot()).toEqual(a.snapshot());
    const row = a.get("comment", target);
    expect(row?.cls === "row" && row.retracted_by).toBe(retractRowId);
    expect(a.get("comment", retractRowId)?.fields).toEqual(correction);
    // an update on an append-only entity is a kind mismatch
    expect(a.apply(mkOp(3, "comment", target, "update", { body: "x" }, hlcAt(3000, 0, 0)))).toEqual(
      {
        applied: false,
        reason: "kind_mismatch",
      },
    );
  });

  it("records a conflict_note for concurrent writes within 24 h, not for sequential edits", () => {
    const store = new EntityStore(schemaRegistry());
    const t0 = 10 * CONFLICT_WINDOW_MS;
    const create = mkOp(1, "work_order", woId, "create", { title: "pump" }, hlcAt(t0, 0, 0));
    store.apply(create);
    // a sequential edit that saw the create: no conflict
    const seq = mkOp(
      2,
      "work_order",
      woId,
      "update",
      { title: "belt", _base: { title: create.op_id } },
      hlcAt(t0 + 60_000, 0, 1),
    );
    store.apply(seq);
    expect(store.conflictNotes).toEqual([]);
    // an older write arriving late loses: it cannot have seen "belt" -> conflict
    const loser = mkOp(
      3,
      "work_order",
      woId,
      "update",
      { title: "motor" },
      hlcAt(t0 + 30_000, 0, 2),
    );
    store.apply(loser);
    expect(store.conflictNotes).toHaveLength(1);
    const note = store.conflictNotes[0];
    expect(note?.field).toBe("title");
    expect(note?.losing_op_id).toBe(loser.op_id);
    expect(note?.losing_value).toBe("motor");
    expect(note?.winning_value).toBe("belt");
    // a later write whose _base says it saw the create, not "belt": concurrent although it wins
    const winner = mkOp(
      4,
      "work_order",
      woId,
      "update",
      { title: "valve", _base: { title: create.op_id } },
      hlcAt(t0 + 90_000, 0, 0),
    );
    store.apply(winner);
    expect(store.conflictNotes).toHaveLength(2);
    expect(store.conflictNotes[1]?.losing_op_id).toBe(seq.op_id);
    expect(store.get("work_order", woId)?.fields.title).toBe("valve");
    // beyond 24 h: no note even when losing
    store.apply(
      mkOp(
        5,
        "work_order",
        woId,
        "update",
        { title: "old" },
        hlcAt(t0 - 2 * CONFLICT_WINDOW_MS, 0, 0),
      ),
    );
    expect(store.conflictNotes).toHaveLength(2);
    // same value from a concurrent op: no note
    store.apply(
      mkOp(6, "work_order", woId, "update", { title: "valve" }, hlcAt(t0 + 80_000, 0, 1)),
    );
    expect(store.conflictNotes).toHaveLength(2);
    // `_base` never becomes a field; `_extra` (a real column) does
    expect(store.get("work_order", woId)?.fields._base).toBeUndefined();
    store.apply(
      mkOp(
        7,
        "work_order",
        woId,
        "update",
        { _extra: { colour: "red" } },
        hlcAt(t0 + 100_000, 0, 1),
      ),
    );
    expect(store.get("work_order", woId)?.fields._extra).toEqual({ colour: "red" });
  });

  it("merges server-assigned fields from an accepted op, skipping `_` bookkeeping keys", () => {
    const store = new EntityStore(schemaRegistry());
    const op = mkOp(1, "work_order", woId, "create", { title: "pump" }, hlcAt(1000, 0, 0));
    const accepted: AcceptedOp = {
      ...op,
      epoch_id: "E",
      server_seq: 1,
      content_hash: "h",
      result: {
        status: "accepted",
        assigned: { number: "WO-7", _counter: { name: "work_order_number", value: 7 } },
      },
    };
    store.apply(accepted);
    const s = store.get("work_order", woId);
    expect(s?.fields).toEqual({ title: "pump", number: "WO-7" });
  });

  it("membership(entity) moves when a record is added or removed, never when one changes", () => {
    const store = new EntityStore(schemaRegistry());
    const other = WO_IDS[1] ?? "";
    expect(store.membership("work_order")).toBe(0);
    store.apply(mkOp(1, "work_order", woId, "create", { title: "pump" }, hlcAt(1000, 0, 0)));
    const one = store.membership("work_order");
    expect(one).toBeGreaterThan(0);
    // an update, the same op again and a wholesale replacement of the same record change nothing
    store.apply(mkOp(2, "work_order", woId, "update", { title: "pump 2" }, hlcAt(2000, 0, 0)));
    store.apply(mkOp(2, "work_order", woId, "update", { title: "pump 2" }, hlcAt(2000, 0, 0)));
    const state = store.get("work_order", woId);
    if (state) store.put(state);
    expect(store.membership("work_order")).toBe(one);
    // another record in, and a record out
    store.apply(mkOp(3, "work_order", other, "create", { title: "fan" }, hlcAt(3000, 0, 0)));
    const two = store.membership("work_order");
    expect(two).toBeGreaterThan(one);
    expect(store.remove("work_order", other)).toBe(true);
    expect(store.membership("work_order")).toBeGreaterThan(two);
    // the count is per entity
    expect(store.membership("request")).toBe(0);
  });
});
