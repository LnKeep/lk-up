// Reservations of parts for a work order through the authority (contracts §105): units for every
// refusal (`reservation_scope`, `reservation_fixed`, `reservation_qty_invalid`, the matrix) and for
// what the authority accepts on purpose (a reservation on a done work order, two offline rows of one
// line), and a property: random reserves, changes, releases, issues, returns and status changes
// (done, closed, reopen, removal) by random people — a two-site manager, a site-1 technician, a
// site-1 viewer and a site-1 operator, refusals allowed — keep, on the authority, every refusal the
// model's, every line's held quantity the model's (≥ 0, nothing held by a done, closed or removed
// work order) and available = on-hand − Σ held in every storeroom.

import {
  availableIn,
  heldByPart,
  type ReservationMovement,
  type ReservationRef,
  reservationLines,
  stockByPart,
  stockIn,
  storeroomIdBelow,
} from "@lkup/schema";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { Op } from "../op.ts";
import {
  actor,
  createStand,
  createTestNode,
  enrol,
  pushAccepted,
  SITE_1,
  SITE_2,
  type Stand,
  type TestNode,
} from "../testkit.ts";

interface World {
  stand: Stand;
  manager: TestNode;
  tech1: TestNode;
  viewer1: TestNode;
  operator1: TestNode;
  /** The default storeroom of each site and a second one of site 1. */
  main1: string;
  main2: string;
  crib1: string;
  /** A site-1 part counted in pieces, an org-wide part in metres, a site-2 part. */
  seal: string;
  hose: string;
  belt2: string;
  /** Two work orders of site 1 and one of site 2. */
  wo1: string;
  wo2: string;
  wo3: string;
}

async function world(seed: number): Promise<World> {
  const stand = await createStand({ seed, systemWrites: true });
  const node = (
    name: string,
    role: "manager" | "technician" | "viewer" | "operator",
    sites: string[],
    n: number,
  ) =>
    createTestNode({
      seed: seed + n,
      actor: actor(`${name}${seed}`, role, sites),
      clock: stand.clock,
    });
  const manager = await node("rsvmanager", "manager", [SITE_1, SITE_2], 10);
  const tech1 = await node("rsvtech1", "technician", [SITE_1], 20);
  const viewer1 = await node("rsvviewer1", "viewer", [SITE_1], 30);
  const operator1 = await node("rsvoperator1", "operator", [SITE_1], 40);
  for (const n of [manager, tech1, viewer1, operator1]) await enrol(stand, n);
  const { system } = stand;
  const main1 = system.newId();
  const main2 = system.newId();
  const wo1 = system.newId();
  const wo2 = system.newId();
  const wo3 = system.newId();
  await pushAccepted(stand.authority, system, [
    await system.op("storeroom", main1, "create", {
      site_id: SITE_1,
      name: "Storeroom",
      code: "MAIN",
    }),
    await system.op("storeroom", main2, "create", {
      site_id: SITE_2,
      name: "Storeroom",
      code: "MAIN",
    }),
    await system.op("work_order", wo1, "create", { site_id: SITE_1, title: "Gearbox" }),
    await system.op("work_order", wo2, "create", { site_id: SITE_1, title: "Conveyor" }),
    await system.op("work_order", wo3, "create", { site_id: SITE_2, title: "Press" }),
  ]);
  const crib1 = storeroomIdBelow(main1);
  const seal = manager.newId();
  const hose = manager.newId();
  const belt2 = manager.newId();
  stand.clock.advance(1000);
  await pushAccepted(stand.authority, manager, [
    await manager.op("storeroom", crib1, "create", { site_id: SITE_1, name: "Crib", code: "L2" }),
    await manager.op("part", seal, "create", { site_id: SITE_1, name: "Seal", code: "S-1" }),
    await manager.op("part", hose, "create", {
      site_id: null,
      name: "Hose",
      code: "H-1",
      unit: "m",
    }),
    await manager.op("part", belt2, "create", { site_id: SITE_2, name: "Belt", code: "B-2" }),
  ]);
  const w = {
    stand,
    manager,
    tech1,
    viewer1,
    operator1,
    main1,
    main2,
    crib1,
    seal,
    hose,
    belt2,
    wo1,
    wo2,
    wo3,
  };
  for (const [part, room, site] of [
    [seal, main1, SITE_1],
    [seal, crib1, SITE_1],
    [hose, main1, SITE_1],
  ] as const) {
    stand.clock.advance(1000);
    await pushAccepted(stand.authority, manager, [
      await movement(manager, { site, part, room, delta: 10, reason: "receipt" }),
    ]);
  }
  return w;
}

