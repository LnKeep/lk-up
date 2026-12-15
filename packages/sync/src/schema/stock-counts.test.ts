// Inventory count sessions through the authority (contracts §104): every refusal, and a property —
// counters on several phones count offline while other phones receive and issue parts before and
// after the counts, everything syncs in random order, a manager closes the session with one batch of
// `count` movements and the status: on the authority every counted part's on-hand in the storeroom
// is its latest count plus the movements made after that count (none lost, none overwritten), the
// other parts and storerooms are untouched, and a second close from another phone moves nothing.

import {
  type CountLine,
  type CountMovement,
  closeMovements,
  latestLines,
  planCountClose,
  storeroomIdBelow,
} from "@lkup/schema";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { Op } from "../op.ts";
import type { EntityState } from "../state.ts";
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
  /** A manager of both sites. */
  manager: TestNode;
  /** Another manager of site 1 (a second closing phone). */
  manager2: TestNode;
  tech1: TestNode;
  tech2: TestNode;
  /** The default storeroom of each site (the server's) and a crib of site 1. */
  main: Record<string, string>;
  crib: string;
  /** Parts of site 1, an org-wide part and a part of site 2. */
  parts: string[];
  orgPart: string;
  partSite2: string;
}

async function world(seed: number): Promise<World> {
  const stand = await createStand({ seed, systemWrites: true });
  const node = (name: string, role: "manager" | "technician", sites: string[], n: number) =>
    createTestNode({
      seed: seed + n,
      actor: actor(`${name}${seed}`, role, sites),
      clock: stand.clock,
    });
  const manager = await node("cntmanager", "manager", [SITE_1, SITE_2], 10);
  const manager2 = await node("cntmanager2", "manager", [SITE_1], 20);
  const tech1 = await node("cnttech1", "technician", [SITE_1], 30);
  const tech2 = await node("cnttech2", "technician", [SITE_1], 40);
  for (const n of [manager, manager2, tech1, tech2]) await enrol(stand, n);
  const { system } = stand;
  const main = { [SITE_1]: system.newId(), [SITE_2]: system.newId() };
  await pushAccepted(stand.authority, system, [
    await system.op("storeroom", main[SITE_1] as string, "create", {
      site_id: SITE_1,
      name: "Storeroom",
      code: "MAIN",
    }),
    await system.op("storeroom", main[SITE_2] as string, "create", {
      site_id: SITE_2,
      name: "Storeroom",
      code: "MAIN",
    }),
  ]);
  const crib = storeroomIdBelow(main[SITE_1] as string);
  const parts = [manager.newId(), manager.newId(), manager.newId()];
  const orgPart = manager.newId();
  const partSite2 = manager.newId();
  stand.clock.advance(1000);
  await pushAccepted(stand.authority, manager, [
    await manager.op("storeroom", crib, "create", { site_id: SITE_1, name: "Crib", code: "CRIB" }),
    ...(await Promise.all(
      parts.map((id, i) =>
        manager.op("part", id, "create", { site_id: SITE_1, name: `Part ${i}`, code: `P-${i}` }),
      ),
    )),
    await manager.op("part", orgPart, "create", { site_id: null, name: "Belt", code: "ORG-1" }),
    await manager.op("part", partSite2, "create", { site_id: SITE_2, name: "Seal", code: "S2" }),
  ]);
  return { stand, manager, manager2, tech1, tech2, main, crib, parts, orgPart, partSite2 };
}

async function push(w: World, node: TestNode, ops: Op[]) {
  w.stand.clock.advance(1000);
  const res = await w.stand.authority.push(ops, { node_id: node.node_id });
  return { accepted: res.accepted.length, reasons: res.rejected.map((r) => r.reason) };
}

function startOp(node: TestNode, room: string, site = SITE_1) {
  return node.op("stock_count", node.newId(), "create", {
    site_id: site,
    storeroom_id: room,
    status: "open",
    blind: false,
    started_by: node.actor.actor_id,
  });
}

function lineOp(node: TestNode, countId: string, part: string, qty: number, site = SITE_1) {
  return node.op("stock_count_line", node.newId(), "append", {
    site_id: site,
    count_id: countId,
    part_id: part,
    qty,
  });
}

