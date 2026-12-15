// Contracts §57: the client's view is the confirmed store plus an overlay of the pending ops'
// effects (`StoreView`), not a clone. Property: for random confirmed stores and random outbox
// sequences — creates, updates (with and without `_base`), deletes, appends, retracts (before and
// after their target), row ids claimed twice, conflicting fields inside and outside the 24 h window,
// ops the server would refuse, ops of unknown entities or of the wrong kind, ops the store already
// holds — the view reads exactly as the old `clone()` + `apply` view: `get` of every key, `scan` of
// every entity in the same order, `states()`, the conflict notes, `hasApplied`; and building and
// reading it never changes the confirmed store (its records are frozen here, and the same ops
// applied afterwards to it and to an untouched twin give the same store). The node's cached view
// follows every change of the replica and of the outbox. And the bound: a view over 12 000 records
// with a handful of pending ops costs what the ops cost, not what the replica costs.

import fc from "fast-check";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ClientNode } from "./client.ts";
import { generateKeyPair } from "./crypto.ts";
import { encodeHlc } from "./hlc.ts";
import { CONFLICT_WINDOW_MS, EntityStore, StoreView } from "./merge.ts";
import type { Op, OpKind, Payload } from "./op.ts";
import { mulberry32 } from "./prng.ts";
import { schemaRegistry } from "./schema/index.ts";
import type { EditableState, EntityState } from "./state.ts";
import { ulid } from "./ulid.ts";

const policies = schemaRegistry();
const rng = mulberry32(57);
const NODES = [ulid(1, rng.next), ulid(2, rng.next), ulid(3, rng.next)];
const ACTOR = ulid(9, rng.next);
const idPool = (n: number, t: number) => Array.from({ length: n }, (_, i) => ulid(t + i, rng.next));
const IDS: Record<string, string[]> = {
  work_order: idPool(3, 100),
  asset: idPool(2, 200),
  // Few row ids: two ops claiming one row id, and retracts that find their target, are common.
  comment: idPool(4, 300),
  checklist_result: idPool(3, 400),
  nope: idPool(1, 500),
};
const ENTITIES = [...Object.keys(IDS), "person"];
const EDITABLE = ["work_order", "asset"];
const APPEND = ["comment", "checklist_result"];
const T0 = 1_790_000_000_000;

function pick<T>(list: readonly T[], i: number): T {
  const v = list[i % list.length];
  if (v === undefined) throw new Error("empty list");
  return v;
}

let opSeq = 0;
function mkOp(entity: string, entityId: string, kind: OpKind, payload: Payload, hlc: string): Op {
  opSeq += 1;
  return {
    op_id: ulid(T0 + opSeq, mulberry32(opSeq).next),
    hlc,
    node_id: NODES[opSeq % NODES.length] ?? "",
    actor_id: ACTOR,
    entity,
    entity_id: entityId,
    kind,
    payload,
    schema_v: 1,
    sig: "test",
  };
}

interface OpSpec {
  what: "create" | "update" | "delete" | "append" | "retract" | "wrong_kind" | "unknown";
  entity: number;
  id: number;
  target: number;
  physical: number;
  counter: number;
  node: number;
  value: number;
  /** -1: no `_base`; 0: `_base` names nothing seen; n: names the n-th op generated so far. */
  base: number;
}

const arbSpec: fc.Arbitrary<OpSpec> = fc.record({
  what: fc.constantFrom<OpSpec["what"]>(
    "create",
    "update",
    "update",
    "update",
    "delete",
    "append",
    "append",
    "retract",
    "retract",
    "wrong_kind",
    "unknown",
  ),
  entity: fc.nat(3),
  id: fc.nat(7),
  target: fc.nat(7),
  // Three windows wide: some pairs of writes are conflicts, some are too far apart for a note.
  physical: fc.integer({ min: 0, max: 3 * CONFLICT_WINDOW_MS }),
  counter: fc.nat(2),
  node: fc.nat(2),
  value: fc.nat(3),
  base: fc.integer({ min: -1, max: 12 }),
});