function movement(
  node: TestNode,
  f: { site: string; part: string; room: string; delta: number; reason: string; wo?: string },
) {
  return node.op("inventory_movement", node.newId(), "append", {
    site_id: f.site,
    part_id: f.part,
    storeroom_id: f.room,
    delta: f.delta,
    reason: f.reason,
    ...(f.wo ? { work_order_id: f.wo } : {}),
  });
}

function reserve(
  node: TestNode,
  f: { site?: string; wo: string; part: string; room: string; qty: number },
  id = node.newId(),
) {
  return node.op("part_reservation", id, "create", {
    site_id: f.site ?? SITE_1,
    work_order_id: f.wo,
    part_id: f.part,
    storeroom_id: f.room,
    qty: f.qty,
  });
}

async function push(w: World, node: TestNode, op: Op) {
  w.stand.clock.advance(1000);
  const res = await w.stand.authority.push([op], { node_id: node.node_id });
  return { accepted: res.accepted.length === 1, reason: res.rejected[0]?.reason ?? null };
}

/** The reservation rows, the movements and the work orders' statuses as the authority holds them. */
function projection(w: World) {
  const store = w.stand.authority.store;
  const rows: ReservationRef[] = [];
  for (const s of store.scan("part_reservation")) {
    if (s.cls !== "editable") continue;
    rows.push({
      id: s.entity_id,
      work_order_id: String(s.fields.work_order_id),
      part_id: String(s.fields.part_id),
      storeroom_id: String(s.fields.storeroom_id),
      qty: Number(s.fields.qty),
      deleted: s.fields.deleted_at != null,
    });
  }
  const moves: ReservationMovement[] = [];
  for (const m of store.scan("inventory_movement")) {
    if (m.cls !== "row") continue;
    moves.push({
      part_id: String(m.fields.part_id),
      storeroom_id: String(m.fields.storeroom_id),
      delta: Number(m.fields.delta),
      reason: String(m.fields.reason),
      work_order_id: (m.fields.work_order_id as string | null | undefined) ?? null,
      retracts: (m.fields.retracts as string | null | undefined) ?? null,
      retracted_by: m.retracted_by,
    });
  }
  const statusOf = (id: string) => {
    const s = store.get("work_order", id);
    if (s?.cls !== "editable") return undefined;
    return {
      status: (s.fields.status as string | undefined) ?? "open",
      deleted: s.fields.deleted_at != null,
    };
  };
  const lines = reservationLines(rows, moves, statusOf);
  return { rows, moves, statusOf, lines, stock: stockByPart(moves), held: heldByPart(lines) };
}

