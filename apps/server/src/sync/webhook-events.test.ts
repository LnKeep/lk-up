// Contracts §116.6–116.8: the event catalog. Pure on a hand-built state and log — each kind from the
// op that makes it, what makes none (imports, same-status writes, edits, retracts, transfer halves),
// the lookback and its unknown case, two offline consumptions making one `part.below_min`, the
// columns that never leave (a property with sentinel values), `people`, the stable ids.

import {
  SYSTEM_ACTOR_ID,
  WEBHOOK_BODY_MAX,
  WEBHOOK_EVENT_KINDS,
  type WebhookEventKind,
} from "@lkup/schema";
import {
  type AcceptedOp,
  type AppendRow,
  type EditableState,
  type EntityState,
  encodeHlc,
} from "@lkup/sync";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { newDb } from "./log-follower-testkit.ts";
import {
  bodyBytes,
  cleanRecord,
  EVENT_ENTITY,
  type EventContext,
  eventContext,
  eventsOf,
  RECORD_COLUMNS,
  valueBefore,
  type WebhookEvent,
} from "./webhook-events.ts";

const SITE = "01K0000000000000000000S001";
const NODE = "01K00000000000000000000N01";
const EPOCH = "01K00000000000000000000E01";
const TOM = "01K00000000000000000000P01";
const ACME = "01K00000000000000000000P02";
const MIA = "01K00000000000000000000P03";
const ASSET = "01K0000000000000000000A001";
const ALL: ReadonlySet<WebhookEventKind> = new Set(WEBHOOK_EVENT_KINDS);
const T0 = Date.UTC(2026, 9, 4, 8, 15, 30, 123);

function editable(entity: string, id: string, fields: Record<string, unknown>): EditableState {
  return { cls: "editable", entity, entity_id: id, fields, _clocks: {} };
}

function row(entity: string, id: string, opId: string, fields: Record<string, unknown>): AppendRow {
  return {
    cls: "row",
    entity,
    entity_id: id,
    op_id: opId,
    hlc: "x",
    actor_id: TOM,
    fields,
    retracted_by: null,
  };
}

/** A log and a state built by hand: `put` adds the op to the log, states are set by the test. */
class Plant {
  states: EntityState[] = [];
  log: Array<{ op: AcceptedOp }> = [];
  private n = 0;

  constructor(states: EntityState[] = []) {
    this.states = [
      editable("site", SITE, { name: "Plant 1", locale: "en-US" }),
      editable("person", TOM, {
        name: "Tom Reyes",
        email: "tom@plant.example",
        phone: "+1 555 0100",
      }),
      editable("person", ACME, { name: "Acme Electric", kind: "contractor" }),
      editable("person", MIA, { name: "Mia Chen" }),
      editable("asset", ASSET, { site_id: SITE, code: "A-12", name: "Press 4" }),
      ...states,
    ];
  }

  op(
    entity: string,
    kind: AcceptedOp["kind"],
    entityId: string,
    payload: Record<string, unknown>,
    actor = TOM,
    extra: Partial<AcceptedOp> = {},
  ): AcceptedOp {
    this.n += 1;
    const op: AcceptedOp = {
      op_id: `01K000000000000000000OP${String(this.n).padStart(3, "0")}`,
      hlc: encodeHlc({ physical: T0 + this.n * 1000, counter: 0, node_id: NODE }),
      node_id: NODE,
      actor_id: actor,
      entity,
      entity_id: entityId,
      kind,
      payload,
      schema_v: 1,
      sig: "",
      epoch_id: EPOCH,
      server_seq: this.n,
      content_hash: "h",
      result: { status: "accepted" },
      ...extra,
    };
    this.log.push({ op });
    return op;
  }

  set(state: EntityState): void {
    this.states = [
      ...this.states.filter((s) => !(s.entity === state.entity && s.entity_id === state.entity_id)),
      state,
    ];
  }

  ctx(linkUrl: string | null = "https://cmms.plant.example/"): EventContext {
    return eventContext(
      {
        store: {
          get: (entity, id) => this.states.find((s) => s.entity === entity && s.entity_id === id),
          scan: (entity) => this.states.filter((s) => s.entity === entity),
        },
        log: this.log as never,
        epoch: EPOCH,
      },
      linkUrl,
    );
  }

  events(
    op: AcceptedOp,
    wanted: ReadonlySet<WebhookEventKind> = ALL,
    linkUrl?: string | null,
  ): WebhookEvent[] {
    return eventsOf(op, this.ctx(linkUrl), wanted);
  }
}

const kinds = (events: WebhookEvent[]): string[] => events.map((e) => e.kind);