function moveOp(
  node: TestNode,
  f: { part: string; room: string; delta: number; reason: string; count?: string; site?: string },
) {
  return node.op("inventory_movement", node.newId(), "append", {
    site_id: f.site ?? SITE_1,
    part_id: f.part,
    storeroom_id: f.room,
    delta: f.delta,
    reason: f.reason,
    ...(f.count ? { count_id: f.count } : {}),
  });
}

function closeOp(node: TestNode, countId: string, status: "closed" | "cancelled" = "closed") {
  return node.op("stock_count", countId, "update", {
    status,
    closed_at: node.clock.now(),
    closed_by: node.actor.actor_id,
  });
}

const live = (s: EntityState) =>
  s.cls === "row" && s.retracted_by === null && s.fields.retracts == null;

function movementsOf(w: World): CountMovement[] {
  const out: CountMovement[] = [];
  for (const s of w.stand.authority.store.scan("inventory_movement")) {
    if (s.cls !== "row") continue;
    const f = s.fields;
    out.push({
      id: s.entity_id,
      part_id: String(f.part_id),
      storeroom_id: String(f.storeroom_id),
      delta: Number(f.delta),
      reason: String(f.reason),
      at: Number(f.at),
      count_id: (f.count_id as string | null | undefined) ?? null,
      retracts: (f.retracts as string | null | undefined) ?? null,
      retracted_by: s.retracted_by,
    });
  }
  return out;
}

function linesOf(w: World): CountLine[] {
  const out: CountLine[] = [];
  for (const s of w.stand.authority.store.scan("stock_count_line")) {
    if (s.cls !== "row") continue;
    const f = s.fields;
    out.push({
      id: s.entity_id,
      count_id: String(f.count_id),
      part_id: String(f.part_id),
      qty: Number(f.qty),
      by: String(f.by),
      at: Number(f.at),
      retracts: (f.retracts as string | null | undefined) ?? null,
      retracted_by: s.retracted_by,
    });
  }
  return out;
}

function onHand(w: World, part: string, room: string): number {
  let sum = 0;
  for (const s of w.stand.authority.store.scan("inventory_movement")) {
    if (!live(s) || s.fields.part_id !== part || s.fields.storeroom_id !== room) continue;
    sum += Number(s.fields.delta);
  }
  return Math.round(sum * 1e6) / 1e6;
}

/** The close as a phone writes it: the count movements, then the status — one push. */
async function closeOps(w: World, node: TestNode, countId: string, room: string): Promise<Op[]> {
  const plan = planCountClose({
    session: { id: countId, storeroom_id: room },
    lines: linesOf(w),
    movements: movementsOf(w),
  });
  const ops: Op[] = [];
  for (const m of closeMovements({ id: countId, storeroom_id: room }, plan)) {
    ops.push(
      await moveOp(node, {
        part: m.part_id,
        room: m.storeroom_id,
        delta: m.delta,
        reason: "count",
        count: m.count_id,
      }),
    );
  }
  ops.push(await closeOp(node, countId));
  return ops;
}