const TITLES = ["pump", "belt", "motor", "valve"];
const STATUSES = ["open", "in_progress", "done", "bogus"]; // "bogus": the server would refuse it

/** Turns specs into ops; `_base` may name earlier ops, so updates are concurrent or sequential. */
function buildOps(specs: readonly OpSpec[]): Op[] {
  const ops: Op[] = [];
  for (const s of specs) {
    const hlc = encodeHlc({
      physical: T0 + s.physical,
      counter: s.counter,
      node_id: pick(NODES, s.node),
    });
    const editable = pick(EDITABLE, s.entity);
    const append = pick(APPEND, s.entity);
    const eid = pick(IDS[editable] ?? [], s.id);
    const rid = pick(IDS[append] ?? [], s.id);
    const fields = {
      title: pick(TITLES, s.value),
      status: pick(STATUSES, s.value + s.id),
      meta: { n: s.value, tags: [pick(TITLES, s.id)] },
    };
    switch (s.what) {
      case "create":
        ops.push(mkOp(editable, eid, "create", fields, hlc));
        break;
      case "update": {
        const payload: Payload = { title: fields.title, meta: fields.meta };
        if (s.base >= 0) {
          const seen = s.base === 0 ? null : (ops[s.base - 1]?.op_id ?? null);
          payload._base = { title: seen, meta: seen };
        }
        ops.push(mkOp(editable, eid, "update", payload, hlc));
        break;
      }
      case "delete":
        ops.push(mkOp(editable, eid, "delete", {}, hlc));
        break;
      case "append":
        ops.push(mkOp(append, rid, "append", { body: fields.title, n: s.value }, hlc));
        break;
      case "retract":
        ops.push(
          mkOp(
            append,
            rid,
            "retract",
            { body: "typo", retracts: pick(IDS[append] ?? [], s.target) },
            hlc,
          ),
        );
        break;
      case "wrong_kind":
        ops.push(mkOp(editable, eid, "append", { body: "x" }, hlc));
        break;
      case "unknown":
        ops.push(mkOp("nope", pick(IDS.nope ?? [], 0), "create", { title: "x" }, hlc));
        break;
    }
  }
  return ops;
}

interface Scenario {
  ops: Op[];
  /** Indices of ops applied to the confirmed store, in order (repeats are duplicates). */
  base: number[];
  /** Records re-sent (`put` with a changed field) or forgotten (`remove`) after the base ops. */
  resend: number[];
  forget: number[];
  /** Indices of the pending ops, in outbox order (may repeat or overlap the base). */
  pending: number[];
}

const arbScenario: fc.Arbitrary<Scenario> = fc
  .array(arbSpec, { minLength: 1, maxLength: 28 })
  .chain((specs) => {
    const n = specs.length;
    return fc.record({
      ops: fc.constant(specs).map(buildOps),
      base: fc.array(fc.nat(n - 1), { maxLength: 30 }),
      resend: fc.array(fc.nat(40), { maxLength: 3 }),
      forget: fc.array(fc.nat(40), { maxLength: 3 }),
      pending: fc.array(fc.nat(n - 1), { maxLength: 12 }),
    });
  });

function at<T>(list: readonly T[], i: number): T {
  const v = list[i];
  if (v === undefined) throw new Error(`no item ${i}`);
  return v;
}

function confirmedStore(sc: Scenario): EntityStore {
  const store = new EntityStore(policies);
  for (const i of sc.base) store.apply(at(sc.ops, i));
  const states = store.states();
  for (const i of sc.resend) {
    const s = states[i % Math.max(states.length, 1)];
    if (!s) continue;
    const copy = structuredClone(s) as EntityState;
    copy.fields = { ...copy.fields, resent: i };
    store.put(copy);
  }
  for (const i of sc.forget) {
    const s = states[(i * 7) % Math.max(states.length, 1)];
    if (s) store.remove(s.entity, s.entity_id);
  }
  return store;
}