describe("work orders (116.7)", () => {
  it("work_order.created: the envelope, in order, with the actor and the link", () => {
    const p = new Plant([
      editable("work_order", "W1", {
        number: "WO-12",
        site_id: SITE,
        title: "Pump leaking",
        asset_id: ASSET,
        status: "open",
        assignee_id: MIA,
      }),
    ]);
    const op = p.op("work_order", "create", "W1", { title: "Pump leaking", site_id: SITE });
    const [event] = p.events(op);
    expect(event).toBeDefined();
    expect(Object.keys(event ?? {})).toEqual([
      "v",
      "id",
      "kind",
      "at",
      "epoch",
      "seq",
      "site_id",
      "entity",
      "actor",
      "record",
      "changed",
      "detail",
      "people",
      "url",
    ]);
    expect(event).toMatchObject({
      v: 1,
      kind: "work_order.created",
      at: new Date(T0 + 1000).toISOString(),
      epoch: EPOCH,
      seq: 1,
      site_id: SITE,
      entity: "work_order",
      actor: { id: TOM, name: "Tom Reyes", kind: "person" },
      changed: null,
      detail: { asset: { id: ASSET, code: "A-12", name: "Press 4" } },
      people: { [TOM]: "Tom Reyes", [MIA]: "Mia Chen" },
      url: "https://cmms.plant.example/work-orders/W1",
    });
    expect(event?.record).toMatchObject({ id: "W1", number: "WO-12", title: "Pump leaking" });
    expect(Object.keys(event?.record ?? {})[0]).toBe("id");
  });

  it("an imported work order (external_ref) is history: no event", () => {
    const p = new Plant([
      editable("work_order", "W1", {
        number: "WO-1",
        site_id: SITE,
        title: "Old",
        external_ref: "OLD-9",
      }),
    ]);
    expect(
      p.events(p.op("work_order", "create", "W1", { external_ref: "OLD-9", status: "done" })),
    ).toEqual([]);
  });

  it("a work order edit makes none", () => {
    const p = new Plant([
      editable("work_order", "W1", { number: "WO-1", site_id: SITE, title: "x" }),
    ]);
    expect(p.events(p.op("work_order", "update", "W1", { title: "x" }))).toEqual([]);
  });

  it("a transition makes status_changed; a Done one also makes done; a retract makes none", () => {
    const p = new Plant([
      editable("work_order", "W1", {
        number: "WO-1",
        site_id: SITE,
        title: "t",
        status: "in_progress",
        asset_id: ASSET,
      }),
    ]);
    const toProgress = p.op("wo_status_transition", "append", "T1", {
      work_order_id: "W1",
      from_status: "open",
      to_status: "in_progress",
      reason: null,
    });
    const [started] = p.events(toProgress);
    expect(started).toMatchObject({
      kind: "work_order.status_changed",
      entity: "work_order",
      changed: { status: ["open", "in_progress"] },
      detail: { transition_id: "T1", reason: null, asset: { code: "A-12" } },
      site_id: SITE,
    });
    expect(started?.record).toMatchObject({ id: "W1" });
    p.set(
      editable("work_order", "W1", { number: "WO-1", site_id: SITE, title: "t", status: "done" }),
    );
    const done = p.op("wo_status_transition", "append", "T2", {
      work_order_id: "W1",
      from_status: "in_progress",
      to_status: "done",
      reason: "fixed",
    });
    const events = p.events(done);
    expect(kinds(events)).toEqual(["work_order.status_changed", "work_order.done"]);
    expect(events.map((e) => e.id).length).toBe(new Set(events.map((e) => e.id)).size);
    expect(events[1]?.changed).toEqual({ status: ["in_progress", "done"] });
    expect(events[1]?.detail).toMatchObject({ reason: "fixed" });
    expect(p.events(p.op("wo_status_transition", "retract", "T3", { retracts: "T2" }))).toEqual([]);
  });

  it("only the wanted kinds are made", () => {
    const p = new Plant([
      editable("work_order", "W1", { number: "WO-1", site_id: SITE, title: "t" }),
    ]);
    const done = p.op("wo_status_transition", "append", "T2", {
      work_order_id: "W1",
      from_status: "open",
      to_status: "done",
    });
    expect(kinds(p.events(done, new Set(["work_order.done"])))).toEqual(["work_order.done"]);
    expect(kinds(p.events(done, new Set(["work_order.created"])))).toEqual([]);
    expect(p.events(done, new Set())).toEqual([]);
  });

  it("a rejected op makes none", () => {
    const p = new Plant([
      editable("work_order", "W1", { number: "WO-1", site_id: SITE, title: "t" }),
    ]);
    const op = p.op("work_order", "create", "W1", {}, TOM, {
      result: { status: "rejected", reason: "forbidden" },
    });
    expect(p.events(op)).toEqual([]);
  });
});

describe("requests (116.7)", () => {
  const req = (status: string) =>
    editable("request", "R1", {
      number: "REQ-3",
      site_id: SITE,
      title: "Door stuck",
      status,
      reporter_id: MIA,
      reporter_contact: "mia@secret.example",
    });

  it("created, accepted, rejected; a merge, a reopening and an edit make none", () => {
    const p = new Plant([req("new")]);
    expect(kinds(p.events(p.op("request", "create", "R1", { title: "Door stuck" })))).toEqual([
      "request.created",
    ]);
    p.set(req("accepted"));
    const [accepted] = p.events(
      p.op("request", "update", "R1", { status: "accepted", work_order_id: "W1" }),
    );
    expect(accepted).toMatchObject({
      kind: "request.accepted",
      changed: { status: ["new", "accepted"] },
      people: { [MIA]: "Mia Chen" },
    });
    p.set(req("rejected"));
    const [rejected] = p.events(
      p.op("request", "update", "R1", { status: "rejected", reject_reason: "dup" }),
    );
    expect(rejected).toMatchObject({
      kind: "request.rejected",
      changed: { status: ["new", "rejected"] },
    });
    expect(
      p.events(p.op("request", "update", "R1", { status: "merged", merged_into_id: "R0" })),
    ).toEqual([]);
    expect(p.events(p.op("request", "update", "R1", { status: "new" }))).toEqual([]);
    expect(p.events(p.op("request", "update", "R1", { title: "Door stuck again" }))).toEqual([]);
  });

  it("an operator's remark makes no request event, whatever happens to it (contracts §165.4)", () => {
    const remark = (status: string) =>
      editable("request", "R1", {
        number: "REQ-4",
        site_id: SITE,
        title: "Belt squeaks",
        status,
        kind: "remark",
        floor_only: true,
        reporter_id: MIA,
      });
    const p = new Plant([remark("new")]);
    expect(p.events(p.op("request", "create", "R1", { kind: "remark" }))).toEqual([]);
    p.set(remark("accepted"));
    expect(
      p.events(p.op("request", "update", "R1", { status: "accepted", work_order_id: "W1" })),
    ).toEqual([]);
    p.set(remark("rejected"));
    expect(
      p.events(p.op("request", "update", "R1", { status: "rejected", reject_reason: "dup" })),
    ).toEqual([]);
  });

  it("the record a receiver gets carries kind and floor_only (a request's, as stored)", () => {
    expect(RECORD_COLUMNS.request?.leaves).toEqual(expect.arrayContaining(["kind", "floor_only"]));
  });
});