describe("reservations on the authority (contracts §105.7)", () => {
  it("a technician reserves, changes and releases; a viewer and an operator never", async () => {
    const w = await world(105_001);
    const id = w.tech1.newId();
    expect(
      (
        await push(
          w,
          w.tech1,
          await reserve(w.tech1, { wo: w.wo1, part: w.seal, room: w.main1, qty: 4 }, id),
        )
      ).accepted,
    ).toBe(true);
    expect(
      (await push(w, w.tech1, await w.tech1.op("part_reservation", id, "update", { qty: 6 })))
        .accepted,
    ).toBe(true);
    const p = projection(w);
    expect(availableIn(p.stock, p.held, w.seal, w.main1)).toBe(4);
    for (const node of [w.viewer1, w.operator1]) {
      const r = await push(
        w,
        node,
        await reserve(node, { wo: w.wo1, part: w.seal, room: w.main1, qty: 1 }),
      );
      expect(r.accepted).toBe(false);
      expect(r.reason).not.toMatch(/^reservation_/);
    }
    expect(
      (await push(w, w.tech1, await w.tech1.op("part_reservation", id, "delete", {}))).accepted,
    ).toBe(true);
    const q = projection(w);
    expect(availableIn(q.stock, q.held, w.seal, w.main1)).toBe(10);
  });

  it("reservation_scope: the work order, the storeroom and the part of the row's site (an org-wide part anywhere)", async () => {
    const w = await world(105_002);
    const cases: Array<[Record<string, string>, string | null]> = [
      [{ wo: w.wo1, part: w.seal, room: w.main1 }, null],
      [{ wo: w.wo1, part: w.hose, room: w.crib1 }, null],
      [{ wo: w.wo1, part: w.seal, room: w.main2 }, "reservation_scope"],
      [{ wo: w.wo1, part: w.belt2, room: w.main1 }, "reservation_scope"],
      [{ wo: w.wo3, part: w.seal, room: w.main1 }, "reservation_scope"],
    ];
    for (const [f, reason] of cases) {
      const r = await push(
        w,
        w.manager,
        await reserve(w.manager, {
          wo: f.wo as string,
          part: f.part as string,
          room: f.room as string,
          qty: 1,
        }),
      );
      expect(r.reason, JSON.stringify(f)).toBe(reason);
    }
    // the same at site 2 with site 2's things is fine
    const there = await reserve(w.manager, {
      site: SITE_2,
      wo: w.wo3,
      part: w.belt2,
      room: w.main2,
      qty: 1,
    });
    expect((await push(w, w.manager, there)).accepted).toBe(true);
  });

  it("reservation_fixed: an update never moves a reservation; reservation_qty_invalid: > 0, whole for a count unit", async () => {
    const w = await world(105_003);
    const id = w.tech1.newId();
    await pushAccepted(w.stand.authority, w.tech1, [
      await reserve(w.tech1, { wo: w.wo1, part: w.seal, room: w.main1, qty: 2 }, id),
    ]);
    for (const patch of [
      { part_id: w.hose },
      { storeroom_id: w.crib1 },
      { work_order_id: w.wo2 },
    ]) {
      expect(
        (await push(w, w.tech1, await w.tech1.op("part_reservation", id, "update", patch))).reason,
      ).toBe("reservation_fixed");
    }
    // writing the same value is no move
    expect(
      (
        await push(
          w,
          w.tech1,
          await w.tech1.op("part_reservation", id, "update", {
            part_id: w.seal,
            note: "for the gearbox",
          }),
        )
      ).accepted,
    ).toBe(true);
    for (const qty of [0, -1, 1.5]) {
      expect(
        (await push(w, w.tech1, await w.tech1.op("part_reservation", id, "update", { qty })))
          .reason,
      ).toBe("reservation_qty_invalid");
      expect(
        await push(
          w,
          w.tech1,
          await reserve(w.tech1, { wo: w.wo1, part: w.seal, room: w.crib1, qty }),
        ),
      ).toEqual({ accepted: false, reason: "reservation_qty_invalid" });
    }
    // metres take fractions
    expect(
      (
        await push(
          w,
          w.tech1,
          await reserve(w.tech1, { wo: w.wo1, part: w.hose, room: w.main1, qty: 2.5 }),
        )
      ).accepted,
    ).toBe(true);
  });

  it("accepted on purpose: two offline rows of one line are summed; a done work order's reservation holds nothing, a removed one is refused by the foreign key", async () => {
    const w = await world(105_004);
    // two people reserve the same line offline
    const a = await reserve(w.tech1, { wo: w.wo1, part: w.seal, room: w.main1, qty: 3 });
    const b = await reserve(w.manager, { wo: w.wo1, part: w.seal, room: w.main1, qty: 2 });
    expect((await push(w, w.tech1, a)).accepted).toBe(true);
    expect((await push(w, w.manager, b)).accepted).toBe(true);
    let p = projection(w);
    expect(p.lines).toHaveLength(1);
    expect(p.lines[0]).toMatchObject({ reserved: 5, held: 5 });
    // an issue against it (no link column) consumes it; an issue from the crib does not
    await pushAccepted(w.stand.authority, w.tech1, [
      await movement(w.tech1, {
        site: SITE_1,
        part: w.seal,
        room: w.main1,
        delta: -2,
        reason: "consumption",
        wo: w.wo1,
      }),
      await movement(w.tech1, {
        site: SITE_1,
        part: w.seal,
        room: w.crib1,
        delta: -1,
        reason: "consumption",
        wo: w.wo1,
      }),
    ]);
    p = projection(w);
    expect(p.lines[0]).toMatchObject({ issued: 2, held: 3 });
    expect(availableIn(p.stock, p.held, w.seal, w.main1)).toBe(5);
    // done: released without a write
    await pushAccepted(w.stand.authority, w.stand.system, [
      await w.stand.system.op("work_order", w.wo1, "update", { status: "in_progress" }),
      await w.stand.system.op("work_order", w.wo1, "update", { status: "done" }),
    ]);
    p = projection(w);
    expect(p.lines[0]?.held).toBe(0);
    expect(availableIn(p.stock, p.held, w.seal, w.main1)).toBe(stockIn(p.stock, w.seal, w.main1));
    // a reservation for the done work order is accepted and holds nothing
    expect(
      (
        await push(
          w,
          w.tech1,
          await reserve(w.tech1, { wo: w.wo1, part: w.hose, room: w.main1, qty: 1 }),
        )
      ).accepted,
    ).toBe(true);
    expect(projection(w).lines.every((l) => l.held === 0)).toBe(true);
    // a removed work order: the foreign key refuses a new reservation
    await pushAccepted(w.stand.authority, w.stand.system, [
      await w.stand.system.op("work_order", w.wo2, "delete", {}),
    ]);
    expect(
      (
        await push(
          w,
          w.tech1,
          await reserve(w.tech1, { wo: w.wo2, part: w.seal, room: w.main1, qty: 1 }),
        )
      ).reason,
    ).toBe("parent_deleted: work_order");
  });
});

