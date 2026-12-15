// Contracts §193: the back path — `GET /api/lk/v1/machine` answers the link's machine as LK Up holds it.
// The list rules are tested on `machineAnswer` over a small store (scope, order, caps, the window, parts
// net of returns, `replaced` by number, swaps, PM rules, no person or money); the route's own part — the
// hello's `reads`, device auth, `hello_first` / `device_mismatch`, ETag and 304, revoked and removed —
// over the test server.

import {
  LK_CONTRACT,
  LK_MACHINE_DONE_MAX,
  LK_MACHINE_OPEN_MAX,
  LK_MACHINE_PARTS_MAX,
  LkMachineAnswerSchema,
} from "@lkup/lk-contract";
import { ulid } from "@lkup/schema";
import type { EntityState } from "@lkup/sync";
import { testkit } from "@lkup/sync";
import fc from "fast-check";
import { afterEach, describe, expect, it } from "vitest";
import { codeKey, type MachineStore, machineAnswer, machineEtag } from "./lk-machine.ts";
import {
  createTestServer,
  FIRST_INVITE,
  mainSiteId,
  pairClient,
  type TestServer,
} from "./testkit.ts";

const NOW = Date.UTC(2026, 10, 19, 12);
const DAY = 86_400_000;
const URL_ = "https://plant.example:8420";

type Fields = Record<string, unknown>;

class Store implements MachineStore {
  private readonly all = new Map<string, EntityState>();
  private n = 0;
  edit(entity: string, fields: Fields, id = `E${String(++this.n).padStart(25, "0")}`): string {
    this.all.set(`${entity}/${id}`, {
      cls: "editable",
      entity,
      entity_id: id,
      fields,
      _clocks: {},
    });
    return id;
  }
  row(entity: string, fields: Fields, retracted = false): string {
    const id = `R${String(++this.n).padStart(25, "0")}`;
    this.all.set(`${entity}/${id}`, {
      cls: "row",
      entity,
      entity_id: id,
      op_id: id,
      hlc: "",
      actor_id: "x",
      fields,
      retracted_by: retracted ? "R-x" : null,
    });
    return id;
  }
  get(entity: string, id: string): EntityState | undefined {
    return this.all.get(`${entity}/${id}`);
  }
  *scan(entity: string): Iterable<EntityState> {
    for (const s of this.all.values()) if (s.entity === entity) yield s;
  }
}

function plant() {
  const st = new Store();
  const machine = st.edit("asset", { name: "Press 4", code: "PR-4", site_id: "S" });
  const zone = st.edit("asset", { name: "Heater zone 3", code: "HZ3", parent_id: machine });
  const position = st.edit("asset", {
    name: "Main motor",
    kind: "position",
    parent_id: zone,
  });
  const other = st.edit("asset", { name: "Other machine" });
  const part = st.edit("part", {
    name: "Temperature controller",
    code: "P-0042",
    manufacturer: "Omron",
    manufacturer_part_no: "E5CC-QX3A5M-000",
    unit: "pc",
    unit_cost: 140,
  });
  return { st, machine, zone, position, other, part };
}

const wo = (st: Store, f: Fields): string =>
  st.edit("work_order", {
    title: "Fix",
    type: "corrective",
    status: "open",
    priority: "medium",
    created_at: NOW - DAY,
    ...f,
  });

const answer = (st: Store, id: string) => {
  const a = machineAnswer(st, id, URL_, NOW);
  expect(LkMachineAnswerSchema.safeParse(a).success).toBe(true);
  return a;
};