describe("purchase orders (116.7)", () => {
  const po = (status: string) =>
    editable("purchase_order", "PO1", { number: "PO-7", site_id: SITE, vendor_id: "V1", status });
  const base = (): Plant =>
    new Plant([
      editable("vendor", "V1", { name: "Valley Supply" }),
      editable("part", "PT1", { code: "P-1", name: "Bearing" }),
      editable("purchase_order_line", "L2", {
        purchase_order_id: "PO1",
        part_id: "PT1",
        storeroom_id: "SR1",
        qty: 4,
        unit_price: 12.5,
        vendor_part_no: "VB-1",
      }),
      editable("purchase_order_line", "L1", {
        purchase_order_id: "PO1",
        part_id: "PT1",
        storeroom_id: "SR1",
        qty: 2,
      }),
      editable("purchase_order_line", "L0", {
        purchase_order_id: "PO1",
        part_id: "PT1",
        storeroom_id: "SR1",
        qty: 9,
        deleted_at: 5,
      }),
      editable("purchase_order_line", "LX", {
        purchase_order_id: "OTHER",
        part_id: "PT1",
        storeroom_id: "SR1",
        qty: 1,
      }),
    ]);

  it("each status makes its kind with the vendor and the live lines; the lookback gives the status before", () => {
    const p = base();
    p.op("purchase_order", "create", "PO1", { status: "draft", site_id: SITE });
    for (const [to, kind, before] of [
      ["submitted", "purchase_order.submitted", "draft"],
      ["approved", "purchase_order.approved", "submitted"],
      ["sent", "purchase_order.sent", "approved"],
      ["received", "purchase_order.received", "sent"],
    ] as const) {
      p.set(po(to));
      const [event] = p.events(p.op("purchase_order", "update", "PO1", { status: to }));
      expect(event).toMatchObject({
        kind,
        entity: "purchase_order",
        changed: { status: [before, to] },
        site_id: SITE,
      });
      expect(event?.detail).toMatchObject({ vendor: { id: "V1", name: "Valley Supply" } });
      const lines = (event?.detail?.lines ?? []) as Array<Record<string, unknown>>;
      expect(lines.map((l) => l.id)).toEqual(["L1", "L2"]);
      expect(lines[1]).toEqual({
        id: "L2",
        part_id: "PT1",
        part_code: "P-1",
        part_name: "Bearing",
        storeroom_id: "SR1",
        qty: 4,
        unit_price: 12.5,
        vendor_part_no: "VB-1",
      });
    }
  });

  it("the same status written again, and other statuses, make none", () => {
    const p = base();
    p.op("purchase_order", "create", "PO1", { status: "draft", site_id: SITE });
    p.set(po("approved"));
    p.op("purchase_order", "update", "PO1", { status: "approved" });
    expect(p.events(p.op("purchase_order", "update", "PO1", { status: "approved" }))).toEqual([]);
    p.set(po("cancelled"));
    expect(p.events(p.op("purchase_order", "update", "PO1", { status: "cancelled" }))).toEqual([]);
    p.set(po("partly_received"));
    expect(
      p.events(p.op("purchase_order", "update", "PO1", { status: "partly_received" })),
    ).toEqual([]);
    expect(p.events(p.op("purchase_order", "update", "PO1", { note: "call first" }))).toEqual([]);
  });

  it("a status whose before is unknown (the log was pruned) counts, with before null", () => {
    const p = base();
    p.set(po("sent"));
    const [event] = p.events(p.op("purchase_order", "update", "PO1", { status: "sent" }));
    expect(event).toMatchObject({
      kind: "purchase_order.sent",
      changed: { status: [null, "sent"] },
    });
  });
});

