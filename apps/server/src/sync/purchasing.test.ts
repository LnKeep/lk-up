// The purchasing rule on the server runtime (contracts §103.8): with auto-PO on for a site, parts
// at or below their minimum with a preferred offer (or a vendor of their own) become one draft PO
// per vendor and site per day, «Drafted by the server» (`auto`), with derived ids — a second run,
// the same ops pushed again (a second runner), a restart propose nothing new; a line a manager
// removed stays removed that day; the next day a new PO; a day's PO no longer a draft takes
// nothing more; nothing without the switch; parts without a vendor are left out. The received
// states: a receipt the client did not follow with the status makes the server write
// `partly_received`, the last one `received`, once. Muted while the seeder writes history. A draft
// the server makes tells the site's managers once (`po_drafted`, contracts §110.3). Contracts §109.1:
// the proposals read available — on hand minus what open work orders hold (§105) — with the same
// derived ids; a reservation triggers a run, a removed work order releases its hold.

import { afterEach, describe, expect, it } from "vitest";
import { autoPoIds, PurchasingRule, planAutoPo, siteDay } from "./purchasing.ts";
import {
  createTestServer,
  FIRST_INVITE,
  mainSiteId,
  pairClient,
  type TestClient,
  type TestServer,
} from "./testkit.ts";

const DAY = 24 * 60 * 60 * 1000;

const servers: TestServer[] = [];
async function server(): Promise<TestServer> {
  const s = await createTestServer();
  servers.push(s);
  return s;
}
afterEach(async () => {
  for (const s of servers.splice(0)) {
    await s.runtime.purchasing.idle();
    s.destroy();
  }
});

function scan(s: TestServer, entity: string) {
  return [...s.runtime.authority.store.scan(entity)];
}

function live(s: TestServer, entity: string) {
  return scan(s, entity).filter((r) => r.cls === "editable" && r.fields.deleted_at == null);
}

async function push(s: TestServer, who: TestClient): Promise<void> {
  const out = await who.sync();
  expect(out.push?.rejected).toEqual([]);
  await s.runtime.purchasing.idle();
}

interface Plant {
  s: TestServer;
  admin: TestClient;
  site: string;
  room: string;
  /** A site vendor (part A's own) and an org-wide one (part B's preferred offer). */
  v: string;
  w: string;
  a: string;
  b: string;
  c: string;
}

async function setPurchasing(p: Plant, purchasing: Record<string, unknown>): Promise<void> {
  const org = scan(p.s, "org")[0];
  if (org?.cls !== "editable") throw new Error("no org");
  const settings = (org.fields.settings ?? {}) as Record<string, unknown>;
  await p.admin.node.localWrite({
    entity: "org",
    entity_id: org.entity_id,
    kind: "update",
    payload: { settings: { ...settings, purchasing } },
  });
  await push(p.s, p.admin);
}

/** Three parts below their minimum (A: own vendor V, B: W's preferred offer, C: no vendor). */
async function plant(): Promise<Plant> {
  const s = await server();
  const admin = await pairClient(s, FIRST_INVITE);
  const site = mainSiteId(s);
  await s.runtime.storerooms.settled();
  const room = live(s, "storeroom").find((r) => r.fields.site_id === site)?.entity_id;
  if (!room) throw new Error("no storeroom");
  const write = (entity: string, payload: Record<string, unknown>) =>
    admin.node.localWrite({ entity, kind: "create", payload });
  const v = (await write("vendor", { site_id: site, name: "Valley Supply" })).entity_id;
  const w = (await write("vendor", { site_id: null, name: "World Bearings" })).entity_id;
  const part = async (name: string, code: string, extra: Record<string, unknown>) =>
    (
      await write("part", {
        site_id: site,
        name,
        code,
        unit: "pc",
        min_qty: 5,
        max_qty: 20,
        unit_cost: 2.5,
        ...extra,
      })
    ).entity_id;
  const a = await part("Belt", "A-1", { vendor_id: v });
  const b = await part("Bearing", "B-1", {});
  const c = await part("Gasket", "C-1", {});
  await write("vendor_part", {
    site_id: site,
    part_id: b,
    vendor_id: w,
    unit_price: 1.9,
    vendor_part_no: "WB-6204",
    min_order_qty: 25,
    preferred: true,
  });
  await admin.node.localWrite({
    entity: "inventory_movement",
    kind: "append",
    payload: { site_id: site, part_id: a, storeroom_id: room, delta: 2, reason: "receipt" },
  });
  await push(s, admin);
  return { s, admin, site, room, v, w, a, b, c };
}

function autoPos(s: TestServer) {
  return live(s, "purchase_order").filter((r) => r.fields.auto === true);
}