/** The view as it was before §57: a deep clone of the store with every op applied. */
function referenceView(base: EntityStore, ops: readonly Op[]): EntityStore {
  const v = base.clone();
  for (const op of ops) v.apply(op);
  return v;
}

/** Everything a reader can see of a store. */
function readAll(
  store: {
    get: EntityStore["get"];
    has: EntityStore["has"];
    scan: EntityStore["scan"];
    states(): EntityState[];
    conflictNotes: readonly unknown[];
    hasApplied(opId: string): boolean;
  },
  ops: readonly Op[],
) {
  const gets: Record<string, unknown> = {};
  for (const entity of ENTITIES) {
    for (const id of IDS[entity] ?? []) {
      gets[`${entity}/${id}`] = [store.has(entity, id), store.get(entity, id)];
    }
  }
  const scans: Record<string, EntityState[]> = {};
  for (const entity of ENTITIES) scans[entity] = [...store.scan(entity)];
  return {
    gets,
    scans,
    states: store.states(),
    notes: [...store.conflictNotes],
    applied: ops.map((op) => store.hasApplied(op.op_id)),
  };
}

/** What the confirmed store holds, deep-copied, for "unchanged" checks. */
function fingerprint(store: EntityStore, ops: readonly Op[]) {
  return structuredClone({ ...readAll(store, ops), changes: store.changes });
}

describe("the view is an overlay, not a clone (contracts §57)", () => {
  beforeAll(() => {
    EntityStore.freezeStates = true;
  });
  afterAll(() => {
    EntityStore.freezeStates = false;
  });

  it("reads exactly as clone + apply, and never changes the confirmed store", () => {
    fc.assert(
      fc.property(arbScenario, (sc) => {
        const pending = sc.pending.map((i) => at(sc.ops, i));
        const base = confirmedStore(sc);
        const before = fingerprint(base, sc.ops);

        const view = new StoreView(base, pending);
        const expected = referenceView(base, pending);
        expect(readAll(view, sc.ops)).toEqual(readAll(expected, sc.ops));
        expect(view.snapshot()).toEqual(expected.snapshot());

        // The confirmed store is as it was; its hidden bookkeeping too (pending retracts, note
        // keys, applied ops): the pending ops applied to it and to a twin give the same store.
        expect(fingerprint(base, sc.ops)).toEqual(before);
        const twin = confirmedStore(sc);
        for (const op of pending) {
          base.apply(op);
          twin.apply(op);
        }
        expect(readAll(base, sc.ops)).toEqual(readAll(twin, sc.ops));
        // A store's own scan keeps the order of its maps (the per-entity index, §57).
        for (const entity of ENTITIES) {
          expect([...base.scan(entity)]).toEqual([
            ...[...base.editable.values()].filter((s) => s.entity === entity),
            ...[...base.rows.values()].filter((s) => s.entity === entity),
          ]);
        }
      }),
      { numRuns: 1000 },
    );
  });

  it("a retract the store holds for a missing row is consumed once, by the view's row", () => {
    // The store holds retract r1 of comment c (c not there yet); the view inserts c (retracted by
    // r1), retracts it again with an earlier r2 (r2 wins), then a second op claims c's id with an
    // earlier stamp: the row is replaced and keeps r2 — r1 must not come back from the store.
    const [c, r1, r2] = IDS.comment ?? [];
    if (!c || !r1 || !r2) throw new Error("ids");
    const hlc = (ms: number) =>
      encodeHlc({ physical: T0 + ms, counter: 0, node_id: pick(NODES, 0) });
    const base = new EntityStore(policies);
    base.apply(mkOp("comment", r1, "retract", { body: "no", retracts: c }, hlc(5000)));
    const pending = [
      mkOp("comment", c, "append", { body: "first" }, hlc(3000)),
      mkOp("comment", r2, "retract", { body: "no", retracts: c }, hlc(4000)),
      mkOp("comment", c, "append", { body: "earlier" }, hlc(1000)),
    ];
    const view = new StoreView(base, pending);
    expect(view.get("comment", c)).toEqual(referenceView(base, pending).get("comment", c));
    expect(view.get("comment", c)).toMatchObject({ retracted_by: r2, fields: { body: "earlier" } });
    expect(base.get("comment", c)).toBeUndefined();
  });

  it("a record read from the view cannot be written (frozen in tests)", () => {
    const base = new EntityStore(policies);
    const wo = pick(IDS.work_order ?? [], 0);
    const hlc = encodeHlc({ physical: T0, counter: 0, node_id: pick(NODES, 0) });
    base.apply(mkOp("work_order", wo, "create", { title: "pump", meta: { n: 1 } }, hlc));
    const view = new StoreView(base, [
      mkOp("comment", pick(IDS.comment ?? [], 0), "append", { body: "x" }, hlc),
    ]);
    const state = view.get("work_order", wo) as EditableState;
    expect(() => {
      state.fields.title = "belt";
    }).toThrow(TypeError);
    expect(() => {
      (state.fields.meta as { n: number }).n = 2;
    }).toThrow(TypeError);
    expect(base.get("work_order", wo)?.fields.title).toBe("pump");
  });
});

