// The stock alerts on the server runtime (contracts §36; plan 4.3 item 6): two technicians take
// the last bearing offline and push one after the other — the second commit sees 0 → −1 and the
// site's managers and admins get one `stock_negative` each, never the technicians; a retried push
// (the same ops again) adds nothing. `stock_low` fires on the crossing of the minimum only, never
// for the person who moved the part, and a receipt above the minimum arms it again. A retract
// that drops the stock crosses like a movement. A restart replays the log without the hook, the
// sweep finds every notice in place and writes nothing; a notice that never landed (the rule
// silenced, as after a crash) is handed over once by the next sweep, unless it is older than the
// sweep's window.

import { type NotificationParams, storeroomIdBelow, ulid } from "@lkup/schema";
import { afterEach, describe, expect, it } from "vitest";
import { notificationLine } from "./notify-texts.ts";
import { SWEEP_WINDOW_MS, stockAlertIds } from "./stock-alerts.ts";
import { storeroomIdOf } from "./storerooms.ts";
import {
  createTestServer,
  FIRST_INVITE,
  inviteFor,
  mainSiteId,
  pairClient,
  type TestClient,
  type TestServer,
} from "./testkit.ts";

const servers: TestServer[] = [];
async function server(): Promise<TestServer> {
  const s = await createTestServer();
  servers.push(s);
  return s;
}
afterEach(async () => {
  for (const s of servers.splice(0)) {
    await s.runtime.stockAlerts.idle();
    await s.runtime.notifier.idle();
    s.destroy();
  }
});

async function settle(s: TestServer): Promise<void> {
  await s.runtime.stockAlerts.idle();
  await s.runtime.notifier.idle();
}

function notices(s: TestServer, kind?: string) {
  return [...s.runtime.authority.store.scan("notification")]
    .filter((n) => n.cls === "editable" && (kind === undefined || n.fields.kind === kind))
    .sort((a, b) => (a.entity_id < b.entity_id ? -1 : 1));
}

function movementRows(s: TestServer) {
  return [...s.runtime.authority.store.scan("inventory_movement")].filter((r) => r.cls === "row");
}

interface Plant {
  admin: TestClient;
  mia: TestClient;
  tom: TestClient;
  luis: TestClient;
  site: string;
  storeroom: string;
  part: string;
  wo: string;
}

/** A manager and two technicians, a part with a minimum, and an open work order. */
async function plant(s: TestServer, minQty: number | null = 2): Promise<Plant> {
  const admin = await pairClient(s, FIRST_INVITE);
  const mia = await pairClient(s, (await inviteFor(admin, "Mia Manager", "manager")).code);
  const tom = await pairClient(s, (await inviteFor(admin, "Tom Tech", "technician")).code);
  const luis = await pairClient(s, (await inviteFor(admin, "Luis Tech", "technician")).code);
  const site = mainSiteId(s);
  const part = await admin.node.localWrite({
    entity: "part",
    kind: "create",
    payload: {
      site_id: site,
      name: "Bearing 6205-2RS",
      code: "P-0007",
      unit: "pc",
      unit_cost: 12.5,
      min_qty: minQty,
      bin: "A-01",
    },
  });
  const wo = await admin.node.localWrite({
    entity: "work_order",
    kind: "create",
    payload: { site_id: site, title: "Rotor bearing", status: "open" },
  });
  expect((await admin.sync()).push?.rejected).toEqual([]);
  await settle(s);
  for (const c of [mia, tom, luis]) await c.sync();
  return {
    admin,
    mia,
    tom,
    luis,
    site,
    storeroom: storeroomIdOf(site),
    part: part.entity_id,
    wo: wo.entity_id,
  };
}

async function move(
  s: TestServer,
  who: TestClient,
  p: Plant,
  delta: number,
  reason: string,
  extra: Record<string, unknown> = {},
): Promise<string> {
  const op = await who.node.localWrite({
    entity: "inventory_movement",
    kind: "append",
    payload: {
      site_id: p.site,
      part_id: p.part,
      storeroom_id: p.storeroom,
      delta,
      reason,
      unit_cost_at: 12.5,
      ...extra,
    },
  });
  const out = await who.sync();
  expect(out.push?.rejected, `${reason} ${delta}`).toEqual([]);
  await settle(s);
  return op.op_id;
}