function linesOf(s: TestServer, po: string) {
  return live(s, "purchase_order_line")
    .filter((l) => l.fields.purchase_order_id === po)
    .map((l) => ({ part: l.fields.part_id, qty: l.fields.qty, price: l.fields.unit_price }));
}

describe("auto-PO (contracts §103.8)", () => {
  it("one draft per vendor and site per day, derived ids, nothing twice, the leads told once", async () => {
    const p = await plant();
    const { s } = p;
    // off: nothing
    await s.runtime.purchasing.runNow();
    expect(autoPos(s)).toEqual([]);
    const notices = scan(s, "notification").length;
    await setPurchasing(p, { [p.site]: { auto_po: true } });
    await s.runtime.purchasing.idle();
    const pos = autoPos(s);
    expect(pos).toHaveLength(2);
    const { day, start } = siteDay(s.clock.now(), "America/Los_Angeles");
    const forV = autoPoIds(p.site, p.v, day, start);
    const forW = autoPoIds(p.site, p.w, day, start);
    expect(pos.map((r) => r.entity_id).sort()).toEqual([forV.po, forW.po].sort());
    const po = s.runtime.authority.store.get("purchase_order", forV.po);
    expect(po?.fields).toMatchObject({ status: "draft", auto: true, vendor_id: p.v });
    expect(String(po?.fields.number)).toMatch(/^PO-\d+$/);
    expect(linesOf(s, forV.po)).toEqual([{ part: p.a, qty: 18, price: 2.5 }]);
    // the offer's price and minimum order
    expect(linesOf(s, forW.po)).toEqual([{ part: p.b, qty: 25, price: 1.9 }]);
    // C has no vendor: left out
    expect(live(s, "purchase_order_line").some((l) => l.fields.part_id === p.c)).toBe(false);
    // Contracts §110.3: the site's lead (the admin) is told once per PO the server drafted
    await s.runtime.notifier.idle();
    const told = scan(s, "notification").filter(
      (n) => n.cls === "editable" && n.fields.kind === "po_drafted",
    );
    expect(told.map((n) => `${n.fields.person_id}|${n.fields.entity_id}`).sort()).toEqual(
      [`${p.admin.person_id}|${forV.po}`, `${p.admin.person_id}|${forW.po}`].sort(),
    );
    expect(scan(s, "notification").length).toBe(notices + 2);
    // a second run, a second runner and a restart propose nothing new (no notice either)
    const seq = s.runtime.authority.seq_high;
    expect(await s.runtime.purchasing.runNow()).toEqual({
      statuses: 0,
      drafted: 0,
      lines: 0,
      refused: [],
    });
    const second = new PurchasingRule({
      state: () => s.runtime.authority.store,
      push: (writes) => s.runtime.instanceOps(writes),
      clock: s.clock,
      intervalMs: 0,
    });
    expect((await second.runNow()).drafted).toBe(0);
    expect(s.runtime.authority.seq_high).toBe(seq);
    const reopened = await s.reopen();
    servers.push(reopened);
    await reopened.runtime.purchasing.idle();
    expect(reopened.runtime.authority.seq_high).toBe(seq);
  });

  it("the very same ops again are answered op_id_reused; a removed line stays removed that day", async () => {
    const p = await plant();
    const { s } = p;
    // the plan another runner would push, taken before the first run
    const org = scan(s, "org")[0];
    const settings = org?.cls === "editable" ? (org.fields.settings as object) : {};
    await p.admin.node.localWrite({
      entity: "org",
      entity_id: org?.entity_id as string,
      kind: "update",
      payload: { settings: { ...settings, purchasing: { [p.site]: { auto_po: true } } } },
    });
    s.runtime.purchasing.mute(true);
    await push(s, p.admin);
    const planned = planAutoPo(s.runtime.authority.store, s.clock.now());
    expect(planned.map((st) => st.writes.length)).toEqual([2, 2]);
    s.runtime.purchasing.mute(false);
    await s.runtime.purchasing.runNow();
    for (const step of planned) {
      const res = await s.runtime.instanceOps(step.writes);
      expect(res.accepted).toEqual([]);
      expect(res.rejected.map((r) => r.reason)).toEqual(step.writes.map(() => "op_id_reused"));
    }
    // a manager removes A's line: the next runs leave it removed (A is short again, same day)
    const { day, start } = siteDay(s.clock.now(), "America/Los_Angeles");
    const ids = autoPoIds(p.site, p.v, day, start);
    await p.admin.node.localWrite({
      entity: "purchase_order_line",
      entity_id: ids.line(p.a, p.room),
      kind: "delete",
      payload: { deleted_at: s.clock.now() },
    });
    await push(s, p.admin);
    await s.runtime.purchasing.runNow();
    expect(linesOf(s, ids.po)).toEqual([]);
    // the next day: A again on that day's PO; B is still on order (its draft line), so not again
    s.clock.advance(DAY);
    await s.runtime.purchasing.runNow();
    const next = siteDay(s.clock.now(), "America/Los_Angeles");
    const tomorrow = autoPoIds(p.site, p.v, next.day, next.start);
    expect(linesOf(s, tomorrow.po)).toEqual([{ part: p.a, qty: 18, price: 2.5 }]);
    expect(autoPos(s).filter((r) => r.fields.vendor_id === p.w)).toHaveLength(1);
  });

  it("a day's PO that is no longer a draft takes nothing more; while muted nothing happens", async () => {
    const p = await plant();
    const { s } = p;
    await setPurchasing(p, { [p.site]: { auto_po: true } });
    const { day, start } = siteDay(s.clock.now(), "America/Los_Angeles");
    const ids = autoPoIds(p.site, p.v, day, start);
    await p.admin.node.localWrite({
      entity: "purchase_order",
      entity_id: ids.po,
      kind: "update",
      payload: { status: "approved" },
    });
    // C gets V as its vendor: short, but the day's PO of V is approved
    await p.admin.node.localWrite({
      entity: "part",
      entity_id: p.c,
      kind: "update",
      payload: { vendor_id: p.v },
    });
    await push(s, p.admin);
    await s.runtime.purchasing.runNow();
    expect(linesOf(s, ids.po)).toEqual([{ part: p.a, qty: 18, price: 2.5 }]);
    // muted (the seeder): a run does nothing even the next day
    s.clock.advance(DAY);
    const seq = s.runtime.authority.seq_high;
    await s.runtime.holdSideEffects(async () => {
      expect((await s.runtime.purchasing.runNow()).drafted).toBe(0);
      expect(s.runtime.authority.seq_high).toBe(seq);
    });
    await s.runtime.purchasing.idle();
    // released: the next day's PO of V takes C (A is on order on the approved PO)
    const next = siteDay(s.clock.now(), "America/Los_Angeles");
    expect(linesOf(s, autoPoIds(p.site, p.v, next.day, next.start).po)).toEqual([
      { part: p.c, qty: 20, price: 2.5 },
    ]);
  });
});