describe("parts below minimum (116.7)", () => {
  const part = editable("part", "PT1", {
    code: "P-1",
    name: "Bearing",
    site_id: SITE,
    unit: "pcs",
    min_qty: 1,
    max_qty: 5,
  });
  const move = (opId: string, id: string, delta: number, extra: Record<string, unknown> = {}) =>
    row("inventory_movement", id, opId, {
      part_id: "PT1",
      storeroom_id: "SR1",
      site_id: SITE,
      delta,
      reason: "consumption",
      work_order_id: "W1",
      at: 1,
      by: TOM,
      ...extra,
    });

  it("two offline consumptions of the last part make one event, on the crossing one", () => {
    const p = new Plant([part]);
    p.states.push(move("X", "M0", 1, { reason: "receipt" }));
    const first = p.op("inventory_movement", "append", "M1", {});
    const second = p.op("inventory_movement", "append", "M2", {});
    // The store holds the rows in commit order; their op ids are the ops' ids.
    p.states = p.states.filter((s) => s.entity !== "inventory_movement");
    p.states.push(
      move("X", "M0", 1, { reason: "receipt" }),
      move(first.op_id, "M1", -1),
      move(second.op_id, "M2", -1),
    );
    const events = p.events(first);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      kind: "part.below_min",
      entity: "part",
      site_id: SITE,
      changed: { stock: [1, 0] },
      detail: {
        movement_id: "M1",
        storeroom_id: "SR1",
        work_order_id: "W1",
        min_qty: 1,
        max_qty: 5,
        unit: "pcs",
      },
      url: "https://cmms.plant.example/parts/PT1",
    });
    expect(events[0]?.record).toMatchObject({ id: "PT1", code: "P-1", name: "Bearing" });
    expect(p.events(second)).toEqual([]);
  });

  it("a transfer half, a movement that stays above the minimum and a receipt make none", () => {
    const p = new Plant([part]);
    p.states.push(move("X", "M0", 3, { reason: "receipt" }));
    const half = p.op("inventory_movement", "append", "M1", {});
    p.states.push(move(half.op_id, "M1", -3, { reason: "transfer" }));
    expect(p.events(half)).toEqual([]);
    const small = p.op("inventory_movement", "append", "M2", {});
    p.states.push(move(small.op_id, "M2", 1, { reason: "receipt" }));
    expect(p.events(small)).toEqual([]);
  });

  it("contracts §122.5: an opening stock written as an adjustment is stock — the crossing after it makes the event", () => {
    const p = new Plant([part]);
    p.states.push(move("X", "M0", 1, { reason: "adjustment", note: "Opening stock" }));
    const use = p.op("inventory_movement", "append", "M1", {});
    p.states.push(move(use.op_id, "M1", -1));
    const [event] = p.events(use);
    expect(event).toMatchObject({ kind: "part.below_min", changed: { stock: [1, 0] } });
    // the adjustment itself, lifting the stock, makes none
    const lift = p.op("inventory_movement", "append", "M2", {});
    p.states.push(move(lift.op_id, "M2", 5, { reason: "adjustment", note: "Opening stock" }));
    expect(p.events(lift)).toEqual([]);
  });

  it("a retract that takes the stock below the minimum makes the event", () => {
    const p = new Plant([part]);
    const receipt = p.op("inventory_movement", "append", "M1", {});
    const retract = p.op("inventory_movement", "retract", "M2", {});
    p.states.push(
      { ...move(receipt.op_id, "M1", 2, { reason: "receipt" }), retracted_by: "M2" },
      move(retract.op_id, "M2", 2, { reason: "receipt", retracts: "M1" }),
    );
    const [event] = p.events(retract);
    expect(event).toMatchObject({ kind: "part.below_min", changed: { stock: [2, 0] } });
  });

  it("runs the sweep once per batch and only when a movement is in it", () => {
    const p = new Plant([part]);
    const a = p.op("inventory_movement", "append", "M1", {});
    p.states.push(move(a.op_id, "M1", -1));
    let sweeps = 0;
    const store = p.ctx().store;
    const counting: EventContext = {
      ...p.ctx(),
      store: {
        get: store.get.bind(store),
        scan: (entity) => {
          if (entity === "inventory_movement") sweeps += 1;
          return store.scan(entity);
        },
      },
    };
    // `eventContext` memoises: a context from it sweeps once however many ops are asked.
    const memo = eventContext(
      { store: counting.store, log: counting.log as never, epoch: EPOCH },
      null,
    );
    eventsOf(a, memo, ALL);
    eventsOf(a, memo, ALL);
    expect(sweeps).toBe(1);
    const wo = p.op("work_order", "create", "W9", {});
    const before = sweeps;
    eventsOf(
      wo,
      eventContext({ store: counting.store, log: counting.log as never, epoch: EPOCH }, null),
      ALL,
    );
    expect(sweeps).toBe(before);
  });
});

describe("downtime, assets and meters (116.7)", () => {
  it("a stop begins, a stop made already ended makes only `ended`, an update ending it makes `ended`", () => {
    const p = new Plant([
      editable("downtime_event", "D1", {
        site_id: SITE,
        asset_id: ASSET,
        started_at: 1,
        ended_at: null,
      }),
    ]);
    const [started] = p.events(
      p.op("downtime_event", "create", "D1", { started_at: 1, ended_at: null }),
    );
    expect(started).toMatchObject({
      kind: "downtime.started",
      changed: null,
      detail: { asset: { code: "A-12" } },
      url: `https://cmms.plant.example/assets/${ASSET}`,
    });
    p.set(
      editable("downtime_event", "D1", {
        site_id: SITE,
        asset_id: ASSET,
        started_at: 1,
        ended_at: 9,
      }),
    );
    const [ended] = p.events(p.op("downtime_event", "update", "D1", { ended_at: 9 }));
    expect(ended).toMatchObject({ kind: "downtime.ended", changed: { ended_at: [null, 9] } });
    // Edited again: the value before is not null, so it is not an ending.
    expect(p.events(p.op("downtime_event", "update", "D1", { ended_at: 12 }))).toEqual([]);
    expect(p.events(p.op("downtime_event", "update", "D1", { note: "belt" }))).toEqual([]);
    p.set(
      editable("downtime_event", "D2", {
        site_id: SITE,
        asset_id: ASSET,
        started_at: 1,
        ended_at: 5,
      }),
    );
    const made = p.events(p.op("downtime_event", "create", "D2", { started_at: 1, ended_at: 5 }));
    expect(kinds(made)).toEqual(["downtime.ended"]);
  });

  it("an ending whose before is unknown counts", () => {
    const p = new Plant([
      editable("downtime_event", "D1", {
        site_id: SITE,
        asset_id: ASSET,
        started_at: 1,
        ended_at: 9,
      }),
    ]);
    expect(kinds(p.events(p.op("downtime_event", "update", "D1", { ended_at: 9 })))).toEqual([
      "downtime.ended",
    ]);
  });

  it("asset.created and meter.reading; a retract of a reading makes none", () => {
    const p = new Plant([
      editable("asset", "A2", { site_id: SITE, code: null, name: "Saw" }),
      editable("meter", "MT1", {
        site_id: SITE,
        asset_id: ASSET,
        name: "Hours",
        unit: "h",
        kind: "counter",
      }),
      row("meter_reading", "MR1", "x", {
        site_id: SITE,
        meter_id: "MT1",
        value: 1204.5,
        read_at: 3,
      }),
    ]);
    const [asset] = p.events(p.op("asset", "create", "A2", { name: "Saw" }));
    expect(asset).toMatchObject({
      kind: "asset.created",
      entity: "asset",
      detail: null,
      changed: null,
      url: "https://cmms.plant.example/assets/A2",
    });
    const [reading] = p.events(p.op("meter_reading", "append", "MR1", {}));
    expect(reading).toMatchObject({
      kind: "meter.reading",
      entity: "meter_reading",
      changed: null,
      detail: {
        meter: { id: "MT1", name: "Hours", unit: "h", kind: "counter", asset_id: ASSET },
        asset: { id: ASSET },
      },
      url: `https://cmms.plant.example/assets/${ASSET}`,
    });
    expect(reading?.record).toMatchObject({ value: 1204.5 });
    expect(p.events(p.op("meter_reading", "retract", "MR2", { retracts: "MR1" }))).toEqual([]);
  });
});

