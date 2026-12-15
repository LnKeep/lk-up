// The floor-only figures and the repeat rule's inputs on the device (contracts §169.2, §169.4): the
// route's answer read defensively, the hidden number per machine, a manager's own floor-only rows
// dropped so none is counted twice, and where «make a work order» goes.

import { type Actor, canWrite } from "@lkup/schema";
import type { EditableState } from "@lkup/sync";
import { describe, expect, it } from "vitest";
import {
  type FloorRemarkSite,
  fetchFloorRemarks,
  hiddenByMachine,
  leadSitesOf,
  repeatContextOf,
  repeatRemarksOf,
  repeatWorkOrderPath,
} from "./floor-remarks.ts";

function editable(entity: string, id: string, fields: Record<string, unknown>): EditableState {
  return { cls: "editable", entity, entity_id: id, fields, _clocks: {} } as EditableState;
}

const reply =
  (body: unknown, status = 200) =>
  async () =>
    new Response(JSON.stringify(body), { status });

describe("fetchFloorRemarks (contracts §169.2)", () => {
  it("reads the sites' numbers and nothing else", async () => {
    const got = await fetchFloorRemarks(
      reply({
        sites: [
          { site_id: "S1", date: "2026-10-22", today: 2, machines: { M1: 3, M2: 0, M3: "x" } },
          { site_id: "S2", today: "many", machines: null, extra: "ignored" },
          null,
          { today: 4 },
        ],
      }),
    );
    expect(got).toEqual([
      { site_id: "S1", date: "2026-10-22", today: 2, machines: { M1: 3 } },
      { site_id: "S2", date: "", today: 0, machines: {} },
    ]);
  });

  it("is null when the server cannot say: refused, an older server, offline, nonsense", async () => {
    expect(await fetchFloorRemarks(reply({ error: "forbidden" }, 403))).toBeNull();
    expect(await fetchFloorRemarks(reply({ error: "not_found" }, 404))).toBeNull();
    expect(await fetchFloorRemarks(reply({ sites: "no" }))).toBeNull();
    expect(
      await fetchFloorRemarks(async () => {
        throw new TypeError("offline");
      }),
    ).toBeNull();
    expect(
      await fetchFloorRemarks(async () => new Response("not json", { status: 200 })),
    ).toBeNull();
  });

  it("asks with the session and without a cache", async () => {
    let seen: { url: string; init?: RequestInit } | null = null;
    await fetchFloorRemarks(async (url, init) => {
      seen = { url, init };
      return new Response(JSON.stringify({ sites: [] }));
    });
    expect(seen).not.toBeNull();
    expect((seen as unknown as { url: string }).url).toContain("/api/floor-remarks");
    expect((seen as unknown as { init: RequestInit }).init.cache).toBe("no-store");
  });
});

describe("the hidden number and the remarks the rule reads", () => {
  it("sums the machines' numbers over the sites", () => {
    const sites: FloorRemarkSite[] = [
      { site_id: "S1", date: "d", today: 0, machines: { M1: 2, M2: 1 } },
      { site_id: "S2", date: "d", today: 0, machines: { M1: 1 } },
    ];
    expect(hiddenByMachine(sites)).toEqual(
      new Map([
        ["M1", 3],
        ["M2", 1],
      ]),
    );
    expect(hiddenByMachine(null)).toEqual(new Map());
  });

  it("drops a lead site's own floor-only rows (the server counted them), keeps the others", () => {
    const requests = [
      editable("request", "open", { site_id: "S1", kind: "remark", asset_id: "M1", created_at: 5 }),
      editable("request", "floor", {
        site_id: "S1",
        kind: "remark",
        floor_only: true,
        asset_id: "M1",
        created_at: 6,
      }),
      editable("request", "floorB", {
        site_id: "S2",
        kind: "remark",
        floor_only: true,
        asset_id: "M2",
        created_at: 7,
      }),
      editable("request", "plain", { site_id: "S1", asset_id: "M1", created_at: 8 }),
      editable("request", "gone", {
        site_id: "S1",
        kind: "remark",
        asset_id: "M1",
        created_at: 9,
        deleted_at: 10,
      }),
      editable("request", "undated", { site_id: "S1", kind: "remark", asset_id: "M1" }),
    ];
    expect(repeatRemarksOf(requests, new Set(["S1"])).map((r) => r.id)).toEqual(["open", "floorB"]);
    expect(repeatRemarksOf(requests).map((r) => r.id)).toEqual(["open", "floor", "floorB"]);
  });

  it("reads work orders and assets for the rule", () => {
    const { workOrders, assets } = repeatContextOf(
      [
        editable("work_order", "w1", {
          asset_id: "M1",
          type: "preventive",
          quick_fix: 1,
          created_at: 3,
        }),
        editable("work_order", "w2", { deleted_at: 4 }),
      ],
      [editable("asset", "P1", { kind: "position", parent_id: "M1" })],
    );
    expect(workOrders).toEqual([
      { asset_id: "M1", type: "preventive", quick_fix: true, created_at: 3, deleted: false },
      { asset_id: null, type: "corrective", quick_fix: false, created_at: null, deleted: true },
    ]);
    expect(assets).toEqual([{ id: "P1", kind: "position", parent_id: "M1", deleted: false }]);
  });

  it("knows the sites where the person leads", () => {
    const actor: Actor = {
      person_id: "p",
      role: "manager",
      site_ids: ["S1", "S2", "S3"],
      site_roles: { S2: "technician", S3: "operator" },
    };
    expect([...leadSitesOf(actor)]).toEqual(["S1"]);
    expect([...leadSitesOf(null)]).toEqual([]);
  });
});

describe("repeatWorkOrderPath (contracts §169.4)", () => {
  const manager: Actor = { person_id: "m", role: "manager", site_ids: ["S1"] };
  const remark = editable("request", "R1", {
    site_id: "S1",
    kind: "remark",
    status: "new",
    asset_id: "M1",
  });
  const repeat = (extra: Partial<{ latest_id: string | null }> = {}) => ({
    machine_id: "M1",
    count: 3,
    readable: 3,
    hidden: 0,
    latest_id: "R1",
    ...extra,
  });

  it("opens the form filled from the newest readable remark that is still new", () => {
    expect(canWrite(manager, "work_order", "create", { site_id: "S1" }).ok).toBe(true);
    expect(repeatWorkOrderPath(repeat(), [remark], manager, true)).toBe(
      "/work-orders/new?remark=R1",
    );
  });

  it("falls back to the plain form on the machine", () => {
    const plain = "/work-orders/new?asset=M1";
    // a hidden remark may be the latest: no latest id
    expect(repeatWorkOrderPath(repeat({ latest_id: null }), [remark], manager, true)).toBe(plain);
    // the remark was answered meanwhile
    const answered = editable("request", "R1", { ...remark.fields, status: "accepted" });
    expect(repeatWorkOrderPath(repeat(), [answered], manager, true)).toBe(plain);
    // the device does not hold it, or the machine is gone, or the person may not
    expect(repeatWorkOrderPath(repeat(), [], manager, true)).toBe(plain);
    expect(repeatWorkOrderPath(repeat(), [remark], manager, false)).toBe(plain);
    expect(repeatWorkOrderPath(repeat(), [remark], null, true)).toBe(plain);
  });
});