// ----- the property -----

type Who = "manager" | "tech1" | "viewer1" | "operator1";
const WHO: Who[] = ["manager", "tech1", "viewer1", "operator1"];

type Step =
  | { kind: "reserve"; who: Who; wo: 0 | 1; part: 0 | 1; room: 0 | 1; qty: number }
  | { kind: "change"; who: Who; pick: number; qty: number }
  | { kind: "release"; who: Who; pick: number }
  | { kind: "issue"; who: Who; wo: 0 | 1; part: 0 | 1; room: 0 | 1; qty: number; back: boolean }
  | { kind: "status"; wo: 0 | 1; status: "open" | "in_progress" | "on_hold" | "done" | "closed" }
  | { kind: "remove"; wo: 0 | 1 };

const qtyArb = fc.oneof(
  { weight: 4, arbitrary: fc.integer({ min: 1, max: 8 }) },
  { weight: 1, arbitrary: fc.constantFrom(0, -2, 1.5) },
);
const stepArb: fc.Arbitrary<Step> = fc.oneof(
  {
    weight: 4,
    arbitrary: fc.record({
      kind: fc.constant("reserve" as const),
      who: fc.constantFrom(...WHO),
      wo: fc.constantFrom(0 as const, 1 as const),
      part: fc.constantFrom(0 as const, 1 as const),
      room: fc.constantFrom(0 as const, 1 as const),
      qty: qtyArb,
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      kind: fc.constant("change" as const),
      who: fc.constantFrom(...WHO),
      pick: fc.nat(),
      qty: qtyArb,
    }),
  },
  {
    weight: 1,
    arbitrary: fc.record({
      kind: fc.constant("release" as const),
      who: fc.constantFrom(...WHO),
      pick: fc.nat(),
    }),
  },
  {
    weight: 4,
    arbitrary: fc.record({
      kind: fc.constant("issue" as const),
      who: fc.constantFrom(...WHO),
      wo: fc.constantFrom(0 as const, 1 as const),
      part: fc.constantFrom(0 as const, 1 as const),
      room: fc.constantFrom(0 as const, 1 as const),
      qty: fc.integer({ min: 1, max: 6 }),
      back: fc.boolean(),
    }),
  },
  {
    weight: 3,
    arbitrary: fc.record({
      kind: fc.constant("status" as const),
      wo: fc.constantFrom(0 as const, 1 as const),
      status: fc.constantFrom(
        "open" as const,
        "in_progress" as const,
        "on_hold" as const,
        "done" as const,
        "closed" as const,
      ),
    }),
  },
  {
    weight: 1,
    arbitrary: fc.record({
      kind: fc.constant("remove" as const),
      wo: fc.constantFrom(0 as const, 1 as const),
    }),
  },
);

const writes = (who: Who) => who === "manager" || who === "tech1";
const tidy = (n: number) => Math.round(n * 1e6) / 1e6 || 0;