describe("the envelope (116.6)", () => {
  it("names a contractor, the system and an unknown actor; url is null without a link address", () => {
    const p = new Plant([
      editable("work_order", "W1", { number: "WO-1", site_id: SITE, title: "t" }),
    ]);
    const byContractor = p.events(p.op("work_order", "create", "W1", {}, ACME), ALL, null)[0];
    expect(byContractor?.actor).toEqual({ id: ACME, name: "Acme Electric", kind: "contractor" });
    expect(byContractor?.people).toEqual({ [ACME]: "Acme Electric" });
    expect(byContractor?.url).toBeNull();
    const bySystem = p.events(p.op("work_order", "create", "W1", {}, SYSTEM_ACTOR_ID))[0];
    expect(bySystem?.actor).toEqual({ id: SYSTEM_ACTOR_ID, name: null, kind: "system" });
    expect(bySystem?.people).toEqual({});
    const unknown = p.events(
      p.op("work_order", "create", "W1", {}, "01K0000000000000000000GONE"),
    )[0];
    expect(unknown?.actor).toEqual({
      id: "01K0000000000000000000GONE",
      name: null,
      kind: "person",
    });
  });

  it("people lists the helpers of a work order and the assignee, as names only", () => {
    const p = new Plant([
      editable("work_order", "W1", {
        number: "WO-1",
        site_id: SITE,
        title: "t",
        assignee_id: MIA,
        helper_ids: [ACME, "01K0000000000000000000GONE"],
      }),
    ]);
    const [event] = p.events(p.op("work_order", "create", "W1", {}));
    expect(event?.people).toEqual({
      [TOM]: "Tom Reyes",
      [MIA]: "Mia Chen",
      [ACME]: "Acme Electric",
    });
    expect(JSON.stringify(event)).not.toContain("tom@plant.example");
    expect(JSON.stringify(event)).not.toContain("+1 555 0100");
  });

  it("the id is stable across runs and replays; at is the op's HLC time", () => {
    const p = new Plant([
      editable("work_order", "W1", { number: "WO-1", site_id: SITE, title: "t" }),
    ]);
    const op = p.op("work_order", "create", "W1", {});
    const a = p.events(op)[0];
    const b = p.events(op)[0];
    expect(a?.id).toBe(b?.id);
    // A replay into a new epoch and a new sequence number keeps the op id and the HLC: same event id.
    const replayed = { ...op, epoch_id: "01K00000000000000000000E02", server_seq: 99 };
    const c = p.events(replayed)[0];
    expect(c?.id).toBe(a?.id);
    expect(c?.epoch).toBe("01K00000000000000000000E02");
    expect(c?.seq).toBe(99);
    expect(a?.at).toBe(new Date(T0 + 1000).toISOString());
    expect(a?.id).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/);
  });

  it("a record over the cap shrinks to { id, number }, with the flag", () => {
    const p = new Plant([
      editable("work_order", "W1", {
        number: "WO-1",
        site_id: SITE,
        title: "t",
        description: "x".repeat(WEBHOOK_BODY_MAX + 10),
      }),
    ]);
    const [event] = p.events(p.op("work_order", "create", "W1", {}));
    expect(event?.truncated).toBe(true);
    expect(event?.record).toEqual({ id: "W1", number: "WO-1" });
    expect(event?.detail).toBeNull();
    expect(bodyBytes(JSON.stringify(event))).toBeLessThan(WEBHOOK_BODY_MAX);
  });

  it("the seed ops of a fresh data dir make no event", () => {
    const p = new Plant();
    for (const [entity, id] of [
      ["org", "O1"],
      ["site", "S9"],
      ["storeroom", "SR9"],
      ["person", "P9"],
      ["membership", "M9"],
    ] as const) {
      expect(p.events(p.op(entity, "create", id, { name: "x" }, SYSTEM_ACTOR_ID))).toEqual([]);
    }
  });
});