describe("auto-PO counts available (contracts §109.1)", () => {
  /** Part D (min 5, max 20, V's) with 10 on hand, and an open work order of the site. */
  async function withReservation(p: Plant) {
    const write = (entity: string, payload: Record<string, unknown>) =>
      p.admin.node.localWrite({ entity, kind: "create", payload });
    const d = (
      await write("part", {
        site_id: p.site,
        name: "Chain",
        code: "D-1",
        unit: "pc",
        min_qty: 5,
        max_qty: 20,
        unit_cost: 4,
        vendor_id: p.v,
      })
    ).entity_id;
    await p.admin.node.localWrite({
      entity: "inventory_movement",
      kind: "append",
      payload: { site_id: p.site, part_id: d, storeroom_id: p.room, delta: 10, reason: "receipt" },
    });
    const wo = (await write("work_order", { site_id: p.site, title: "Conveyor chain" })).entity_id;
    await push(p.s, p.admin);
    const reserve = async (qty: number) => {
      await write("part_reservation", {
        site_id: p.site,
        work_order_id: wo,
        part_id: d,
        storeroom_id: p.room,
        qty,
      });
      await push(p.s, p.admin);
    };
    return { d, wo, reserve };
  }

  it("a reservation lowers available: it triggers a run and the day's PO gets the part, ids unchanged", async () => {
    const p = await plant();
    const { s } = p;
    const { d, reserve } = await withReservation(p);
    await setPurchasing(p, { [p.site]: { auto_po: true } });
    const { day, start } = siteDay(s.clock.now(), "America/Los_Angeles");
    const ids = autoPoIds(p.site, p.v, day, start);
    // 10 on hand above the minimum of 5: not ordered
    expect(linesOf(s, ids.po)).toEqual([{ part: p.a, qty: 18, price: 2.5 }]);
    const seq = s.runtime.authority.seq_high;
    // reserving 8 leaves 2 available: the accepted reservation alone runs the rule
    await reserve(8);
    expect(s.runtime.authority.seq_high).toBeGreaterThan(seq + 1);
    expect(linesOf(s, ids.po)).toEqual([
      { part: p.a, qty: 18, price: 2.5 },
      { part: d, qty: 18, price: 4 },
    ]);
    expect(s.runtime.authority.store.get("purchase_order_line", ids.line(d, p.room))).toBeDefined();
    // the next run, a second runner and a restart propose nothing new
    const after = s.runtime.authority.seq_high;
    expect((await s.runtime.purchasing.runNow()).lines).toBe(0);
    const reopened = await s.reopen();
    servers.push(reopened);
    await reopened.runtime.purchasing.idle();
    expect(reopened.runtime.authority.seq_high).toBe(after);
  });

  it("the plan reads held, the ids do not depend on it; a removed work order releases it", async () => {
    const p = await plant();
    const { s } = p;
    const { d, wo, reserve } = await withReservation(p);
    s.runtime.purchasing.mute(true);
    const org = scan(s, "org")[0];
    const settings = org?.cls === "editable" ? (org.fields.settings as object) : {};
    await p.admin.node.localWrite({
      entity: "org",
      entity_id: org?.entity_id as string,
      kind: "update",
      payload: { settings: { ...settings, purchasing: { [p.site]: { auto_po: true } } } },
    });
    await push(s, p.admin);
    const lineIdsOf = () =>
      planAutoPo(s.runtime.authority.store, s.clock.now()).flatMap((st) =>
        st.writes.map((w) => [w.entity_id, w.payload.qty ?? null]),
      );
    const before = lineIdsOf();
    expect(before.some(([id]) => id === autoPoIdsNow(p, s).line(d, p.room))).toBe(false);
    await reserve(8);
    const held = lineIdsOf();
    expect(held).toContainEqual([autoPoIdsNow(p, s).line(d, p.room), 18]);
    // every id of the earlier plan is in the new one, unchanged
    for (const [id] of before) expect(held.map(([x]) => x)).toContain(id);
    // 7 more on hand: 9 available, above the minimum of 5 — nothing for D
    await p.admin.node.localWrite({
      entity: "inventory_movement",
      kind: "append",
      payload: { site_id: p.site, part_id: d, storeroom_id: p.room, delta: 7, reason: "receipt" },
    });
    await push(s, p.admin);
    expect(lineIdsOf().some(([id]) => id === autoPoIdsNow(p, s).line(d, p.room))).toBe(false);
    // back to 10 on hand, then the work order removed: nothing held, nothing to order
    await p.admin.node.localWrite({
      entity: "inventory_movement",
      kind: "append",
      payload: {
        site_id: p.site,
        part_id: d,
        storeroom_id: p.room,
        delta: -7,
        reason: "adjustment",
        note: "fix",
      },
    });
    await push(s, p.admin);
    expect(lineIdsOf()).toContainEqual([autoPoIdsNow(p, s).line(d, p.room), 18]);
    await p.admin.node.localWrite({
      entity: "work_order",
      entity_id: wo,
      kind: "delete",
      payload: {},
    });
    await push(s, p.admin);
    expect(lineIdsOf().some(([id]) => id === autoPoIdsNow(p, s).line(d, p.room))).toBe(false);
    // unmuted, the removal alone triggers nothing for D
    s.runtime.purchasing.mute(false);
    await s.runtime.purchasing.runNow();
    expect(live(s, "purchase_order_line").some((l) => l.fields.part_id === d)).toBe(false);
  });
});

