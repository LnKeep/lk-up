// Rounds from a PM schedule (contracts §62.2): a schedule with extra assets generates one work
// order for all of them, its `work_order_asset` rows in the same batch with ids derived from the
// work order and the position — a restart or a second runner proposes the very same ops and the
// authority logs nothing twice; an asset deleted since is left out.

import { correctiveWorkOrderId, roundAssetRowKey } from "@lkup/sync";
import { afterEach, describe, expect, it } from "vitest";
import { outOfLimitsIds } from "./out-of-limits.ts";
import { derivedUlid, PmGenerator, pmWorkOrderId } from "./pm.ts";
import { pmRoundAssets } from "./pm-rounds.ts";
import {
  createTestServer,
  FIRST_INVITE,
  mainSiteId,
  pairClient,
  type TestClient,
  type TestServer,
} from "./testkit.ts";

const DAY = 86_400_000;

const servers: TestServer[] = [];
async function server(): Promise<TestServer> {
  const s = await createTestServer();
  servers.push(s);
  return s;
}
afterEach(async () => {
  for (const s of servers.splice(0)) {
    await s.runtime.pm.settled();
    s.destroy();
  }
});

async function write(
  admin: TestClient,
  entity: string,
  kind: "create" | "update" | "delete",
  payload: Record<string, unknown>,
  entity_id?: string,
): Promise<string> {
  const op = await admin.node.localWrite({
    entity,
    kind,
    payload,
    ...(entity_id ? { entity_id } : {}),
  });
  const out = await admin.sync();
  expect(out.push?.rejected).toEqual([]);
  return op.entity_id;
}

function roundRows(s: TestServer, workOrderId: string) {
  return [...s.runtime.authority.store.scan("work_order_asset")]
    .filter((r) => r.fields.work_order_id === workOrderId)
    .map((r) => ({ id: r.entity_id, asset_id: r.fields.asset_id, position: r.fields.position }))
    .sort((a, b) => Number(a.position) - Number(b.position));
}

function rejectedOps(s: TestServer): number {
  return (
    s.runtime.db.get<{ n: number }>(
      "SELECT count(*) AS n FROM ops WHERE json_extract(result, '$.status') = 'rejected'",
    )?.n ?? -1
  );
}