describe("valueBefore (116.7 lookback)", () => {
  it("reads the create default, the last carrying update, and unknown past the log", () => {
    const p = new Plant();
    const create = p.op("purchase_order", "create", "PO1", { site_id: SITE });
    p.op("purchase_order", "update", "PO1", { note: "n" });
    const set = p.op("purchase_order", "update", "PO1", { status: "submitted" });
    const rejected = p.op("purchase_order", "update", "PO1", { status: "approved" }, TOM, {
      result: { status: "rejected", reason: "x" },
    });
    const other = p.op("purchase_order", "update", "PO2", { status: "sent" });
    const last = p.op("purchase_order", "update", "PO1", { status: "sent" });
    expect(valueBefore(p.log, create, "status", "draft")).toEqual({ known: false });
    expect(valueBefore(p.log, set, "status", "draft")).toEqual({ known: true, value: "draft" });
    expect(valueBefore(p.log, last, "status", "draft")).toEqual({
      known: true,
      value: "submitted",
    });
    expect(valueBefore(p.log, rejected, "status", "draft")).toEqual({
      known: true,
      value: "submitted",
    });
    expect(valueBefore(p.log, other, "status", "draft")).toEqual({ known: false });
    // A log that starts after the create (pruned).
    expect(valueBefore(p.log.slice(2), last, "status", "draft")).toEqual({
      known: true,
      value: "submitted",
    });
    expect(valueBefore(p.log.slice(3), last, "status", "draft")).toEqual({ known: false });
  });
});

// ----- 116.8: what never leaves -----

const SENTINEL = {
  clocks: "SENTINEL_CLOCKS_9f1",
  extra: "SENTINEL_EXTRA_2c7",
  checklist: "SENTINEL_CHECKLIST_77a",
  contact: "SENTINEL_CONTACT_e03@secret.example",
  email: "SENTINEL_EMAIL_5d2@secret.example",
  phone: "SENTINEL_PHONE_+1-555-0199",
  locale: "SENTINEL_LOCALE_zz",
  badge: "SENTINEL_BADGE_42",
  pin: "SENTINEL_PIN_hash",
  password: "SENTINEL_PASSWORD_hash",
  token: "SENTINEL_TOKEN_whsec_x",
  future: "SENTINEL_FUTURE_COLUMN_b8e",
} as const;

