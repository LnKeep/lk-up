// Several storerooms per site through the authority (contracts §100): the default storeroom (the
// greatest id) and the rules that keep it, a part's limits in a storeroom, movements in a storeroom
// of their site, and transfers — units for every refusal, and a property: random transfers,
// issues, receipts and retracts by random people (managers and technicians of random sites, refusals
// allowed) keep every site's total equal to the sum over its storerooms and to the sum of the
// movements at the site, every in half paired with its out half, complete pairs net zero, and the
// organization's total moved by transfers only through an out half whose in half was refused.

import { storeroomIdBelow } from "@lkup/schema";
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
import { ulid } from "../ulid.ts";
import { defaultStoreroomId, transferHalves } from "./storerooms.ts";

interface World {
  stand: Stand;
  /** A manager of both sites. */
  manager: TestNode;
  /** A manager of site 1 only. */
  manager1: TestNode;
  /** A technician of site 1. */
  tech1: TestNode;
  /** A technician of site 2. */
  tech2: TestNode;
  /** The default storeroom of each site (the server's). */
  main: Record<string, string>;
  /** A second storeroom of each site, added by the manager below the default. */
  extra: Record<string, string>;
  /** A part of site 1 and an org-wide part. */
  sitePart: string;
  orgPart: string;
  locations: Record<string, string>;
}