describe("stock alerts (contracts §36)", () => {
  it("two offline consumptions of the last unit: one stock_negative per lead, never the technicians; a retried push adds nothing", async () => {
    const s = await server();
    const p = await plant(s, null);
    await move(s, p.admin, p, 1, "receipt", { note: "Opening stock" });
    const events: unknown[] = [];
    s.runtime.stockAlerts.onChanged((e) => events.push(e));

    // Both phones take the bearing while offline: the queues hold one movement each.
    const first = await p.tom.node.localWrite({
      entity: "inventory_movement",
      kind: "append",
      payload: {
        site_id: p.site,
        part_id: p.part,
        storeroom_id: p.storeroom,
        delta: -1,
        reason: "consumption",
        work_order_id: p.wo,
        unit_cost_at: 12.5,
      },
    });
    const second = await p.luis.node.localWrite({
      entity: "inventory_movement",
      kind: "append",
      payload: {
        site_id: p.site,
        part_id: p.part,
        storeroom_id: p.storeroom,
        delta: -1,
        reason: "consumption",
        work_order_id: p.wo,
        unit_cost_at: 12.5,
      },
    });
    const luisOps = p.luis.node.pendingOps();
    expect((await p.tom.sync()).push?.rejected).toEqual([]);
    expect((await p.luis.sync()).push?.rejected).toEqual([]);
    await settle(s);

    // Both movements landed once each; the stock is −1.
    const rows = movementRows(s).filter((r) => r.fields.reason === "consumption");
    expect(rows.map((r) => r.op_id).sort()).toEqual([first.op_id, second.op_id].sort());
    expect(events).toEqual([
      expect.objectContaining({ movement_op_id: first.op_id, before: 1, after: 0, kinds: [] }),
      expect.objectContaining({
        movement_op_id: second.op_id,
        before: 0,
        after: -1,
        kinds: ["stock_negative"],
      }),
    ]);

    // One notice per lead (the administrator and Mia), with the derived ids; none for Tom or Luis.
    const negative = notices(s, "stock_negative");
    const at = Number(rows.find((r) => r.op_id === second.op_id)?.fields.at);
    const ids = stockAlertIds(p.part, p.storeroom, second.op_id, "stock_negative", at);
    expect(negative.map((n) => n.entity_id).sort()).toEqual(
      [ids.notification(p.admin.person_id), ids.notification(p.mia.person_id)].sort(),
    );
    expect(negative.map((n) => n.fields.person_id).sort()).toEqual(
      [p.admin.person_id, p.mia.person_id].sort(),
    );
    for (const n of negative) {
      expect(n.fields).toMatchObject({
        entity: "part",
        entity_id: p.part,
        read_at: null,
        params: {
          number: "P-0007",
          title: "Bearing 6205-2RS",
          stock: "-1",
          unit: "pc",
          minimum: null,
          wo_number: "WO-1",
          movement_op_id: second.op_id,
        },
      });
    }
    expect(notices(s, "stock_low")).toEqual([]);

    // The stand's dropped response: Luis pushes the same ops again → the original receipts,
    // no new row, no new notice.
    const seq = s.runtime.authority.seq_high;
    const res = await p.luis.fetch("/sync/push", {
      method: "POST",
      body: JSON.stringify({ epoch: p.luis.node.epoch ?? undefined, ops: luisOps }),
    });
    expect(res.status).toBe(200);
    await settle(s);
    expect(s.runtime.authority.seq_high).toBe(seq);
    expect(movementRows(s)).toHaveLength(3);
    expect(notices(s, "stock_negative")).toHaveLength(2);
    // Nothing more for the sweep either.
    expect(await s.runtime.stockAlerts.runNow()).toBe(0);
    expect(s.runtime.authority.seq_high).toBe(seq);
  });

  it("stock_low on the crossing of the minimum only, never for the actor; a receipt arms it again", async () => {
    const s = await server();
    const p = await plant(s, 2);
    await move(s, p.mia, p, 3, "receipt");
    expect(notices(s)).toEqual([]);

    // 3 → 2: at the minimum, not below.
    await move(s, p.tom, p, -1, "consumption", { work_order_id: p.wo });
    expect(notices(s, "stock_low")).toEqual([]);
    // 2 → 1: the crossing; the leads are told, Tom is not.
    const crossing = await move(s, p.tom, p, -1, "consumption", { work_order_id: p.wo });
    let low = notices(s, "stock_low");
    expect(low.map((n) => n.fields.person_id).sort()).toEqual(
      [p.admin.person_id, p.mia.person_id].sort(),
    );
    expect(low[0]?.fields.params).toMatchObject({
      number: "P-0007",
      stock: "1",
      minimum: "2",
      wo_number: "WO-1",
      movement_op_id: crossing,
    });
    // 1 → 0: still below, nothing new; 0 → −1: stock_negative, not another stock_low.
    await move(s, p.luis, p, -1, "consumption", { work_order_id: p.wo });
    expect(notices(s, "stock_low")).toHaveLength(2);
    await move(s, p.luis, p, -1, "consumption", { work_order_id: p.wo });
    expect(notices(s, "stock_low")).toHaveLength(2);
    expect(
      notices(s, "stock_negative")
        .map((n) => n.fields.person_id)
        .sort(),
    ).toEqual([p.admin.person_id, p.mia.person_id].sort());

    // Mia receives 4 (−1 → 3) and her own adjustment takes it to 1: the crossing tells the
    // administrator, never Mia herself.
    await move(s, p.mia, p, 4, "receipt");
    await move(s, p.mia, p, -2, "adjustment", { note: "Two were damaged" });
    low = notices(s, "stock_low");
    expect(low).toHaveLength(3);
    expect(low.filter((n) => n.fields.person_id === p.mia.person_id)).toHaveLength(1);
    expect(low.filter((n) => n.fields.person_id === p.admin.person_id)).toHaveLength(2);
    // A crossing of both lines in one movement (1 → −1 with a minimum of 2 is no minimum
    // crossing; 3 → −1 is): receipt to 3, then take 4.
    await move(s, p.mia, p, 2, "receipt");
    await move(s, p.tom, p, -4, "consumption", { work_order_id: p.wo });
    expect(notices(s, "stock_low")).toHaveLength(5);
    expect(notices(s, "stock_negative")).toHaveLength(4);
  });

  it("contracts §122.5: an opening stock the parts import wrote as an adjustment is stock like a receipt was — it arms the alert", async () => {
    const s = await server();
    const p = await plant(s, 2);
    await move(s, p.mia, p, 3, "adjustment", { note: "Opening stock" });
    expect(notices(s)).toEqual([]);
    // 3 → 1: the crossing, told to the leads (Tom is the actor).
    await move(s, p.tom, p, -2, "consumption", { work_order_id: p.wo });
    expect(notices(s, "stock_low")).toHaveLength(2);
    // A second import brings 4 more (1 → 5): the alert is armed again, the next crossing tells again.
    await move(s, p.mia, p, 4, "adjustment", { note: "Opening stock" });
    expect(notices(s, "stock_low")).toHaveLength(2);
    await move(s, p.tom, p, -4, "consumption", { work_order_id: p.wo });
    expect(notices(s, "stock_low")).toHaveLength(4);
  });

  it("contracts §72.1: a part with a maximum says how many to order to reach it", async () => {
    const s = await server();
    const p = await plant(s, 2);
    await p.admin.node.localWrite({
      entity: "part",
      entity_id: p.part,
      kind: "update",
      payload: { max_qty: 10 },
    });
    expect((await p.admin.sync()).push?.rejected).toEqual([]);
    await move(s, p.mia, p, 3, "receipt");
    await move(s, p.tom, p, -2, "consumption", { work_order_id: p.wo });
    const low = notices(s, "stock_low");
    expect(low).toHaveLength(2);
    expect(low[0]?.fields.params).toMatchObject({
      stock: "1",
      minimum: "2",
      maximum: "10",
      reorder: "9",
    });
  });

  it("contracts §76.1: an org-wide part crosses per site and tells that site's leads, naming the site", async () => {
    const s = await server();
    const admin = await pairClient(s, FIRST_INVITE);
    const site = mainSiteId(s);
    const org = (await (await admin.fetch("/api/admin/plant")).json()) as { org: { id: string } };
    s.clock.advance(1000);
    const now = s.clock.now();
    const siteB = ulid(now);
    const seeded = await s.runtime.instanceOps([
      {
        entity: "site",
        entity_id: siteB,
        kind: "create",
        payload: {
          org_id: org.org.id,
          name: "Plant B",
          timezone: "UTC",
          locale: "en-US",
          currency: "USD",
          created_at: now,
          updated_at: now,
        },
      },
    ]);
    expect(seeded.rejected).toEqual([]);
    await s.runtime.storerooms.runNow();
    const mia = await pairClient(s, (await inviteFor(admin, "Mia Manager", "manager")).code);
    const bea = await inviteFor(admin, "Bea Manager", "manager", siteB);
    const beaClient = await pairClient(s, bea.code);
    const tom = await pairClient(s, (await inviteFor(admin, "Tom Tech", "technician")).code);
    const ben = await pairClient(s, (await inviteFor(admin, "Ben Tech", "technician", siteB)).code);
    // the admin makes one part for both plants: minimum 2 at each
    const part = await admin.node.localWrite({
      entity: "part",
      kind: "create",
      payload: { site_id: null, name: "Bearing 6204", unit: "pc", min_qty: 2 },
    });
    expect((await admin.sync()).push?.rejected).toEqual([]);
    await settle(s);
    const at = (siteId: string): Plant => ({
      admin,
      mia,
      tom,
      luis: ben,
      site: siteId,
      storeroom: storeroomIdOf(siteId),
      part: part.entity_id,
      wo: "",
    });
    for (const c of [mia, beaClient, tom, ben]) await c.sync();
    await move(s, mia, at(site), 5, "receipt");
    await move(s, beaClient, at(siteB), 3, "receipt");
    // B goes to 1 (below 2) while A keeps 5: one stock_low, to B's lead (the admin has no
    // membership at B), named B
    await move(s, ben, at(siteB), -2, "consumption");
    const low = notices(s, "stock_low");
    expect(low.map((n) => n.fields.person_id)).toEqual([bea.person_id]);
    expect(low[0]?.fields.params).toMatchObject({ stock: "1", minimum: "2", site: "Plant B" });
    // the line the bot and the email send names the site (EN and ES)
    const params = low[0]?.fields.params as NotificationParams;
    expect(notificationLine("en", "stock_low", params)).toBe(
      "P-0001 Bearing 6204 is below its minimum at Plant B: 1 of 2 in stock",
    );
    expect(notificationLine("es", "stock_low", params)).toContain("en Plant B");
    // A's stock is its own: 5 → 1 crosses at A and tells A's leads
    await move(s, tom, at(site), -4, "consumption");
    const atA = notices(s, "stock_low").filter((n) => !low.includes(n));
    expect(atA.map((n) => n.fields.person_id).sort()).toEqual(
      [admin.person_id, mia.person_id].sort(),
    );
    // named after the main site, not B
    expect(atA[0]?.fields.params).toMatchObject({
      stock: "1",
      minimum: "2",
      site: expect.any(String),
    });
    expect(atA[0]?.fields.params).not.toMatchObject({ site: "Plant B" });
  });

  it("contracts §94.1–94.2: an org-wide part's limits at a site decide its crossings there; a part being merged says nothing", async () => {
    const s = await server();
    const admin = await pairClient(s, FIRST_INVITE);
    const site = mainSiteId(s);
    const org = (await (await admin.fetch("/api/admin/plant")).json()) as { org: { id: string } };
    s.clock.advance(1000);
    const now = s.clock.now();
    const siteB = ulid(now);
    const seeded = await s.runtime.instanceOps([
      {
        entity: "site",
        entity_id: siteB,
        kind: "create",
        payload: {
          org_id: org.org.id,
          name: "Plant B",
          timezone: "UTC",
          locale: "en-US",
          currency: "USD",
          created_at: now,
          updated_at: now,
        },
      },
    ]);
    expect(seeded.rejected).toEqual([]);
    await s.runtime.storerooms.runNow();
    const mia = await pairClient(s, (await inviteFor(admin, "Mia Manager", "manager")).code);
    const bea = await inviteFor(admin, "Bea Manager", "manager", siteB);
    const beaClient = await pairClient(s, bea.code);
    const tom = await pairClient(s, (await inviteFor(admin, "Tom Tech", "technician")).code);
    const ben = await pairClient(s, (await inviteFor(admin, "Ben Tech", "technician", siteB)).code);
    // one part for both plants: minimum 2, maximum 10 — but B keeps 5 to 20
    const part = await admin.node.localWrite({
      entity: "part",
      kind: "create",
      payload: { site_id: null, name: "Bearing 6204", unit: "pc", min_qty: 2, max_qty: 10 },
    });
    expect((await admin.sync()).push?.rejected).toEqual([]);
    await beaClient.sync();
    await beaClient.node.localWrite({
      entity: "part_site_limits",
      kind: "create",
      payload: { site_id: siteB, part_id: part.entity_id, min_qty: 5, max_qty: 20 },
    });
    expect((await beaClient.sync()).push?.rejected).toEqual([]);
    await settle(s);
    const at = (siteId: string, partId = part.entity_id): Plant => ({
      admin,
      mia,
      tom,
      luis: ben,
      site: siteId,
      storeroom: storeroomIdOf(siteId),
      part: partId,
      wo: "",
    });
    for (const c of [mia, tom, ben]) await c.sync();
    await move(s, mia, at(site), 6, "receipt");
    await move(s, beaClient, at(siteB), 6, "receipt");
    // A: 6 → 4 stays above its minimum of 2; B: 6 → 4 drops below B's 5
    await move(s, tom, at(site), -2, "consumption");
    expect(notices(s, "stock_low")).toEqual([]);
    await move(s, ben, at(siteB), -2, "consumption");
    const low = notices(s, "stock_low");
    expect(low.map((n) => n.fields.person_id)).toEqual([bea.person_id]);
    expect(low[0]?.fields.params).toMatchObject({
      stock: "4",
      minimum: "5",
      maximum: "20",
      reorder: "16",
      site: "Plant B",
    });
    // a duplicate being merged into the shared part: its stock moving away tells nobody
    const dup = await admin.node.localWrite({
      entity: "part",
      kind: "create",
      payload: { site_id: site, name: "Bearing 6204 (old)", unit: "pc", min_qty: 3 },
    });
    expect((await admin.sync()).push?.rejected).toEqual([]);
    await mia.sync();
    await move(s, mia, at(site, dup.entity_id), 4, "receipt");
    await admin.node.localWrite({
      entity: "part",
      entity_id: dup.entity_id,
      kind: "update",
      payload: { merged_into_id: part.entity_id },
    });
    expect((await admin.sync()).push?.rejected).toEqual([]);
    await mia.sync();
    const before = notices(s).length;
    await move(s, mia, at(site, dup.entity_id), -4, "adjustment", { note: "Merged into P-0001" });
    expect(notices(s).length).toBe(before);
  });

  it("contracts §100.9: the crossing is the site's total over its storerooms; a transfer says nothing", async () => {
    const s = await server();
    const p = await plant(s, 2);
    const crib = storeroomIdBelow(p.storeroom);
    await p.admin.node.localWrite({
      entity: "storeroom",
      entity_id: crib,
      kind: "create",
      payload: { site_id: p.site, name: "Line 2 crib", code: "L2" },
    });
    expect((await p.admin.sync()).push?.rejected).toEqual([]);
    for (const c of [p.mia, p.tom]) await c.sync();
    await move(s, p.admin, p, 5, "receipt");
    // 4 of 5 to the crib: the main storeroom drops to 1 (below the minimum), the site stays at 5
    const transfer = ulid(s.clock.now());
    for (const [room, delta] of [
      [p.storeroom, -4],
      [crib, 4],
    ] as const) {
      await p.mia.node.localWrite({
        entity: "inventory_movement",
        kind: "append",
        payload: {
          site_id: p.site,
          part_id: p.part,
          storeroom_id: room,
          delta,
          reason: "transfer",
          transfer_id: transfer,
        },
      });
    }
    expect((await p.mia.sync()).push?.rejected).toEqual([]);
    await settle(s);
    expect(notices(s)).toHaveLength(0);
    // 3 from the crib: the site at 2 — at the minimum, not below it
    await move(s, p.tom, p, -3, "consumption", { storeroom_id: crib, work_order_id: p.wo });
    expect(notices(s)).toHaveLength(0);
    // the last one of the main storeroom: the site at 1 — below
    await move(s, p.tom, p, -1, "consumption", { work_order_id: p.wo });
    const low = notices(s, "stock_low");
    expect(low.map((n) => n.fields.person_id).sort()).toEqual(
      [p.admin.node.activeActor, p.mia.node.activeActor].sort(),
    );
    expect((low[0]?.fields.params as NotificationParams | undefined)?.stock).toBe("1");
    // two more from the crib (it holds 1): the site at −1 — negative once
    await move(s, p.tom, p, -2, "consumption", { storeroom_id: crib, work_order_id: p.wo });
    expect(notices(s, "stock_negative")).toHaveLength(2);
    // a restart's sweep agrees and writes nothing more
    expect(await s.runtime.stockAlerts.runNow()).toBe(0);
  });

  it("a retract that drops the stock crosses like a movement; a restart and the sweep write nothing twice", async () => {
    const s = await server();
    const p = await plant(s, 2);
    const receipt = await move(s, p.mia, p, 3, "receipt");
    await move(s, p.tom, p, -1, "consumption", { work_order_id: p.wo });
    // Mia retracts the receipt: 2 → −1, both crossings, told to the administrator only.
    const row = movementRows(s).find((r) => r.op_id === receipt);
    if (!row) throw new Error("no receipt row");
    await p.mia.node.localWrite({
      entity: "inventory_movement",
      kind: "retract",
      payload: { ...row.fields, retracts: row.entity_id },
    });
    expect((await p.mia.sync()).push?.rejected).toEqual([]);
    await settle(s);
    expect(notices(s, "stock_low").map((n) => n.fields.person_id)).toEqual([p.admin.person_id]);
    expect(notices(s, "stock_negative").map((n) => n.fields.person_id)).toEqual([
      p.admin.person_id,
    ]);
    const before = notices(s).map((n) => n.entity_id);

    // A restart replays the log without the hook; the sweep finds every notice in place.
    const reopened = await s.reopen();
    servers.splice(servers.indexOf(s), 1, reopened);
    await reopened.runtime.stockAlerts.idle();
    await reopened.runtime.notifier.idle();
    expect(notices(reopened).map((n) => n.entity_id)).toEqual(before);
    const seq = reopened.runtime.authority.seq_high;
    const [a, b] = await Promise.all([
      reopened.runtime.stockAlerts.runNow(),
      reopened.runtime.stockAlerts.runNow(),
    ]);
    expect(a + b).toBe(0);
    await reopened.runtime.notifier.idle();
    expect(reopened.runtime.authority.seq_high).toBe(seq);
  });

  it("the sweep hands over a notice that never landed, once, and leaves old crossings alone", async () => {
    const s = await server();
    const p = await plant(s, 2);
    await move(s, p.mia, p, 2, "receipt");
    // The rule is silent while the crossing commits (a crash between the commit and the notice).
    s.runtime.stockAlerts.mute(true);
    const crossing = await move(s, p.tom, p, -1, "consumption", { work_order_id: p.wo });
    s.runtime.stockAlerts.mute(false);
    expect(notices(s)).toEqual([]);

    expect(await s.runtime.stockAlerts.runNow()).toBe(2);
    await settle(s);
    const low = notices(s, "stock_low");
    expect(low.map((n) => n.fields.person_id).sort()).toEqual(
      [p.admin.person_id, p.mia.person_id].sort(),
    );
    expect(low.every((n) => (n.fields.params as { movement_op_id: string }).movement_op_id)).toBe(
      true,
    );
    expect(low[0]?.fields.params).toMatchObject({ movement_op_id: crossing });
    expect(await s.runtime.stockAlerts.runNow()).toBe(0);

    // Another silent crossing, older than the window when the sweep runs: not news.
    await move(s, p.mia, p, 2, "receipt");
    s.runtime.stockAlerts.mute(true);
    await move(s, p.tom, p, -2, "consumption", { work_order_id: p.wo });
    s.runtime.stockAlerts.mute(false);
    s.clock.advance(SWEEP_WINDOW_MS + 60_000);
    expect(await s.runtime.stockAlerts.runNow()).toBe(0);
    expect(notices(s, "stock_low")).toHaveLength(2);
  });
});