describe("what never leaves (116.8)", () => {
  /** A state in which every excluded column and every private person column holds a sentinel. */
  function hostile(): Plant {
    return new Plant([
      editable("person", TOM, {
        name: "Tom Reyes",
        email: SENTINEL.email,
        phone: SENTINEL.phone,
        locale: SENTINEL.locale,
        badge: SENTINEL.badge,
        pin_hash: SENTINEL.pin,
        password_hash: SENTINEL.password,
        token: SENTINEL.token,
      }),
      editable("person", MIA, { name: "Mia Chen", email: SENTINEL.email, phone: SENTINEL.phone }),
      {
        ...editable("work_order", "W1", {
          number: "WO-1",
          site_id: SITE,
          title: "t",
          status: "open",
          assignee_id: MIA,
          checklist_snapshot: { items: [SENTINEL.checklist] },
          _extra: { x: SENTINEL.extra },
        }),
        _clocks: { title: { hlc: SENTINEL.clocks, op_id: SENTINEL.clocks } },
      },
      editable("request", "R1", {
        number: "REQ-1",
        site_id: SITE,
        title: "r",
        status: "accepted",
        reporter_id: MIA,
        reporter_contact: SENTINEL.contact,
        _extra: { y: SENTINEL.extra },
      }),
      editable("purchase_order", "PO1", {
        number: "PO-1",
        site_id: SITE,
        vendor_id: "V1",
        status: "sent",
        _extra: { z: SENTINEL.extra },
      }),
      editable("vendor", "V1", { name: "Valley", email: SENTINEL.email, phone: SENTINEL.phone }),
      editable("part", "PT1", {
        code: "P-1",
        name: "Bearing",
        site_id: SITE,
        unit: "pcs",
        min_qty: 5,
        _extra: { w: SENTINEL.extra },
      }),
      editable("downtime_event", "D1", {
        site_id: SITE,
        asset_id: ASSET,
        started_at: 1,
        ended_at: null,
        _extra: { v: SENTINEL.extra },
      }),
      editable("asset", "A2", { site_id: SITE, name: "Saw", _extra: { u: SENTINEL.extra } }),
      editable("meter", "MT1", {
        site_id: SITE,
        asset_id: ASSET,
        name: "Hours",
        unit: "h",
        kind: "counter",
      }),
      row("meter_reading", "MR1", "x", {
        site_id: SITE,
        meter_id: "MT1",
        value: 1,
        _extra: { t: SENTINEL.extra },
      }),
    ]);
  }

  const FORBIDDEN = Object.values(SENTINEL);

  /**
   * Review S4: what the table says never leaves is filled in from the table itself, for every
   * entity whose row is a `record`, and every such row also gets a column nobody has listed (a new
   * contact or token column of some later migration): none of it may reach a body.
   */
  function poisoned(p: Plant, value: (n: number) => string = () => SENTINEL.extra): Plant {
    let n = 0;
    const recordEntities = new Set(Object.values(EVENT_ENTITY));
    for (const s of p.states) {
      if (!recordEntities.has(s.entity)) continue;
      for (const col of RECORD_COLUMNS[s.entity]?.excluded ?? []) {
        if (col !== "_clocks") s.fields[col] = { sentinel: value(n++) };
      }
      s.fields.future_contact_token = value(n++);
    }
    return p;
  }

  /** Every op the catalog turns into an event, run through `eventsOf` with the sentinels in the state. */
  function allOps(p: Plant, actor: string): AcceptedOp[] {
    const ops = [
      p.op("work_order", "create", "W1", {}, actor),
      p.op(
        "wo_status_transition",
        "append",
        "T1",
        { work_order_id: "W1", from_status: "open", to_status: "done" },
        actor,
      ),
      p.op("request", "create", "R1", {}, actor),
      p.op("request", "update", "R1", { status: "accepted" }, actor),
      p.op("request", "update", "R1", { status: "rejected" }, actor),
      p.op("purchase_order", "update", "PO1", { status: "submitted" }, actor),
      p.op("purchase_order", "update", "PO1", { status: "approved" }, actor),
      p.op("purchase_order", "update", "PO1", { status: "sent" }, actor),
      p.op("purchase_order", "update", "PO1", { status: "received" }, actor),
      p.op("inventory_movement", "append", "M1", {}, actor),
      p.op("downtime_event", "create", "D1", { ended_at: null }, actor),
      p.op("downtime_event", "update", "D1", { ended_at: 9 }, actor),
      p.op("asset", "create", "A2", {}, actor),
      p.op("meter_reading", "append", "MR1", {}, actor),
    ];
    p.states.push(
      row("inventory_movement", "M0", "X", {
        part_id: "PT1",
        storeroom_id: "SR1",
        site_id: SITE,
        delta: 10,
        reason: "receipt",
        at: 0,
        by: actor,
      }),
      row("inventory_movement", "M1", ops[9]?.op_id ?? "", {
        part_id: "PT1",
        storeroom_id: "SR1",
        site_id: SITE,
        delta: -8,
        reason: "consumption",
        at: 1,
        by: actor,
      }),
    );
    return ops;
  }

  it("no event of any kind carries an excluded column, a private person column or a secret", () => {
    const p = poisoned(hostile());
    const events = allOps(p, TOM).flatMap((op) => p.events(op));
    // Every kind of the catalog is generated at least once (review S4: it was 10 of 15).
    expect(new Set(events.map((e) => e.kind))).toEqual(new Set(WEBHOOK_EVENT_KINDS));
    for (const event of events) {
      const json = JSON.stringify(event);
      for (const sentinel of FORBIDDEN) expect(json).not.toContain(sentinel);
      for (const key of [
        "_clocks",
        "_extra",
        "checklist_snapshot",
        "reporter_contact",
        "email",
        "phone",
        "badge",
        "pin_hash",
        "password_hash",
        "future_contact_token",
      ]) {
        expect(json).not.toContain(`"${key}"`);
      }
    }
  });

  it("property: for random accepted ops no body contains an excluded column or a secret", () => {
    const sentinelValue = fc.constantFrom(...FORBIDDEN);
    fc.assert(
      fc.property(
        fc.array(fc.tuple(fc.nat(40), sentinelValue, sentinelValue), {
          minLength: 1,
          maxLength: 20,
        }),
        fc.constantFrom(TOM, ACME, MIA, SYSTEM_ACTOR_ID),
        (picks, actor) => {
          const p = poisoned(hostile(), (n) => FORBIDDEN[n % FORBIDDEN.length] ?? SENTINEL.extra);
          // Random sentinels in the excluded columns and in random extra columns of the rows.
          for (const [, a, b] of picks) {
            for (const s of p.states) {
              if (s.entity === "work_order")
                Object.assign(s.fields, { checklist_snapshot: { a }, _extra: { b } });
              if (s.entity === "request")
                Object.assign(s.fields, { reporter_contact: a, _extra: { b } });
              if (s.entity === "person") Object.assign(s.fields, { email: a, phone: b });
            }
          }
          const ops = allOps(p, actor);
          const order = picks
            .map(([n]) => ops[n % ops.length])
            .filter((o): o is AcceptedOp => o !== undefined);
          for (const op of order) {
            for (const event of p.events(op)) {
              const json = JSON.stringify(event);
              for (const sentinel of FORBIDDEN) if (json.includes(sentinel)) return false;
              for (const key of [
                "_clocks",
                "_extra",
                "checklist_snapshot",
                "reporter_contact",
                "future_contact_token",
              ]) {
                if (json.includes(`"${key}"`)) return false;
              }
            }
          }
          return true;
        },
      ),
      { numRuns: 150 },
    );
  });

  it("property: event ids are unique per (op, kind) and the same on a second run", () => {
    fc.assert(
      fc.property(fc.constantFrom(TOM, ACME), (actor) => {
        const p = hostile();
        const ops = allOps(p, actor);
        const first = ops.flatMap((op) => p.events(op));
        const second = ops.flatMap((op) => p.events(op));
        expect(second.map((e) => e.id)).toEqual(first.map((e) => e.id));
        expect(new Set(first.map((e) => e.id)).size).toBe(first.length);
      }),
      { numRuns: 100 },
    );
  });
});