describe("machineAnswer (contracts §193.1)", () => {
  it("covers the machine, its children and their children, not another machine; names the sub-asset in `on`", () => {
    const { st, machine, zone, position, other } = plant();
    wo(st, { asset_id: machine, title: "On the machine", number: "WO-1" });
    wo(st, { asset_id: zone, title: "On the zone", number: "WO-2" });
    wo(st, { asset_id: position, title: "On the motor", number: "WO-3" });
    wo(st, { asset_id: other, title: "Elsewhere" });
    const multi = wo(st, { asset_id: other, title: "Round of two machines" });
    st.edit("work_order_asset", { work_order_id: multi, asset_id: machine, position: 1 });
    wo(st, { asset_id: machine, title: "Removed", deleted_at: NOW });
    const a = answer(st, machine);
    const byTitle = Object.fromEntries(a.open.map((w) => [w.title, w.on ?? null]));
    expect(byTitle).toEqual({
      "On the machine": null,
      "On the zone": "HZ3 Heater zone 3",
      "On the motor": "Main motor",
      "Round of two machines": null,
    });
    expect(a.asset).toEqual({ id: machine, code: "PR-4", name: "Press 4" });
    expect(a.link_url).toBe(URL_);
  });

  it("stops at depth 5", () => {
    const st = new Store();
    let parent = st.edit("asset", { name: "M" });
    const machine = parent;
    for (let d = 1; d <= 6; d++) {
      parent = st.edit("asset", { name: `L${d}`, parent_id: parent });
      wo(st, { asset_id: parent, title: `Depth ${d}` });
    }
    expect(
      answer(st, machine)
        .open.map((w) => w.title)
        .sort(),
    ).toEqual(["Depth 1", "Depth 2", "Depth 3", "Depth 4", "Depth 5"]);
  });

  it("lists open work newest first with its cap and `more`, done by closed_at within three years", () => {
    const { st, machine } = plant();
    for (let i = 0; i < LK_MACHINE_OPEN_MAX + 3; i++) {
      wo(st, { asset_id: machine, title: `Open ${i}`, created_at: NOW - (100 - i) * 1000 });
    }
    for (let i = 0; i < LK_MACHINE_DONE_MAX + 2; i++) {
      wo(st, { asset_id: machine, title: `Done ${i}`, status: "done", closed_at: NOW - i * DAY });
    }
    wo(st, { asset_id: machine, title: "Too old", status: "closed", closed_at: NOW - 1096 * DAY });
    wo(st, { asset_id: machine, title: "Edge", status: "closed", closed_at: NOW - 1095 * DAY });
    const a = answer(st, machine);
    expect(a.open).toHaveLength(LK_MACHINE_OPEN_MAX);
    expect(a.open[0]?.title).toBe(`Open ${LK_MACHINE_OPEN_MAX + 2}`);
    expect(a.more.open).toBe(3);
    expect(a.done).toHaveLength(LK_MACHINE_DONE_MAX);
    expect(a.done[0]?.title).toBe("Done 0");
    expect(a.more.done).toBe(3); // 2 over the cap + the edge; the one past three years is not counted
  });

  it("takes cause and action from the text, else from the code's label, else leaves them out", () => {
    const { st, machine } = plant();
    const code = st.edit("failure_code", { code: "WEA", name: "Wear" });
    const done = (f: Fields) =>
      wo(st, { asset_id: machine, status: "done", closed_at: NOW - DAY, ...f });
    done({ title: "Text", cause: "  Contact\nburnt ", action: "Replaced" });
    done({ title: "Code", cause_code_id: code, action_code_id: code });
    done({ title: "None", cause: "   " });
    const a = answer(st, machine);
    const of = (t: string) => a.done.find((w) => w.title === t);
    expect(of("Text")).toMatchObject({ cause: "Contact burnt", action: "Replaced" });
    expect(of("Code")).toMatchObject({ cause: "WEA Wear", action: "WEA Wear" });
    expect(of("None")).not.toHaveProperty("cause");
    expect(of("None")).not.toHaveProperty("action");
  });

  it("counts parts per work order net of a return, answers a merged part as its target, groups `replaced` by number", () => {
    const { st, machine, zone, part } = plant();
    const old = st.edit("part", { name: "Old card", merged_into_id: part });
    const lower = st.edit("part", {
      name: "Same number",
      manufacturer_part_no: " e5cc-qx3a5m-000 ",
    });
    const noNumber = st.edit("part", { name: "Grease", unit: "kg" });
    const w1 = wo(st, {
      asset_id: machine,
      number: "WO-1",
      status: "done",
      closed_at: NOW - 10 * DAY,
    });
    const w2 = wo(st, { asset_id: zone, number: "WO-2", status: "done", closed_at: NOW - 2 * DAY });
    const move = (
      part_id: string,
      work_order_id: string,
      delta: number,
      at: number,
      reason = "consumption",
    ) =>
      st.row("inventory_movement", { part_id, work_order_id, delta, at, reason, unit_cost_at: 99 });
    move(part, w1, -2, NOW - 10 * DAY);
    move(part, w1, 1, NOW - 9 * DAY, "return");
    move(old, w2, -1, NOW - 2 * DAY);
    move(lower, w2, -1, NOW - 2 * DAY + 5);
    move(noNumber, w2, -0.5, NOW - 2 * DAY);
    move(part, w2, -5, NOW - 2 * DAY, "receipt"); // not a use
    st.row(
      "inventory_movement",
      { part_id: part, work_order_id: w2, delta: -9, at: NOW, reason: "consumption" },
      true,
    );
    const a = answer(st, machine);
    expect(a.parts.map((p) => [p.wo_number, p.part.name, p.qty])).toEqual([
      ["WO-2", "Same number", 1],
      ["WO-2", "Temperature controller", 1],
      ["WO-2", "Grease", 0.5],
      ["WO-1", "Temperature controller", 1],
    ]);
    expect(a.parts[1]).toMatchObject({
      part: { code: "P-0042", number: "E5CC-QX3A5M-000", maker: "Omron" },
      unit: "pc",
      on: "HZ3 Heater zone 3",
    });
    expect(a.replaced).toEqual([
      {
        number: "e5cc-qx3a5m-000",
        last_at: NOW - 2 * DAY + 5,
        last_wo_id: w2,
        last_wo_number: "WO-2",
        times: 2,
        qty: 3,
        unit: "pc",
      },
    ]);
    expect(codeKey(" e5cc-qx3a5m-000 ")).toBe("E5CC-QX3A5M-000");
  });

  it("computes `replaced` over the whole window, not over the capped `parts`", () => {
    const { st, machine, part } = plant();
    const filler = st.edit("part", { name: "Filler" });
    const early = wo(st, { asset_id: machine, number: "WO-0" });
    st.row("inventory_movement", {
      part_id: part,
      work_order_id: early,
      delta: -1,
      at: NOW - 900 * DAY,
      reason: "consumption",
    });
    for (let i = 0; i < LK_MACHINE_PARTS_MAX + 5; i++) {
      const w = wo(st, { asset_id: machine });
      st.row("inventory_movement", {
        part_id: filler,
        work_order_id: w,
        delta: -1,
        at: NOW - i * 1000,
        reason: "consumption",
      });
    }
    const a = answer(st, machine);
    expect(a.parts).toHaveLength(LK_MACHINE_PARTS_MAX);
    expect(a.more.parts).toBe(6);
    expect(a.replaced).toMatchObject([
      { number: "E5CC-QX3A5M-000", last_wo_number: "WO-0", times: 1 },
    ]);
  });

  it("lists swaps on the scope's positions with the instance and its part number", () => {
    const { st, machine, position, other, part } = plant();
    const motor = st.edit("component_instance", {
      serial: "SN-77",
      name: "Motor 2.2 kW",
      part_id: part,
    });
    const w = wo(st, { asset_id: machine, number: "WO-9" });
    st.row("installation_record", {
      instance_id: motor,
      position_id: position,
      action: "removed",
      at: NOW - 3 * DAY,
      work_order_id: w,
    });
    st.row("installation_record", {
      instance_id: motor,
      position_id: other,
      action: "installed",
      at: NOW - 2 * DAY,
    });
    st.row("installation_record", {
      instance_id: motor,
      position_id: position,
      action: "installed",
      at: NOW - 4000 * DAY,
    });
    expect(answer(st, machine).swaps).toEqual([
      {
        at: NOW - 3 * DAY,
        action: "removed",
        position: "Main motor",
        serial: "SN-77",
        name: "Motor 2.2 kW",
        number: "E5CC-QX3A5M-000",
        wo_number: "WO-9",
      },
    ]);
  });

  it("says each PM rule in words, soonest due first, with the last done", () => {
    const { st, machine, zone } = plant();
    const meter = st.edit("meter", {
      name: "Run hours (LineKeeper)",
      unit: "h",
      asset_id: machine,
    });
    const last = wo(st, { asset_id: machine, status: "closed", closed_at: NOW - 30 * DAY });
    const pm = (f: Fields) =>
      st.edit("pm_schedule", {
        asset_id: machine,
        active: true,
        interval_count: 1,
        interval_unit: "week",
        ...f,
      });
    pm({ title: "Weekly", next_due_at: NOW + 3 * DAY, last_work_order_id: last });
    pm({
      title: "Quarterly",
      interval_count: 3,
      interval_unit: "month",
      next_due_at: NOW + DAY,
      asset_id: zone,
    });
    pm({ title: "By hours", meter_id: meter, meter_interval: 250 });
    pm({ title: "Paused", active: false, next_due_at: NOW });
    expect(answer(st, machine).pm).toEqual([
      {
        id: expect.any(String),
        title: "Quarterly",
        rule: "Every 3 months",
        next_due_at: NOW + DAY,
        on: "HZ3 Heater zone 3",
      },
      {
        id: expect.any(String),
        title: "Weekly",
        rule: "Every week",
        next_due_at: NOW + 3 * DAY,
        last_done_at: NOW - 30 * DAY,
      },
      { id: expect.any(String), title: "By hours", rule: "Every 250 h of Run hours (LineKeeper)" },
    ]);
  });

  it("never carries a person's name or money, whatever the records hold", () => {
    fc.assert(
      fc.property(
        fc.array(fc.constantFrom("open", "in_progress", "on_hold", "done", "closed"), {
          maxLength: 12,
        }),
        (statuses) => {
          const { st, machine, part } = plant();
          const person = st.edit("person", { name: "Zed Secretname" });
          for (const status of statuses) {
            const w = wo(st, {
              asset_id: machine,
              status,
              closed_at: NOW - DAY,
              assignee_id: person,
              closed_by: person,
              custom_values: { cost: 777777 },
            });
            st.row("inventory_movement", {
              part_id: part,
              work_order_id: w,
              delta: -1,
              at: NOW - DAY,
              reason: "consumption",
              unit_cost_at: 123456,
            });
          }
          const body = JSON.stringify(answer(st, machine));
          return (
            !body.includes(person) &&
            !body.includes("Secretname") &&
            !body.includes("777777") &&
            !body.includes("123456") &&
            !body.includes("unit_cost")
          );
        },
      ),
      { numRuns: 30 },
    );
  });

  it("makes the ETag from the body", () => {
    expect(machineEtag("{}")).toMatch(/^"[0-9a-f]{32}"$/);
    expect(machineEtag("{}")).not.toBe(machineEtag("{ }"));
  });
});