describe("PM rounds (contracts §62.2)", () => {
  it("a schedule over three fillers generates one work order with two listed assets, in order, ids derived; a second runner and a restart add nothing", async () => {
    let s = await server();
    const admin = await pairClient(s, FIRST_INVITE);
    const site = mainSiteId(s);
    const asset = (name: string) => write(admin, "asset", "create", { site_id: site, name });
    const f1 = await asset("Filler 1");
    const f2 = await asset("Filler 2");
    const f3 = await asset("Filler 3");
    const start = s.clock.now() + 2 * DAY;
    const id = await write(admin, "pm_schedule", "create", {
      site_id: site,
      asset_id: f1,
      asset_ids: [f3, f2],
      title: "Filler round",
      interval_count: 1,
      interval_unit: "week",
      start_at: start,
      lead_days: 3,
      checklist: { version: 1, items: [{ id: "g", label: "Guard intact?", kind: "pass_fail" }] },
    });
    await s.runtime.pm.settled();

    const woId = pmWorkOrderId(id, start);
    const ofSchedule = () =>
      [...s.runtime.authority.store.scan("work_order")].filter((w) => w.fields.source_pm_id === id);
    expect(ofSchedule().map((w) => w.entity_id)).toEqual([woId]);
    expect(ofSchedule()[0]?.fields.asset_id).toBe(f1);
    expect(roundRows(s, woId)).toEqual([
      { id: derivedUlid(start, roundAssetRowKey(woId, 1)), asset_id: f3, position: 1 },
      { id: derivedUlid(start, roundAssetRowKey(woId, 2)), asset_id: f2, position: 2 },
    ]);
    // one batch: the work order, its assets, then the schedule's bookkeeping
    const log = s.runtime.authority.log
      .filter((e) => e.op.entity === "work_order_asset" || e.op.entity_id === woId)
      .map((e) => [e.op.entity, e.op.kind]);
    expect(log).toEqual([
      ["work_order", "create"],
      ["work_order_asset", "create"],
      ["work_order_asset", "create"],
    ]);
    // the export lists every asset of the round (contracts §62.5)
    const code = (id: string) => String(s.runtime.authority.store.get("asset", id)?.fields.code);
    const csv = new TextDecoder().decode(
      await (await admin.fetch("/api/export/work-orders.csv")).arrayBuffer(),
    );
    const lines = csv.replace(/^\uFEFF/, "").split("\r\n");
    const header = lines[0]?.split(",") ?? [];
    // contracts §122.13: `gl_code` follows `id`; §169.5: `quick_fix` closes the row
    const line = lines.find((l) => l.endsWith(`${woId},,`))?.split(",") ?? [];
    expect(line[header.indexOf("asset_codes")]).toBe(`${code(f1)};${code(f3)};${code(f2)}`);
    // the device receives the rows with the work order
    await admin.sync();
    expect(
      admin.node.replica.get("work_order_asset", roundRows(s, woId)[0]?.id ?? ""),
    ).toBeTruthy();

    const before = s.runtime.authority.seq_high;
    const other = new PmGenerator({
      state: () => s.runtime.authority.store,
      push: (writes) => s.runtime.instanceOps(writes),
      clock: s.clock,
      intervalMs: 0,
    });
    const [a, b] = await Promise.all([s.runtime.pm.runNow(), other.runNow()]);
    expect(a.generated + b.generated).toBe(0);
    expect(s.runtime.authority.seq_high).toBe(before);
    s = await s.reopen();
    servers.push(s);
    await s.runtime.pm.settled();
    expect(s.runtime.authority.seq_high).toBe(before);
    expect(rejectedOps(s)).toBe(0);
  });

  it("an asset deleted, moved or made the main one since is left out of the next round", async () => {
    const s = await server();
    const admin = await pairClient(s, FIRST_INVITE);
    const site = mainSiteId(s);
    const asset = (name: string) => write(admin, "asset", "create", { site_id: site, name });
    const f1 = await asset("Filler 1");
    const f2 = await asset("Filler 2");
    const f3 = await asset("Filler 3");
    await write(admin, "asset", "delete", { deleted_at: s.clock.now() }, f3);
    const store = s.runtime.authority.store;
    expect(pmRoundAssets(store, { site_id: site, asset_id: f1, asset_ids: [f2, f3] })).toEqual([
      f2,
    ]);
    expect(pmRoundAssets(store, { site_id: site, asset_id: f2, asset_ids: [f2] })).toEqual([]);
    expect(pmRoundAssets(store, { site_id: "other", asset_id: f1, asset_ids: [f2] })).toEqual([]);
    expect(pmRoundAssets(store, { site_id: site, asset_id: f1, asset_ids: null })).toEqual([]);
  });

  it("a Fail on asset 3 of a round makes the corrective for asset 3 (its id carries the asset); a Fail on the main asset keeps the old id (contracts §62.4)", async () => {
    const s = await server();
    const admin = await pairClient(s, FIRST_INVITE);
    const site = mainSiteId(s);
    const asset = (name: string) => write(admin, "asset", "create", { site_id: site, name });
    const f1 = await asset("Filler 1");
    const f2 = await asset("Filler 2");
    const f3 = await asset("Filler 3");
    const start = s.clock.now() + DAY;
    const id = await write(admin, "pm_schedule", "create", {
      site_id: site,
      asset_id: f1,
      asset_ids: [f2, f3],
      title: "Filler round",
      interval_count: 1,
      interval_unit: "week",
      start_at: start,
      lead_days: 3,
      checklist: {
        version: 1,
        items: [{ id: "g", label: "Guard intact?", kind: "pass_fail", fail_creates_wo: true }],
      },
    });
    await s.runtime.pm.settled();
    const woId = pmWorkOrderId(id, start);
    await admin.sync();
    const fail = async (assetId: string | null) => {
      const op = await admin.node.localWrite({
        entity: "checklist_result",
        kind: "append",
        payload: { work_order_id: woId, item_id: "g", pass: false, asset_id: assetId },
      });
      expect((await admin.sync()).push?.rejected).toEqual([]);
      await s.runtime.outOfLimits.idle();
      const row = s.runtime.authority.store.get("checklist_result", op.entity_id);
      return { opId: op.op_id, at: Number(row?.fields.at) };
    };
    const third = await fail(f3);
    const ids = outOfLimitsIds(woId, "g", third.opId, third.at, f3);
    expect(await correctiveWorkOrderId(woId, "g", third.opId, third.at, f3)).toBe(ids.work_order);
    expect(ids.work_order).not.toBe(outOfLimitsIds(woId, "g", third.opId, third.at).work_order);
    expect(s.runtime.authority.store.get("work_order", ids.work_order)?.fields).toMatchObject({
      type: "corrective",
      asset_id: f3,
      title: "Failed: Guard intact? — Filler 3",
      source_work_order_id: woId,
    });
    s.clock.advance(1000);
    const main = await fail(null);
    const old = outOfLimitsIds(woId, "g", main.opId, main.at);
    expect(s.runtime.authority.store.get("work_order", old.work_order)?.fields).toMatchObject({
      asset_id: f1,
      title: "Failed: Guard intact? — Filler 1",
    });
    expect(rejectedOps(s)).toBe(0);
  });
});