describe("the column table (116.8, review S4)", () => {
  /** The entities whose rows leave: the catalog's records, and the purchase order's lines. */
  const ENTITIES = [...new Set([...Object.values(EVENT_ENTITY), "purchase_order_line"])].sort();

  it("lists the entities of the catalog and no other", () => {
    expect(Object.keys(RECORD_COLUMNS).sort()).toEqual(ENTITIES);
    // Every kind of the catalog has an entity; none is missing from the table.
    expect(Object.keys(EVENT_ENTITY).sort()).toEqual([...WEBHOOK_EVENT_KINDS].sort());
  });

  it("every column of those tables is «may leave» or «excluded» — a new column fails here until it is listed", async () => {
    const db = await newDb();
    const unlisted: string[] = [];
    const stale: string[] = [];
    const twice: string[] = [];
    for (const entity of ENTITIES) {
      const columns = db.all<{ name: string }>(`PRAGMA table_info(${entity})`).map((c) => c.name);
      expect(columns.length).toBeGreaterThan(5); // the table exists in the migrated schema
      const policy = RECORD_COLUMNS[entity];
      const leaves = new Set(policy?.leaves);
      const excluded = new Set(policy?.excluded);
      for (const c of columns) {
        if (!leaves.has(c) && !excluded.has(c)) unlisted.push(`${entity}.${c}`);
        if (leaves.has(c) && excluded.has(c)) twice.push(`${entity}.${c}`);
      }
      // a name in the table that the schema no longer has is a mistake too
      for (const c of [...leaves, ...excluded]) {
        if (!columns.includes(c)) stale.push(`${entity}.${c}`);
      }
      expect([...leaves].length).toBe(policy?.leaves.length); // no column listed twice in a list
      expect([...excluded].length).toBe(policy?.excluded.length);
    }
    expect(unlisted).toEqual([]);
    expect(twice).toEqual([]);
    expect(stale).toEqual([]);
  });

  it("the contact and secret columns of 116.8 are excluded, whatever else changes", () => {
    expect(RECORD_COLUMNS.work_order?.excluded).toContain("checklist_snapshot");
    expect(RECORD_COLUMNS.request?.excluded).toContain("reporter_contact");
    for (const [entity, policy] of Object.entries(RECORD_COLUMNS)) {
      expect(policy.excluded, entity).toContain("_extra");
      expect(
        policy.leaves.filter((c) => c.startsWith("_")),
        entity,
      ).toEqual([]);
    }
  });

  it("cleanRecord keeps what the table lets leave, in key order after the id, and nothing else", () => {
    const out = cleanRecord("request", "R9", {
      title: "t",
      reporter_contact: SENTINEL.contact,
      _extra: { a: SENTINEL.extra },
      _clocks: { x: 1 },
      future_contact_token: SENTINEL.future,
      status: "new",
      id: "ignored",
    });
    expect(out).toEqual({ id: "R9", status: "new", title: "t" });
    expect(Object.keys(out)).toEqual(["id", "status", "title"]);
    // an entity the table does not know lets nothing leave but its id
    expect(cleanRecord("person", "P1", { name: "x", email: SENTINEL.email })).toEqual({ id: "P1" });
  });

  it("a purchase order's lines carry the listed columns and the part's code and name only", () => {
    const p = new Plant([
      editable("part", "PT1", { code: "P-1", name: "Bearing", site_id: SITE }),
      editable("purchase_order", "PO1", { number: "PO-7", site_id: SITE, status: "sent" }),
      editable("purchase_order_line", "L1", {
        purchase_order_id: "PO1",
        site_id: SITE,
        part_id: "PT1",
        storeroom_id: "SR1",
        qty: 4,
        unit_price: 2.5,
        vendor_part_no: "V-1",
        note: SENTINEL.extra,
        future_contact_token: SENTINEL.future,
        _extra: { z: SENTINEL.extra },
      }),
    ]);
    const [event] = p.events(p.op("purchase_order", "update", "PO1", { status: "sent" }));
    const lines = (event?.detail?.lines ?? []) as Array<Record<string, unknown>>;
    expect(lines).toHaveLength(1);
    const allowed = new Set([
      ...(RECORD_COLUMNS.purchase_order_line?.leaves ?? []),
      "part_code",
      "part_name",
    ]);
    for (const line of lines) {
      for (const key of Object.keys(line)) expect(allowed.has(key), key).toBe(true);
    }
    expect(JSON.stringify(event)).not.toContain(SENTINEL.extra);
    expect(JSON.stringify(event)).not.toContain(SENTINEL.future);
  });

  it("each event's entity is its kind's entity in the table", () => {
    const p = new Plant([
      editable("work_order", "W1", { number: "WO-1", site_id: SITE, title: "t", status: "open" }),
      editable("request", "R1", { number: "REQ-1", site_id: SITE, title: "r", status: "new" }),
      editable("purchase_order", "PO1", { number: "PO-1", site_id: SITE, status: "sent" }),
      editable("downtime_event", "D1", { site_id: SITE, asset_id: ASSET, started_at: 1 }),
      editable("asset", "A2", { site_id: SITE, name: "Saw" }),
      editable("meter", "MT1", { site_id: SITE, asset_id: ASSET, name: "Hours" }),
      row("meter_reading", "MR1", "x", { site_id: SITE, meter_id: "MT1", value: 1 }),
    ]);
    const ops = [
      p.op("work_order", "create", "W1", {}),
      p.op("wo_status_transition", "append", "T1", {
        work_order_id: "W1",
        from_status: "open",
        to_status: "done",
      }),
      p.op("request", "create", "R1", {}),
      p.op("request", "update", "R1", { status: "accepted" }),
      p.op("request", "update", "R1", { status: "rejected" }),
      p.op("purchase_order", "update", "PO1", { status: "submitted" }),
      p.op("purchase_order", "update", "PO1", { status: "approved" }),
      p.op("purchase_order", "update", "PO1", { status: "sent" }),
      p.op("purchase_order", "update", "PO1", { status: "received" }),
      p.op("downtime_event", "create", "D1", { ended_at: null }),
      p.op("downtime_event", "update", "D1", { ended_at: 9 }),
      p.op("asset", "create", "A2", {}),
      p.op("meter_reading", "append", "MR1", {}),
    ];
    const events = ops.flatMap((op) => p.events(op));
    for (const e of events) expect(e.entity, e.kind).toBe(EVENT_ENTITY[e.kind as WebhookEventKind]);
    expect(new Set(events.map((e) => e.kind)).size).toBeGreaterThanOrEqual(14);
  });
});