// ----- the route --------------------------------------------------------------------------------

const DEVICE = "6f1c2d3e-5a4b-4c3d-8e9f-0a1b2c3d4e5f";
const servers: TestServer[] = [];
afterEach(() => {
  for (const s of servers.splice(0)) s.destroy();
});

describe("GET /api/lk/v1/machine (contracts §193.1)", () => {
  async function world() {
    const s = await createTestServer({ clock: new testkit.ManualClock(NOW) });
    servers.push(s);
    const admin = await pairClient(s, FIRST_INVITE);
    const site = mainSiteId(s);
    const write = async (
      entity: string,
      payload: Fields,
      kind: "create" | "update" | "delete" = "create",
      id = ulid(s.runtime.now()),
    ) => {
      s.clock.advance(1);
      const now = s.runtime.now();
      const res = await s.runtime.instanceOps([
        {
          entity,
          entity_id: id,
          kind,
          payload:
            kind === "create"
              ? { ...payload, created_at: now, updated_at: now }
              : kind === "delete"
                ? payload
                : { ...payload, updated_at: now },
        },
      ]);
      expect(res.rejected, entity).toEqual([]);
      return id;
    };
    const asset = await write("asset", { site_id: site, name: "Press 4", code: "PR-4" });
    const res = await admin.fetch("/api/admin/lk-devices", {
      method: "POST",
      body: JSON.stringify({ asset_id: asset, name: "Press 4 panel" }),
    });
    const made = (await res.json()) as { device: { id: string }; secret: string };
    const get = async (query = `?device_id=${DEVICE}`, headers: Record<string, string> = {}) =>
      s.app.request(`/api/lk/v1/machine${query}`, {
        headers: { Authorization: `Bearer ${made.secret}`, ...headers },
      });
    const hello = async () => {
      const r = await s.app.request("/api/lk/v1/hello", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${made.secret}` },
        body: JSON.stringify({
          contract: LK_CONTRACT,
          device_id: DEVICE,
          device_name: "Press 4 HMI",
          software: "1.50.0",
          sent_at: s.clock.now(),
        }),
      });
      expect(r.status).toBe(200);
      return (await r.json()) as Fields;
    };
    return { s, admin, site, asset, made, get, hello, write };
  }

  it("is listed in the hello's reads; answers the machine after hello with an ETag, and 304 for the same ETag", async () => {
    const w = await world();
    expect((await w.get()).status).toBe(409);
    expect(await (await w.get()).json()).toEqual({ error: "hello_first" });
    expect((await w.hello()).reads).toEqual(["requests", "machine"]);
    await w.write("work_order", {
      site_id: w.site,
      asset_id: w.asset,
      title: "Chain off",
      type: "corrective",
      status: "open",
      priority: "high",
    });
    const res = await w.get();
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const body = (await res.json()) as Fields;
    expect(LkMachineAnswerSchema.safeParse(body).success).toBe(true);
    expect(body).toMatchObject({
      asset: { id: w.asset, code: "PR-4", name: "Press 4" },
      open: [{ title: "Chain off", priority: "high" }],
    });
    const etag = res.headers.get("etag") ?? "";
    expect(etag).toMatch(/^"[0-9a-f]{32}"$/);
    const again = await w.get(`?device_id=${DEVICE}`, { "If-None-Match": etag });
    expect(again.status).toBe(304);
    expect(await again.text()).toBe("");
    // a change makes another ETag
    await w.write("work_order", {
      site_id: w.site,
      asset_id: w.asset,
      title: "Belt",
      type: "corrective",
      status: "open",
      priority: "low",
    });
    expect((await w.get(`?device_id=${DEVICE}`, { "If-None-Match": etag })).status).toBe(200);
  });

  it("refuses another device, a malformed id, no secret, a revoked link and a removed asset", async () => {
    const w = await world();
    await w.hello();
    expect((await w.get("?device_id=other-device-1")).status).toBe(409);
    expect(await (await w.get("?device_id=other-device-1")).json()).toEqual({
      error: "device_mismatch",
    });
    expect((await w.get("?device_id=x")).status).toBe(400);
    expect((await w.s.app.request(`/api/lk/v1/machine?device_id=${DEVICE}`)).status).toBe(401);
    await w.write("asset", { deleted_at: w.s.clock.now() }, "delete", w.asset);
    expect((await w.get()).status).toBe(410);
    expect(
      (await w.admin.fetch(`/api/admin/lk-devices/${w.made.device.id}`, { method: "DELETE" }))
        .status,
    ).toBe(204);
    expect((await w.get()).status).toBe(401);
  });
});