function autoPoIdsNow(p: Plant, s: TestServer) {
  const { day, start } = siteDay(s.clock.now(), "America/Los_Angeles");
  return autoPoIds(p.site, p.v, day, start);
}

describe("the received states (contracts §103.8)", () => {
  it("receipts without the status: the server writes partly_received, then received, once", async () => {
    const p = await plant();
    const { s, admin } = p;
    const po = await admin.node.localWrite({
      entity: "purchase_order",
      kind: "create",
      payload: { site_id: p.site, vendor_id: p.v, status: "draft" },
    });
    const line = await admin.node.localWrite({
      entity: "purchase_order_line",
      kind: "create",
      payload: {
        site_id: p.site,
        purchase_order_id: po.entity_id,
        part_id: p.a,
        storeroom_id: p.room,
        qty: 10,
        unit_price: 2.5,
      },
    });
    for (const status of ["approved", "sent"]) {
      await admin.node.localWrite({
        entity: "purchase_order",
        entity_id: po.entity_id,
        kind: "update",
        payload: { status },
      });
    }
    await push(s, admin);
    const receive = async (qty: number) => {
      await admin.node.localWrite({
        entity: "inventory_movement",
        kind: "append",
        payload: {
          site_id: p.site,
          part_id: p.a,
          storeroom_id: p.room,
          delta: qty,
          reason: "receipt",
          unit_cost_at: 2.5,
          po_line_id: line.entity_id,
        },
      });
      await push(s, admin);
    };
    const statusOf = () =>
      s.runtime.authority.store.get("purchase_order", po.entity_id)?.fields.status;
    await receive(4);
    expect(statusOf()).toBe("partly_received");
    await receive(6);
    expect(statusOf()).toBe("received");
    const seq = s.runtime.authority.seq_high;
    await s.runtime.purchasing.runNow();
    const reopened = await s.reopen();
    servers.push(reopened);
    await reopened.runtime.purchasing.idle();
    expect(reopened.runtime.authority.seq_high).toBe(seq);
  });
});