describe("property (contracts §105.1–105.2, 105.7)", () => {
  it("random reserves, changes, releases, issues, returns and status changes by random people: refusals as the model says, held as the model says, available = on-hand − Σ held", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 1, max: 1_000_000 }),
        fc.array(stepArb, { minLength: 1, maxLength: 18 }),
        async (seed, steps) => {
          const w = await world(seed);
          const nodes: Record<Who, TestNode> = {
            manager: w.manager,
            tech1: w.tech1,
            viewer1: w.viewer1,
            operator1: w.operator1,
          };
          const wos = [w.wo1, w.wo2];
          const parts = [w.seal, w.hose]; // pieces, metres
          const rooms = [w.main1, w.crib1];
          // the model: live rows (id → line key and qty), net issued per line, the work orders' state
          const rows = new Map<string, { key: string; qty: number }>();
          const issued = new Map<string, number>();
          const removed = new Set<string>();
          const key = (wo: string, part: string, room: string) => `${wo}|${part}|${room}`;
          const valid = (qty: number, part: string) =>
            qty > 0 && (part === w.hose || Number.isInteger(qty));
          for (const step of steps) {
            if (step.kind === "reserve") {
              const [wo, part, room] = [
                wos[step.wo] as string,
                parts[step.part] as string,
                rooms[step.room] as string,
              ];
              const op = await reserve(nodes[step.who], { wo, part, room, qty: step.qty });
              const r = await push(w, nodes[step.who], op);
              const expected = writes(step.who) && valid(step.qty, part) && !removed.has(wo);
              expect(r.accepted, `${step.who} reserve ${step.qty}: ${r.reason}`).toBe(expected);
              if (r.accepted) rows.set(op.entity_id, { key: key(wo, part, room), qty: step.qty });
            } else if (step.kind === "change" || step.kind === "release") {
              const ids = [...rows.keys()].sort();
              const id = ids[step.pick % Math.max(1, ids.length)];
              if (!id) continue;
              const row = rows.get(id) as { key: string; qty: number };
              const node = nodes[step.who];
              const op =
                step.kind === "change"
                  ? await node.op("part_reservation", id, "update", { qty: step.qty })
                  : await node.op("part_reservation", id, "delete", {});
              const r = await push(w, node, op);
              const part = row.key.split("|")[1] as string;
              const expected =
                writes(step.who) && (step.kind === "release" || valid(step.qty, part));
              expect(r.accepted, `${step.who} ${step.kind}: ${r.reason}`).toBe(expected);
              if (r.accepted && step.kind === "change") row.qty = step.qty;
              if (r.accepted && step.kind === "release") rows.delete(id);
            } else if (step.kind === "issue") {
              const [wo, part, room] = [
                wos[step.wo] as string,
                parts[step.part] as string,
                rooms[step.room] as string,
              ];
              const delta = step.back ? step.qty : -step.qty;
              const op = await movement(nodes[step.who], {
                site: SITE_1,
                part,
                room,
                delta,
                reason: step.back ? "return" : "consumption",
                wo,
              });
              const r = await push(w, nodes[step.who], op);
              expect(r.accepted, `${step.who} issue: ${r.reason}`).toBe(writes(step.who));
              if (r.accepted)
                issued.set(
                  key(wo, part, room),
                  tidy((issued.get(key(wo, part, room)) ?? 0) - delta),
                );
            } else if (step.kind === "status") {
              // Through the transition rules (open → in progress → done → closed, a reopen back to
              // open, on hold with a reason); whatever they refuse, the model reads the status back.
              const wo = wos[step.wo] as string;
              const now = () => {
                const st = w.stand.authority.store.get("work_order", wo);
                return st?.cls === "editable" ? String(st.fields.status ?? "open") : "open";
              };
              const path: string[] =
                step.status === "done"
                  ? ["in_progress", "done"]
                  : step.status === "closed"
                    ? ["in_progress", "done", "closed"]
                    : [step.status];
              for (const status of path) {
                if (now() === status) continue;
                await push(
                  w,
                  w.stand.system,
                  await w.stand.system.op("work_order", wo, "update", {
                    status,
                    ...(status === "on_hold" ? { hold_reason: "waiting_parts" } : {}),
                  }),
                );
              }
            } else {
              const wo = wos[step.wo] as string;
              const r = await push(
                w,
                w.stand.system,
                await w.stand.system.op("work_order", wo, "delete", {}),
              );
              if (r.accepted) removed.add(wo);
            }
            // after every step: the authority's projection against the model
            const p = projection(w);
            const reserved = new Map<string, number>();
            for (const row of rows.values())
              reserved.set(row.key, tidy((reserved.get(row.key) ?? 0) + row.qty));
            for (const line of p.lines) {
              const k = key(line.work_order_id, line.part_id, line.storeroom_id);
              const st = p.statusOf(line.work_order_id);
              const holds =
                st !== undefined &&
                !st.deleted &&
                ["open", "in_progress", "on_hold"].includes(st.status);
              const expected = holds
                ? Math.max(0, tidy((reserved.get(k) ?? 0) - Math.max(0, issued.get(k) ?? 0)))
                : 0;
              expect(line.reserved).toBe(reserved.get(k));
              expect(line.held).toBe(expected);
              expect(line.held).toBeGreaterThanOrEqual(0);
              if (removed.has(line.work_order_id)) expect(line.held).toBe(0);
            }
            expect(p.lines.length).toBe(reserved.size);
            for (const part of parts) {
              for (const room of rooms) {
                const sumHeld = p.lines
                  .filter((l) => l.part_id === part && l.storeroom_id === room)
                  .reduce((s, l) => s + l.held, 0);
                expect(availableIn(p.stock, p.held, part, room)).toBe(
                  tidy(stockIn(p.stock, part, room) - sumHeld),
                );
              }
            }
          }
        },
      ),
      { numRuns: 40 },
    );
  }, 240_000);
});