// ----- the node's cached view -----

type Step =
  | { t: "write"; op: number }
  | { t: "pull"; op: number }
  | { t: "confirm"; which: number }
  | { t: "reject"; which: number }
  | { t: "forget"; which: number }
  | { t: "resend"; which: number }
  | { t: "seal"; sealed: boolean }
  | { t: "bootstrap" };

const arbSteps = (n: number): fc.Arbitrary<Step[]> =>
  fc.array(
    fc.oneof(
      fc.record({ t: fc.constant("write" as const), op: fc.nat(n - 1) }),
      fc.record({ t: fc.constant("write" as const), op: fc.nat(n - 1) }),
      fc.record({ t: fc.constant("pull" as const), op: fc.nat(n - 1) }),
      fc.record({ t: fc.constant("confirm" as const), which: fc.nat(9) }),
      fc.record({ t: fc.constant("reject" as const), which: fc.nat(9) }),
      fc.record({ t: fc.constant("forget" as const), which: fc.nat(40) }),
      fc.record({ t: fc.constant("resend" as const), which: fc.nat(40) }),
      fc.record({ t: fc.constant("seal" as const), sealed: fc.boolean() }),
      fc.constant({ t: "bootstrap" as const }),
    ),
    { minLength: 1, maxLength: 20 },
  );