async function world(seed: number): Promise<World> {
  const stand = await createStand({ seed, systemWrites: true });
  const node = (name: string, role: "manager" | "technician", sites: string[], n: number) =>
    createTestNode({
      seed: seed + n,
      actor: actor(`${name}${seed}`, role, sites),
      clock: stand.clock,
    });
  const manager = await node("whmanager", "manager", [SITE_1, SITE_2], 10);
  const manager1 = await node("whmanager1", "manager", [SITE_1], 20);
  const tech1 = await node("whtech1", "technician", [SITE_1], 30);
  const tech2 = await node("whtech2", "technician", [SITE_2], 40);
  for (const n of [manager, manager1, tech1, tech2]) await enrol(stand, n);
  const { system } = stand;
  const main = { [SITE_1]: system.newId(), [SITE_2]: system.newId() };
  await pushAccepted(stand.authority, system, [
    // As the server's keeper writes it: name and code sent explicitly.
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
  const extra = {
    [SITE_1]: storeroomIdBelow(main[SITE_1] as string),
    [SITE_2]: storeroomIdBelow(main[SITE_2] as string),
  };
  const locations = { [SITE_1]: manager.newId(), [SITE_2]: manager.newId() };
  const sitePart = manager.newId();
  const orgPart = manager.newId();
  stand.clock.advance(1000);
  await pushAccepted(stand.authority, manager, [
    await manager.op("location", locations[SITE_1] as string, "create", {
      site_id: SITE_1,
      name: "Hall 1",
    }),
    await manager.op("location", locations[SITE_2] as string, "create", {
      site_id: SITE_2,
      name: "Hall 2",
    }),
    await manager.op("storeroom", extra[SITE_1] as string, "create", {
      site_id: SITE_1,
      name: "Line 2 crib",
      code: "L2",
    }),
    await manager.op("storeroom", extra[SITE_2] as string, "create", {
      site_id: SITE_2,
      name: "Van",
      code: "VAN",
    }),
    await manager.op("part", sitePart, "create", { site_id: SITE_1, name: "Seal", code: "S-1" }),
    await manager.op("part", orgPart, "create", { site_id: null, name: "Bearing", code: "ORG-1" }),
  ]);
  return { stand, manager, manager1, tech1, tech2, main, extra, sitePart, orgPart, locations };
}

const scanOf = (w: World) => (e: string) => w.stand.authority.store.scan(e);

async function push(w: World, node: TestNode, op: Op) {
  w.stand.clock.advance(1000);
  const res = await w.stand.authority.push([op], { node_id: node.node_id });
  return { accepted: res.accepted.length === 1, reason: res.rejected[0]?.reason ?? null };
}

function move(
  node: TestNode,
  fields: {
    site: string;
    part: string;
    room: string;
    delta: number;
    reason: string;
    transfer?: string;
  },
) {
  return node.op("inventory_movement", node.newId(), "append", {
    site_id: fields.site,
    part_id: fields.part,
    storeroom_id: fields.room,
    delta: fields.delta,
    reason: fields.reason,
    ...(fields.transfer ? { transfer_id: fields.transfer } : {}),
  });
}

/** The two halves of a transfer as one push (one `writeMany` on a phone). */
async function transfer(
  w: World,
  node: TestNode,
  t: { part: string; from: [string, string]; to: [string, string]; qty: number },
) {
  const id = ulid(w.stand.clock.now(), Math.random);
  const out = await move(node, {
    site: t.from[0],
    room: t.from[1],
    part: t.part,
    delta: -t.qty,
    reason: "transfer",
    transfer: id,
  });
  const into = await move(node, {
    site: t.to[0],
    room: t.to[1],
    part: t.part,
    delta: t.qty,
    reason: "transfer",
    transfer: id,
  });
  w.stand.clock.advance(1000);
  const res = await w.stand.authority.push([out, into], { node_id: node.node_id });
  // The entity ids of the halves, and which halves were accepted (by entity id).
  const byOp = new Map([
    [out.op_id, out.entity_id],
    [into.op_id, into.entity_id],
  ]);
  return {
    id,
    out: out.entity_id,
    in: into.entity_id,
    accepted: res.accepted.map((opId) => byOp.get(opId) ?? opId),
    rejected: res.rejected.map((r) => r.reason),
  };
}

/** Σ live delta per storeroom of a part. */
function roomStock(w: World, partId: string): Map<string, number> {
  const out = new Map<string, number>();
  for (const m of w.stand.authority.store.scan("inventory_movement")) {
    if (m.cls !== "row" || m.retracted_by !== null || m.fields.retracts != null) continue;
    if (m.fields.part_id !== partId) continue;
    const room = String(m.fields.storeroom_id);
    out.set(room, Math.round(((out.get(room) ?? 0) + Number(m.fields.delta)) * 1e6) / 1e6);
  }
  return out;
}

describe("storerooms (contracts §100.1–100.2)", () => {
  it("the default is the greatest id; a create above it is refused, below it is fine", async () => {
    const w = await world(10001);
    const scan = scanOf(w);
    expect(defaultStoreroomId(scan, SITE_1)).toBe(w.main[SITE_1]);
    expect((w.extra[SITE_1] as string) < (w.main[SITE_1] as string)).toBe(true);
    const above = await w.manager.op("storeroom", w.manager.newId(), "create", {
      site_id: SITE_1,
      code: "UP",
    });
    expect((await push(w, w.manager, above)).reason).toBe("storeroom_above_default");
    const below = await w.manager.op(
      "storeroom",
      storeroomIdBelow(w.main[SITE_1] as string),
      "create",
      {
        site_id: SITE_1,
        code: "DOWN",
        location_id: w.locations[SITE_1],
      },
    );
    expect((await push(w, w.manager, below)).accepted).toBe(true);
    expect(defaultStoreroomId(scan, SITE_1)).toBe(w.main[SITE_1]);
  });

  it("a code unique in the site (any case), a location of the site, the site fixed", async () => {
    const w = await world(10002);
    const room = storeroomIdBelow(w.main[SITE_1] as string);
    const taken = await w.manager.op("storeroom", room, "create", {
      site_id: SITE_1,
      code: " l2 ",
    });
    expect((await push(w, w.manager, taken)).reason).toBe("storeroom_code_taken");
    // the same code at another site is fine
    const there = await w.manager.op(
      "storeroom",
      storeroomIdBelow(w.main[SITE_2] as string),
      "create",
      {
        site_id: SITE_2,
        code: "L2",
      },
    );
    expect((await push(w, w.manager, there)).accepted).toBe(true);
    const wrongPlace = await w.manager.op("storeroom", room, "create", {
      site_id: SITE_1,
      code: "X",
      location_id: w.locations[SITE_2],
    });
    expect((await push(w, w.manager, wrongPlace)).reason).toBe("storeroom_location_site");
    const rename = await w.manager.op("storeroom", w.extra[SITE_1] as string, "update", {
      code: "MAIN",
    });
    expect((await push(w, w.manager, rename)).reason).toBe("storeroom_code_taken");
    const relocate = await w.manager.op("storeroom", w.extra[SITE_1] as string, "update", {
      location_id: w.locations[SITE_1],
    });
    expect((await push(w, w.manager, relocate)).accepted).toBe(true);
    const moveSite = await w.manager.op("storeroom", w.extra[SITE_1] as string, "update", {
      site_id: SITE_2,
    });
    expect((await push(w, w.manager, moveSite)).reason).toBe("storeroom_site_fixed");
  });

  it("the default and a storeroom with stock are never deleted; an empty one is", async () => {
    const w = await world(10003);
    const del = (id: string) => w.manager.op("storeroom", id, "delete", {});
    expect((await push(w, w.manager, await del(w.main[SITE_1] as string))).reason).toBe(
      "storeroom_default",
    );
    const room = w.extra[SITE_1] as string;
    const r = await push(
      w,
      w.manager,
      await move(w.manager, { site: SITE_1, part: w.sitePart, room, delta: 2, reason: "receipt" }),
    );
    expect(r.accepted).toBe(true);
    expect((await push(w, w.manager, await del(room))).reason).toBe("storeroom_not_empty");
    await push(
      w,
      w.manager,
      await move(w.manager, {
        site: SITE_1,
        part: w.sitePart,
        room,
        delta: -2,
        reason: "adjustment",
      }),
    );
    expect((await push(w, w.manager, await del(room))).accepted).toBe(true);
    // a technician never deletes one
    const other = await w.manager.op(
      "storeroom",
      storeroomIdBelow(w.main[SITE_1] as string),
      "create",
      {
        site_id: SITE_1,
        code: "T",
      },
    );
    expect((await push(w, w.manager, other)).accepted).toBe(true);
    expect(
      (await push(w, w.tech1, await w.tech1.op("storeroom", other.entity_id, "delete", {}))).reason,
    ).toBe("technician may not delete storerooms");
  });
});

describe("part_storeroom_limits (contracts §100.5)", () => {
  it("one live row per part and storeroom, in the row's site, max ≥ min, a manager there", async () => {
    const w = await world(10004);
    const row = (extra: Record<string, unknown>, node = w.manager) =>
      node.op("part_storeroom_limits", node.newId(), "create", {
        site_id: SITE_1,
        part_id: w.sitePart,
        storeroom_id: w.extra[SITE_1],
        min_qty: 2,
        max_qty: 8,
        ...extra,
      });
    expect((await push(w, w.manager, await row({}))).accepted).toBe(true);
    expect((await push(w, w.manager, await row({}))).reason).toBe(
      "part_storeroom_limits_duplicate",
    );
    expect(
      (await push(w, w.manager, await row({ storeroom_id: w.main[SITE_1], max_qty: 1 }))).reason,
    ).toBe("part_max_below_min");
    // the storeroom of another site, or a site part at another site
    expect((await push(w, w.manager, await row({ storeroom_id: w.extra[SITE_2] }))).reason).toBe(
      "part_storeroom_limits_site",
    );
    expect(
      (await push(w, w.manager, await row({ site_id: SITE_2, storeroom_id: w.extra[SITE_2] })))
        .reason,
    ).toBe("part_storeroom_limits_site");
    // an org-wide part's limits in site 2's van
    expect(
      (
        await push(
          w,
          w.manager,
          await row({ site_id: SITE_2, storeroom_id: w.extra[SITE_2], part_id: w.orgPart }),
        )
      ).accepted,
    ).toBe(true);
    // a technician, or a manager of another site, may not
    expect(
      (await push(w, w.tech1, await row({ storeroom_id: w.main[SITE_1] }, w.tech1))).accepted,
    ).toBe(false);
    const elsewhere = await w.manager1.op("part_storeroom_limits", w.manager1.newId(), "create", {
      site_id: SITE_2,
      part_id: w.orgPart,
      storeroom_id: w.main[SITE_2],
    });
    expect((await push(w, w.manager1, elsewhere)).accepted).toBe(false);
  });
});

describe("movements and transfers (contracts §100.3–100.4)", () => {
  it("a movement names a storeroom of its own site", async () => {
    const w = await world(10005);
    const wrong = await move(w.tech1, {
      site: SITE_1,
      part: w.orgPart,
      room: w.main[SITE_2] as string,
      delta: -1,
      reason: "consumption",
    });
    expect((await push(w, w.tech1, wrong)).reason).toBe("movement_storeroom_site");
    const right = await move(w.tech1, {
      site: SITE_1,
      part: w.orgPart,
      room: w.extra[SITE_1] as string,
      delta: -1,
      reason: "consumption",
    });
    expect((await push(w, w.tech1, right)).accepted).toBe(true);
  });

  it("a transfer moves stock between two storerooms of a site, as one pair", async () => {
    const w = await world(10006);
    const main = w.main[SITE_1] as string;
    const extra = w.extra[SITE_1] as string;
    await push(
      w,
      w.manager,
      await move(w.manager, {
        site: SITE_1,
        part: w.sitePart,
        room: main,
        delta: 10,
        reason: "receipt",
      }),
    );
    const t = await transfer(w, w.manager, {
      part: w.sitePart,
      from: [SITE_1, main],
      to: [SITE_1, extra],
      qty: 3,
    });
    expect(t.rejected).toEqual([]);
    const stock = roomStock(w, w.sitePart);
    expect(stock.get(main)).toBe(7);
    expect(stock.get(extra)).toBe(3);
    const halves = transferHalves(scanOf(w), t.id);
    expect(halves.out?.entity_id).toBe(t.out);
    expect(halves.in?.entity_id).toBe(t.in);
  });

  it("refuses an in half without its out half, a second half, a wrong quantity, part or room", async () => {
    const w = await world(10007);
    const main = w.main[SITE_1] as string;
    const extra = w.extra[SITE_1] as string;
    const lone = ulid(w.stand.clock.now(), Math.random);
    const inOnly = await move(w.manager, {
      site: SITE_1,
      part: w.sitePart,
      room: extra,
      delta: 2,
      reason: "transfer",
      transfer: lone,
    });
    expect((await push(w, w.manager, inOnly)).reason).toBe("transfer_unpaired");
    const t = await transfer(w, w.manager, {
      part: w.sitePart,
      from: [SITE_1, main],
      to: [SITE_1, extra],
      qty: 2,
    });
    expect(t.rejected).toEqual([]);
    const again = (delta: number, room: string, part = w.sitePart) =>
      move(w.manager, { site: SITE_1, part, room, delta, reason: "transfer", transfer: t.id });
    expect((await push(w, w.manager, await again(2, extra))).reason).toBe("transfer_duplicate");
    expect((await push(w, w.manager, await again(-2, main))).reason).toBe("transfer_duplicate");
    // a fresh out half, then a mismatching in half
    const id2 = ulid(w.stand.clock.now(), Math.random);
    const out2 = await move(w.manager, {
      site: SITE_1,
      part: w.sitePart,
      room: main,
      delta: -4,
      reason: "transfer",
      transfer: id2,
    });
    expect((await push(w, w.manager, out2)).accepted).toBe(true);
    const in2 = (delta: number, room: string, part = w.sitePart) =>
      move(w.manager, { site: SITE_1, part, room, delta, reason: "transfer", transfer: id2 });
    expect((await push(w, w.manager, await in2(3, extra))).reason).toBe("transfer_mismatch");
    expect((await push(w, w.manager, await in2(4, main))).reason).toBe("transfer_mismatch");
    expect((await push(w, w.manager, await in2(4, extra, w.orgPart))).reason).toBe(
      "transfer_mismatch",
    );
    expect((await push(w, w.manager, await in2(4, extra))).accepted).toBe(true);
    // a reason other than transfer naming a transfer is a payload error; a transfer without one too
    const named = await w.manager.op("inventory_movement", w.manager.newId(), "append", {
      site_id: SITE_1,
      part_id: w.sitePart,
      storeroom_id: main,
      delta: 1,
      reason: "receipt",
      transfer_id: id2,
    });
    expect((await push(w, w.manager, named)).accepted).toBe(false);
  });

  it("a site part stays at its site; an org-wide part moves between sites", async () => {
    const w = await world(10008);
    const cross = await transfer(w, w.manager, {
      part: w.sitePart,
      from: [SITE_1, w.main[SITE_1] as string],
      to: [SITE_2, w.main[SITE_2] as string],
      qty: 1,
    });
    expect(cross.rejected).toEqual(["transfer_site_mismatch"]);
    const shared = await transfer(w, w.manager, {
      part: w.orgPart,
      from: [SITE_1, w.main[SITE_1] as string],
      to: [SITE_2, w.extra[SITE_2] as string],
      qty: 5,
    });
    expect(shared.rejected).toEqual([]);
    expect(roomStock(w, w.orgPart).get(w.extra[SITE_2] as string)).toBe(5);
  });

  it("technicians never transfer; a manager of one site loses the in half at the other", async () => {
    const w = await world(10009);
    const byTech = await transfer(w, w.tech1, {
      part: w.sitePart,
      from: [SITE_1, w.main[SITE_1] as string],
      to: [SITE_1, w.extra[SITE_1] as string],
      qty: 1,
    });
    expect(byTech.accepted).toEqual([]);
    const half = await transfer(w, w.manager1, {
      part: w.orgPart,
      from: [SITE_1, w.main[SITE_1] as string],
      to: [SITE_2, w.main[SITE_2] as string],
      qty: 2,
    });
    expect(half.accepted).toEqual([half.out]);
    // the lone out half may be retracted (Undo); a half whose partner is live may not
    const out = w.stand.authority.store.get("inventory_movement", half.out);
    if (out?.cls !== "row") throw new Error("no out half");
    const retract = await w.manager1.op("inventory_movement", w.manager1.newId(), "retract", {
      ...out.fields,
      retracts: half.out,
    });
    expect((await push(w, w.manager1, retract)).accepted).toBe(true);
    const whole = await transfer(w, w.manager, {
      part: w.orgPart,
      from: [SITE_1, w.main[SITE_1] as string],
      to: [SITE_2, w.main[SITE_2] as string],
      qty: 2,
    });
    expect(whole.rejected).toEqual([]);
    for (const id of [whole.in, whole.out]) {
      const row = w.stand.authority.store.get("inventory_movement", id);
      if (row?.cls !== "row") throw new Error("no half");
      const r = await w.manager.op("inventory_movement", w.manager.newId(), "retract", {
        ...row.fields,
        retracts: id,
      });
      expect((await push(w, w.manager, r)).reason).toBe("transfer_paired");
    }
  });
});

describe("site totals under random stock work (contracts §100, property)", () => {
  type Step =
    | { kind: "receive" | "issue"; who: number; site: 0 | 1; room: 0 | 1; part: 0 | 1; qty: number }
    | {
        kind: "transfer";
        who: number;
        from: [0 | 1, 0 | 1];
        to: [0 | 1, 0 | 1];
        part: 0 | 1;
        qty: number;
      }
    | { kind: "retract"; who: number; pick: number };

  const site = fc.constantFrom<0 | 1>(0, 1);
  const qty = fc.integer({ min: 1, max: 9 });
  const who = fc.integer({ min: 0, max: 3 });
  const step: fc.Arbitrary<Step> = fc.oneof(
    fc.record({
      kind: fc.constantFrom<"receive" | "issue">("receive", "issue"),
      who,
      site,
      room: site,
      part: site,
      qty,
    }),
    fc.record({
      kind: fc.constant<"transfer">("transfer"),
      who,
      from: fc.tuple(site, site),
      to: fc.tuple(site, site),
      part: site,
      qty,
    }),
    fc.record({ kind: fc.constant<"retract">("retract"), who, pick: fc.nat() }),
  );

  it("every site's total = Σ over its storerooms = Σ of its movements; transfers whole", async () => {
    let seed = 20000;
    await fc.assert(
      fc.asyncProperty(fc.array(step, { minLength: 1, maxLength: 18 }), async (steps) => {
        seed += 7;
        const w = await world(seed);
        const people = [w.manager, w.manager1, w.tech1, w.tech2];
        const sites = [SITE_1, SITE_2] as const;
        const roomOf = (s: 0 | 1, r: 0 | 1) => (r === 0 ? w.main : w.extra)[sites[s]] as string;
        // A site part only at site 1 (the client never offers it elsewhere); the org-wide part anywhere.
        const partOf = (p: 0 | 1, s: 0 | 1) => (p === 0 && s === 0 ? w.sitePart : w.orgPart);
        let orgTransferOrphans = 0;
        for (const st of steps) {
          const node = people[st.who] as TestNode;
          if (st.kind === "receive" || st.kind === "issue") {
            const s = st.site;
            await push(
              w,
              node,
              await move(node, {
                site: sites[s],
                room: roomOf(s, st.room),
                part: partOf(st.part, s),
                delta: st.kind === "receive" ? st.qty : -st.qty,
                reason: st.kind === "receive" ? "receipt" : "consumption",
              }),
            );
          } else if (st.kind === "transfer") {
            if (st.from[0] === st.to[0] && st.from[1] === st.to[1]) continue;
            const part = st.from[0] === st.to[0] ? partOf(st.part, st.from[0]) : w.orgPart;
            const t = await transfer(w, node, {
              part,
              from: [sites[st.from[0]], roomOf(st.from[0], st.from[1])],
              to: [sites[st.to[0]], roomOf(st.to[0], st.to[1])],
              qty: st.qty,
            });
            if (t.accepted.length === 1 && t.accepted[0] === t.out) orgTransferOrphans -= st.qty;
            // an in half is never accepted without its out half
            expect(t.accepted.length === 1 && t.accepted[0] === t.in).toBe(false);
          } else {
            const rows = [...w.stand.authority.store.scan("inventory_movement")].filter(
              (m) => m.cls === "row" && m.retracted_by === null && m.fields.retracts == null,
            );
            const pick = (st as { pick: number }).pick;
            const target = rows[pick % Math.max(rows.length, 1)];
            if (target?.cls !== "row") continue;
            const r = await push(
              w,
              node,
              await node.op("inventory_movement", node.newId(), "retract", {
                ...target.fields,
                retracts: target.entity_id,
              }),
            );
            const lone =
              target.fields.reason === "transfer" && Number(target.fields.delta) < 0 && r.accepted;
            if (lone) orgTransferOrphans += Number(target.fields.delta) * -1;
          }
        }
        // The checks.
        const live = [...w.stand.authority.store.scan("inventory_movement")].filter(
          (m) => m.cls === "row" && m.retracted_by === null && m.fields.retracts == null,
        );
        const roomSite = new Map<string, string>();
        for (const r of w.stand.authority.store.scan("storeroom")) {
          if (r.cls === "editable") roomSite.set(r.entity_id, String(r.fields.site_id));
        }
        const round = (n: number) => Math.round(n * 1e6) / 1e6;
        for (const part of [w.sitePart, w.orgPart]) {
          for (const s of sites) {
            const bySite = round(
              live
                .filter((m) => m.fields.part_id === part && m.fields.site_id === s)
                .reduce((a, m) => a + Number(m.fields.delta), 0),
            );
            const rooms = roomStock(w, part);
            const byRooms = round(
              [...rooms]
                .filter(([room]) => roomSite.get(room) === s)
                .reduce((a, [, q]) => a + q, 0),
            );
            expect(byRooms).toBe(bySite);
          }
        }
        // every live in half has its live out half (same part, −quantity, another room)
        const transfers = live.filter((m) => m.fields.reason === "transfer");
        let orphanSum = 0;
        for (const m of transfers) {
          const halves = transferHalves(scanOf(w), String(m.fields.transfer_id));
          if (Number(m.fields.delta) > 0) {
            expect(halves.out).not.toBeNull();
            if (halves.out?.cls !== "row") continue;
            expect(halves.out.fields.part_id).toBe(m.fields.part_id);
            expect(halves.out.fields.storeroom_id).not.toBe(m.fields.storeroom_id);
            expect(round(Number(halves.out.fields.delta) + Number(m.fields.delta))).toBe(0);
          } else if (!halves.in) {
            orphanSum += Number(m.fields.delta);
          }
        }
        // complete pairs net zero: what transfers took from the org is the lone out halves only
        const transferSum = round(transfers.reduce((a, m) => a + Number(m.fields.delta), 0));
        expect(transferSum).toBe(round(orphanSum));
        expect(round(orphanSum)).toBe(round(orgTransferOrphans));
      }),
      { numRuns: 40 },
    );
  });
});