describe("count sessions on the authority (contracts §104.1–104.5)", () => {
  it("a session counts a storeroom of its site, one open per storeroom; closed is final", async () => {
    const w = await world(20001);
    const elsewhere = await startOp(w.manager, w.main[SITE_2] as string, SITE_1);
    expect((await push(w, w.manager, [elsewhere])).reasons).toEqual(["stock_count_site"]);
    const first = await startOp(w.manager, w.main[SITE_1] as string);
    expect((await push(w, w.manager, [first])).reasons).toEqual([]);
    const second = await startOp(w.manager2, w.main[SITE_1] as string);
    expect((await push(w, w.manager2, [second])).reasons).toEqual(["stock_count_open"]);
    // Another storeroom of the site may count at the same time.
    expect((await push(w, w.manager2, [await startOp(w.manager2, w.crib)])).reasons).toEqual([]);
    // A technician never starts one; nobody deletes one.
    const byTech = await startOp(w.tech1, w.main[SITE_1] as string);
    expect((await push(w, w.tech1, [byTech])).reasons[0]).toMatch(/may not create stock counts/);
    const del = await w.manager.op("stock_count", first.entity_id, "delete", {});
    expect((await push(w, w.manager, [del])).reasons[0]).toMatch(/cancelled, never deleted/);
    // Closed: no update of it passes, and a new session of the storeroom may start.
    expect((await push(w, w.manager, [await closeOp(w.manager, first.entity_id)])).reasons).toEqual(
      [],
    );
    const note = await w.manager.op("stock_count", first.entity_id, "update", { note: "Late" });
    expect((await push(w, w.manager, [note])).reasons).toEqual(["stock_count_final"]);
    const cancel = await closeOp(w.manager, first.entity_id, "cancelled");
    expect((await push(w, w.manager, [cancel])).reasons).toEqual(["stock_count_final"]);
    expect(
      (await push(w, w.manager, [await startOp(w.manager, w.main[SITE_1] as string)])).reasons,
    ).toEqual([]);
  });

  it("lines: on the session's site, of a part there or org-wide, kept after the close", async () => {
    const w = await world(20002);
    const start = await startOp(w.manager, w.main[SITE_1] as string);
    await push(w, w.manager, [start]);
    const id = start.entity_id;
    const p = w.parts[0] as string;
    expect((await push(w, w.tech1, [await lineOp(w.tech1, id, p, 4)])).reasons).toEqual([]);
    expect((await push(w, w.tech1, [await lineOp(w.tech1, id, w.orgPart, 0)])).reasons).toEqual([]);
    const otherSite = await lineOp(w.manager, id, w.partSite2, 1);
    expect((await push(w, w.manager, [otherSite])).reasons).toEqual(["stock_count_line_part"]);
    const wrongSite = await lineOp(w.manager, id, w.orgPart, 1, SITE_2);
    expect((await push(w, w.manager, [wrongSite])).reasons).toEqual(["stock_count_site"]);
    const unknown = await lineOp(w.tech1, w.tech1.newId(), p, 1);
    expect((await push(w, w.tech1, [unknown])).reasons).toEqual(["fk_missing: count_id"]);
    await push(w, w.manager, [await closeOp(w.manager, id)]);
    // A phone that counted offline syncs after the close: the fact is kept.
    expect((await push(w, w.tech2, [await lineOp(w.tech2, id, p, 9)])).reasons).toEqual([]);
  });

  it("count movements: an open session of their site and storeroom, once per part, by a manager", async () => {
    const w = await world(20003);
    const start = await startOp(w.manager, w.main[SITE_1] as string);
    await push(w, w.manager, [start]);
    const id = start.entity_id;
    const [p0, p1] = w.parts as [string, string];
    const room = w.main[SITE_1] as string;
    const count = (node: TestNode, part: string, r = room, delta = -1) =>
      moveOp(node, { part, room: r, delta, reason: "count", count: id });
    expect((await push(w, w.tech1, [await count(w.tech1, p0)])).reasons[0]).toMatch(
      /technician may append only/,
    );
    expect((await push(w, w.manager, [await count(w.manager, p0, w.crib)])).reasons).toEqual([
      "stock_count_room",
    ]);
    expect((await push(w, w.manager, [await count(w.manager, p0)])).reasons).toEqual([]);
    expect((await push(w, w.manager, [await count(w.manager, p0, room, 2)])).reasons).toEqual([
      "stock_count_duplicate",
    ]);
    const noSession = await moveOp(w.manager, {
      part: p1,
      room,
      delta: 1,
      reason: "count",
      count: w.manager.newId(),
    });
    expect((await push(w, w.manager, [noSession])).reasons).toEqual(["fk_missing: count_id"]);
    await push(w, w.manager, [await closeOp(w.manager, id, "cancelled")]);
    expect((await push(w, w.manager, [await count(w.manager, p1)])).reasons).toEqual([
      "stock_count_not_open",
    ]);
  });

  it("property: after the close every counted part = its latest count + the movements after it; a second close moves nothing", async () => {
    let seed = 21000;
    await fc.assert(
      fc.asyncProperty(
        fc.array(
          fc.oneof(
            fc.record({
              kind: fc.constant("move" as const),
              who: fc.constantFrom("manager", "tech1", "tech2"),
              part: fc.integer({ min: 0, max: 3 }),
              crib: fc.boolean(),
              delta: fc.integer({ min: 1, max: 9 }),
              receipt: fc.boolean(),
              gap: fc.integer({ min: 1, max: 50 }),
            }),
            fc.record({
              kind: fc.constant("line" as const),
              who: fc.constantFrom("manager", "tech1", "tech2"),
              part: fc.integer({ min: 0, max: 3 }),
              qty: fc.integer({ min: 0, max: 20 }),
              gap: fc.integer({ min: 1, max: 50 }),
            }),
          ),
          { minLength: 1, maxLength: 16 },
        ),
        fc.array(fc.nat(), { maxLength: 16 }),
        fc.array(
          fc.record({
            part: fc.integer({ min: 0, max: 3 }),
            delta: fc.integer({ min: -5, max: 5 }),
          }),
          { maxLength: 4 },
        ),
        async (events, order, late) => {
          seed += 1;
          const w = await world(seed);
          const room = w.main[SITE_1] as string;
          const start = await startOp(w.manager, room);
          await push(w, w.manager, [start]);
          const countId = start.entity_id;
          const nodes = { manager: w.manager, tech1: w.tech1, tech2: w.tech2 };
          const partIds = [...w.parts, w.orgPart];
          // Every event is written on its phone at its own time, offline…
          const queued: Array<{ node: TestNode; op: Op }> = [];
          for (const e of events) {
            w.stand.clock.advance(e.gap);
            const node = nodes[e.who];
            const part = partIds[e.part] as string;
            if (e.kind === "line") {
              queued.push({ node, op: await lineOp(node, countId, part, e.qty) });
            } else {
              const receipt = e.receipt && e.who === "manager";
              queued.push({
                node,
                op: await moveOp(node, {
                  part,
                  room: e.crib ? w.crib : room,
                  delta: receipt ? e.delta : -e.delta,
                  reason: receipt ? "receipt" : "consumption",
                }),
              });
            }
          }
          // …and synced in a random order.
          const shuffled = queued.map((q, i) => ({ q, k: order[i] ?? i }));
          shuffled.sort((a, b) => a.k - b.k);
          for (const { q } of shuffled) {
            expect((await push(w, q.node, [q.op])).reasons).toEqual([]);
          }
          const before = new Map(partIds.map((p) => [p, onHand(w, p, room)]));
          const cribBefore = new Map(partIds.map((p) => [p, onHand(w, p, w.crib)]));
          // A second manager's phone plans the close now too (it will be late).
          const stale = await closeOps(w, w.manager2, countId, room);
          // The manager closes: the count movements, then the status — one push.
          const close = await closeOps(w, w.manager, countId, room);
          expect((await push(w, w.manager, close)).reasons).toEqual([]);
          // Movements made after the close (a later issue) land on top.
          for (const l of late) {
            if (l.delta === 0) continue;
            const op = await moveOp(w.manager, {
              part: partIds[l.part] as string,
              room,
              delta: l.delta,
              reason: "adjustment",
            });
            expect((await push(w, w.manager, [op])).reasons).toEqual([]);
          }
          const counted = latestLines(linesOf(w), countId);
          const movements = movementsOf(w);
          for (const p of partIds) {
            const line = counted.get(p);
            if (!line) {
              let lateSum = 0;
              for (const l of late) if (partIds[l.part] === p) lateSum += l.delta;
              expect(onHand(w, p, room)).toBe((before.get(p) ?? 0) + lateSum);
              continue;
            }
            let after = 0;
            for (const m of movements) {
              if (m.part_id !== p || m.storeroom_id !== room || m.retracted_by || m.retracts) {
                continue;
              }
              if (m.reason === "count" && m.count_id === countId) continue;
              if (m.at > line.at) after += m.delta;
            }
            expect(onHand(w, p, room)).toBe(line.qty + after);
            expect(onHand(w, p, w.crib)).toBe(cribBefore.get(p));
          }
          // The second close is refused whole: nothing moves.
          const snapshot = partIds.map((p) => onHand(w, p, room));
          const res = await push(w, w.manager2, stale);
          expect(res.accepted).toBe(0);
          expect(new Set(res.reasons)).toEqual(
            new Set([...(stale.length > 1 ? ["stock_count_not_open"] : []), "stock_count_final"]),
          );
          expect(partIds.map((p) => onHand(w, p, room))).toEqual(snapshot);
        },
      ),
      { numRuns: 25 },
    );
  });
});