describe("the node's view follows the replica and the outbox (contracts §57)", () => {
  beforeAll(() => {
    EntityStore.freezeStates = true;
  });
  afterAll(() => {
    EntityStore.freezeStates = false;
  });

  it("after every change the cached view reads as clone + apply of the pending ops", async () => {
    const keys = await generateKeyPair();
    await fc.assert(
      fc.asyncProperty(
        fc
          .array(arbSpec, { minLength: 1, maxLength: 20 })
          .chain((specs) => fc.tuple(fc.constant(buildOps(specs)), arbSteps(specs.length))),
        async ([ops, steps]) => {
          const node = new ClientNode({ node_id: pick(NODES, 0), keys, policies });
          node.signIn(ACTOR);
          const box = node.outboxes.get(ACTOR);
          if (!box) throw new Error("no outbox");
          let prev = node.view();
          let prevConfirmed = node.confirmedView();
          for (const step of steps) {
            const pendingIds = [...box.pending.keys()];
            const changesBefore = node.replica.changes;
            const replicaBefore = node.replica;
            const pendingBefore = node.pendingOps();
            switch (step.t) {
              case "write": {
                const op = at(ops, step.op);
                box.pending.set(op.op_id, op);
                break;
              }
              case "pull":
                node.replica.apply(at(ops, step.op));
                break;
              case "confirm": {
                const id = pendingIds[step.which % Math.max(pendingIds.length, 1)];
                const op = id === undefined ? undefined : box.pending.get(id);
                if (op && id !== undefined) {
                  node.replica.apply(op);
                  box.pending.delete(id);
                }
                break;
              }
              case "reject": {
                const id = pendingIds[step.which % Math.max(pendingIds.length, 1)];
                if (id !== undefined) box.pending.delete(id);
                break;
              }
              case "forget": {
                const s = node.replica.states()[step.which];
                if (s) node.replica.remove(s.entity, s.entity_id);
                break;
              }
              case "resend": {
                const s = node.replica.states()[step.which];
                if (s) node.replica.put({ ...structuredClone(s), fields: { ...s.fields, r: 1 } });
                break;
              }
              case "seal":
                box.sealed = step.sealed;
                break;
              case "bootstrap": {
                const states = node.replica.snapshot();
                node.clearReplica();
                for (const s of states) node.replica.put(s);
                break;
              }
            }
            const view = node.view();
            expect(node.view()).toBe(view); // one view until something changes
            const expected = referenceView(node.replica, node.pendingOps());
            expect(readAll(view, ops)).toEqual(readAll(expected, ops));
            for (const entity of ENTITIES) {
              for (const id of IDS[entity] ?? []) {
                expect(node.get(entity, id)).toEqual(expected.get(entity, id));
              }
            }
            const confirmed = node.confirmedView();
            expect(node.confirmedView()).toBe(confirmed);
            // The replica alone, read in the view's order (key order, as the clone reads it).
            expect(readAll(confirmed, ops)).toEqual(readAll(referenceView(node.replica, []), ops));

            const outboxChanged =
              pendingBefore.length !== node.pendingOps().length ||
              pendingBefore.some((op, i) => op !== node.pendingOps()[i]);
            const replicaChanged =
              replicaBefore !== node.replica || changesBefore !== node.replica.changes;
            // A new object exactly when something it shows may have changed.
            expect(view !== prev).toBe(outboxChanged || replicaChanged);
            expect(confirmed !== prevConfirmed).toBe(replicaChanged);
            prev = view;
            prevConfirmed = confirmed;
          }
        },
      ),
      { numRuns: 400 },
    );
  });
});

describe("the node's view and the conflict notes (contracts §57)", () => {
  it("a pulled write that only loses (a note, no record change) gives a new view with the note", async () => {
    const node = new ClientNode({
      node_id: pick(NODES, 0),
      keys: await generateKeyPair(),
      policies,
    });
    node.signIn(ACTOR);
    const wo = pick(IDS.work_order ?? [], 0);
    const hlc = (ms: number, n: number) =>
      encodeHlc({ physical: T0 + ms, counter: 0, node_id: pick(NODES, n) });
    const create = mkOp("work_order", wo, "create", { title: "pump" }, hlc(1000, 0));
    const later = mkOp("work_order", wo, "update", { title: "belt" }, hlc(3000, 1));
    node.replica.apply(create);
    node.replica.apply(later);
    const before = node.view();
    const record = before.get("work_order", wo);
    expect(before.conflictNotes).toEqual([]);
    // Written without seeing `later` (its `_base` names the create) and older: it loses.
    const lost = mkOp(
      "work_order",
      wo,
      "update",
      { title: "motor", _base: { title: create.op_id } },
      hlc(2000, 2),
    );
    node.replica.apply(lost);
    const after = node.view();
    expect(after).not.toBe(before);
    expect(after.get("work_order", wo)).toBe(record); // the record itself did not change
    expect(after.conflictNotes).toMatchObject([
      { field: "title", losing_op_id: lost.op_id, winning_op_id: later.op_id },
    ]);
    expect(node.confirmedView().conflictNotes).toHaveLength(1);
  });
});

// ----- the bound -----

/** A replica of `n` records: a third work orders, the rest comments on them. */
function largeStore(n: number): EntityStore {
  const store = new EntityStore(policies);
  const r = mulberry32(n);
  const stamp = {
    hlc: encodeHlc({ physical: T0, counter: 0, node_id: pick(NODES, 0) }),
    op_id: "x",
  };
  const wos: string[] = [];
  for (let i = 0; i < n / 3; i += 1) {
    const id = ulid(T0 + i, r.next);
    wos.push(id);
    const fields = {
      number: `WO-${i + 1}`,
      title: `Replace belt ${i}`,
      status: pick(STATUSES, i),
      site_id: "S1",
      asset_id: `A${i % 400}`,
      created_at: T0,
      updated_at: T0,
    };
    const clocks = Object.fromEntries(Object.keys(fields).map((f) => [f, stamp]));
    store.put({ cls: "editable", entity: "work_order", entity_id: id, fields, _clocks: clocks });
  }
  for (let i = store.states().length; i < n; i += 1) {
    store.put({
      cls: "row",
      entity: "comment",
      entity_id: ulid(T0 + n + i, r.next),
      op_id: ulid(T0 + 2 * n + i, r.next),
      hlc: stamp.hlc,
      actor_id: ACTOR,
      fields: { entity: "work_order", entity_id: pick(wos, i), body: "noisy", at: T0 },
      retracted_by: null,
    });
  }
  return store;
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)] ?? 0;
}

describe("the cost of the view on a large replica (contracts §57)", () => {
  it("12 000 records and five pending ops: the view costs what the ops cost", () => {
    const measure = (n: number) => {
      const store = largeStore(n);
      const wo = [...store.scan("work_order")][7]?.entity_id ?? "";
      const hlc = encodeHlc({ physical: T0 + 60_000, counter: 0, node_id: pick(NODES, 1) });
      const ops = [
        mkOp("work_order", wo, "update", { status: "in_progress" }, hlc),
        mkOp("checklist_result", ulid(T0 + 9, rng.next), "append", { pass: true }, hlc),
        mkOp("checklist_result", ulid(T0 + 10, rng.next), "append", { pass: false }, hlc),
        mkOp("comment", ulid(T0 + 11, rng.next), "append", { body: "ok" }, hlc),
        mkOp("work_order", wo, "update", { title: "Replace belt now" }, hlc),
      ];
      // Warm-up, then the median of 30 builds (and of 30 clones, the view before §57).
      for (let i = 0; i < 5; i += 1) new StoreView(store, ops);
      const builds: number[] = [];
      const reads: number[] = [];
      for (let i = 0; i < 30; i += 1) {
        const t0 = performance.now();
        const view = new StoreView(store, ops);
        builds.push(performance.now() - t0);
        // What a page reads after a change: its work order and the answers.
        const t1 = performance.now();
        let answers = view.get("work_order", wo) ? 0 : -1;
        for (const row of view.scan("checklist_result")) if (row.cls === "row") answers += 1;
        reads.push(performance.now() - t1);
        expect(answers).toBe(2);
      }
      const clones: number[] = [];
      for (let i = 0; i < 5; i += 1) {
        const t0 = performance.now();
        referenceView(store, ops);
        clones.push(performance.now() - t0);
      }
      return { build: median(builds), read: median(reads), clone: median(clones) };
    };
    const small = measure(1_200);
    const large = measure(12_000);
    console.log(
      `[view §57] view build (median of 30): 1 200 records ${small.build.toFixed(3)} ms, ` +
        `12 000 records ${large.build.toFixed(3)} ms; reading the answers ${large.read.toFixed(3)} ms; ` +
        `clone + apply (the view before §57): ${small.clone.toFixed(1)} ms / ${large.clone.toFixed(1)} ms`,
    );
    // Measured on this Mac: ~0.01 ms against ~70 ms for the clone. The bound leaves room for a
    // loaded Mac; the clone of 12 000 records never came near it.
    expect(large.build).toBeLessThan(2);
    expect(large.read).toBeLessThan(2);
    expect(large.build).toBeLessThan(large.clone / 10);
  });
});
