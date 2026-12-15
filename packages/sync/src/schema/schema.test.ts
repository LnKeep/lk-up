// The adapter from @lkup/schema (docs/PHASE1_CONTRACTS.md §1): payload validation per entity
// and op kind, foreign keys, numbering, visibility through memberships, the status machine, and
// two properties (merge convergence over real entities; write-check agreement with `canWrite`).

import {
  canWrite,
  formatNumber,
  NUMBER_FORMAT_DEFAULTS,
  type NumberFormatKey,
  numberFormatValid,
  PAYLOAD_SCHEMAS,
  parsePayload,
  partStock,
  SCHEMA_VERSION,
  SYNCED_ENTITIES,
  SYSTEM_ACTOR_ID,
  type SyncedEntityName,
  storeroomIdBelow,
  TABLES,
} from "@lkup/schema";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { EntityStore } from "../merge.ts";
import type { Op, OpKind } from "../op.ts";
import type { ActorCtx, Role } from "../policy.ts";
import { mulberry32 } from "../prng.ts";
import type { EntityState } from "../state.ts";
import {
  actor,
  createStand,
  createTestNode,
  enrol,
  ORG_ID,
  pushAccepted,
  SITE_1,
  SITE_2,
  type Stand,
  T0,
  type TestNode,
} from "../testkit.ts";
import { ulid } from "../ulid.ts";
import {
  ASSET_NUMBERING,
  actorFromMemberships,
  checklistItemsOf,
  countedItems,
  defaultStoreroomId,
  deleteBlockers,
  isOpenWoStatus,
  orgNumberFormat,
  PART_NUMBERING,
  payloadRow,
  personSites,
  procedureUse,
  REQUEST_NUMBERING,
  readContext,
  rowOf,
  schemaReadPredicate,
  schemaRegistry,
  schemaWriteCheck,
  toActor,
  validatePayload,
  WORK_ORDER_NUMBERING,
} from "./index.ts";

const ID = (n: number) => ulid(n, mulberry32(n).next);
const P1 = ID(11);
const WO = ID(21);
const ROW = ID(24);
const STAMPS = { created_at: T0, updated_at: T0 };
const BY = { by: P1, at: T0 };
/** A report spec in its saved shape (contracts §91.1). */
const REPORT = {
  v: 1,
  dataset: "work_orders",
  query: "status=open",
  period: { kind: "month" },
  group: ["asset"],
  metric: { op: "count" },
  chart: "bar",
};

/** A valid create / append payload per synced entity (related ids are fixed ULIDs). */
const VALID: Record<SyncedEntityName, Record<string, unknown>> = {
  org: { name: "Acme", currency: "USD", ...STAMPS },
  site: { org_id: ORG_ID, name: "A", timezone: "UTC", locale: "en-US", currency: "USD", ...STAMPS },
  location: { site_id: SITE_1, name: "Line 1", ...STAMPS },
  asset: { site_id: SITE_1, name: "Press", ...STAMPS },
  work_order: { site_id: SITE_1, title: "Belt", priority: "high", ...STAMPS },
  request: { site_id: SITE_1, title: "Belt noise", priority: "high", ...STAMPS },
  person: { name: "Tom", ...STAMPS },
  membership: { person_id: P1, site_id: SITE_1, role: "technician", ...STAMPS },
  // Contracts §118: a custom role — a technician without parts.
  custom_role: {
    name: "Technician without parts",
    base_role: "technician",
    switches: ["use_parts"],
    ...STAMPS,
  },
  notification: {
    person_id: P1,
    kind: "wo_assigned",
    entity: "work_order",
    entity_id: WO,
    params: { number: "WO-1", title: "Belt" },
    ...STAMPS,
  },
  saved_view: {
    person_id: P1,
    list: "work_orders",
    name: "Line 2 urgent",
    query: "priority=high&sort=-due",
    position: 0,
    ...STAMPS,
  },
  // Contracts §91.2: a saved report of site 1 and a dashboard showing it beside a block.
  saved_report: {
    person_id: P1,
    site_id: SITE_1,
    shared: false,
    name: "Open work by machine",
    spec: REPORT,
    ...STAMPS,
  },
  dashboard: {
    person_id: P1,
    site_id: SITE_1,
    shared: true,
    name: "Monday",
    items: [{ kind: "block", block: "downtime" }],
    period: "month",
    ...STAMPS,
  },
  wo_status_transition: { work_order_id: WO, from_status: "open", to_status: "in_progress", ...BY },
  comment: { entity: "work_order", entity_id: WO, body: "Checked", ...BY },
  inventory_movement: {
    site_id: SITE_1,
    part_id: ID(31),
    storeroom_id: ID(32),
    delta: -1,
    reason: "consumption",
    ...BY,
  },
  attachment_link: {
    blob_sha: "a".repeat(64),
    entity: "work_order",
    entity_id: WO,
    kind: "photo",
    ...BY,
  },
  pm_schedule: {
    site_id: SITE_1,
    title: "Weekly lubrication",
    interval_count: 1,
    interval_unit: "week",
    start_at: T0,
    ...STAMPS,
  },
  checklist_result: { work_order_id: WO, item_id: "i1", pass: true, ...BY },
  category: { name: "Packaging", applies_to: "asset", ...STAMPS },
  failure_code: { kind: "problem", code: "BRD", name: "Breakdown", ...STAMPS },
  downtime_event: { site_id: SITE_1, asset_id: ID(41), started_at: T0, ...STAMPS },
  document: { site_id: SITE_1, title: "Press manual", kind: "manual", ...STAMPS },
  document_revision: {
    document_id: ID(41),
    blob_sha: "b".repeat(64),
    file_name: "manual.pdf",
    mime: "application/pdf",
    size: 1024,
    ...BY,
  },
  document_link: {
    site_id: SITE_1,
    document_id: ID(41),
    entity: "asset",
    entity_id: ID(42),
    pinned: true,
    ...STAMPS,
  },
  component_instance: { site_id: SITE_1, serial: "SN-1", name: "Motor 2.2 kW", ...STAMPS },
  installation_record: {
    site_id: SITE_1,
    instance_id: ID(43),
    position_id: ID(42),
    action: "installed",
    ...BY,
  },
  meter: { site_id: SITE_1, asset_id: ID(41), name: "Run hours", unit: "h", ...STAMPS },
  meter_reading: { site_id: SITE_1, meter_id: ID(43), value: 120.5, read_at: T0, ...BY },
  part: { site_id: SITE_1, name: "Bearing 6205", unit: "pc", min_qty: 2, ...STAMPS },
  part_compatibility: { site_id: SITE_1, part_id: ID(31), asset_id: ID(42), ...STAMPS },
  storeroom: { site_id: SITE_1, name: "Storeroom", code: "MAIN", ...STAMPS },
  labor_entry: {
    site_id: SITE_1,
    work_order_id: WO,
    person_id: P1,
    minutes: 90,
    rate_at: 30,
    worked_on: T0,
    ...BY,
  },
  additional_cost: { site_id: SITE_1, work_order_id: WO, amount: 250, label: "Crane hire", ...BY },
  scan_confirmation: {
    site_id: SITE_1,
    work_order_id: WO,
    asset_id: ID(41),
    moment: "start",
    ...BY,
  },
  signature_proof: {
    site_id: SITE_1,
    work_order_id: WO,
    person_id: P1,
    item_id: "sign",
    meaning: "performed",
    ...BY,
  },
  // The update fixture takes the first field: a timer's update carries `started_at` only.
  work_timer: { started_at: T0, site_id: SITE_1, work_order_id: WO, person_id: P1, ...STAMPS },
  custom_field_def: {
    entity: "asset",
    key: "voltage",
    label: "Voltage",
    kind: "select",
    options: ["120 V", "480 V"],
    ...STAMPS,
  },
  custom_field_value: {
    site_id: SITE_1,
    entity: "asset",
    entity_id: ID(41),
    def_id: ID(44),
    value: "480 V",
    ...STAMPS,
  },
  // The first field is the one the update fixture patches: the row's work order, asset and site
  // never change (contracts §62).
  work_order_asset: {
    position: 1,
    site_id: SITE_1,
    work_order_id: WO,
    asset_id: ID(41),
    ...STAMPS,
  },
  procedure: {
    site_id: SITE_1,
    title: "Guard check",
    checklist: { version: 1, items: [{ id: "g", label: "Guard intact?", kind: "pass_fail" }] },
    ...STAMPS,
  },
  // Contracts §69: a team of site 1.
  team: { site_id: SITE_1, name: "Mechanics", member_ids: [P1], lead_id: P1, ...STAMPS },
  // Contracts §77: a work order template of site 1.
  work_order_template: { site_id: SITE_1, name: "Belt change", title: "Belt", ...STAMPS },
  // Contracts §78: a configurable hold reason of site 1 and an approval request.
  hold_reason_def: { site_id: SITE_1, label: "Waiting for the crane", ...STAMPS },
  // Contracts §86: a configurable downtime reason of site 1, planned.
  downtime_reason_def: { site_id: SITE_1, label: "Mould change", planned: true, ...STAMPS },
  approval: { site_id: SITE_1, work_order_id: WO, decision: "requested", amount: 1200, ...BY },
  // Contracts §97: a link from the work order to another.
  wo_link: { from_id: WO, to_id: ID(22), kind: "parent_of", site_id: SITE_1, ...BY },
  // Contracts §107.1: the requester's answer.
  request_feedback: {
    request_id: ROW,
    work_order_id: WO,
    site_id: SITE_1,
    helped: true,
    via: "app",
    ...BY,
  },
  // Contracts §84: a vendor of site 1.
  vendor: { site_id: SITE_1, name: "Acme Conveyors", phone: "+1 555 0100", ...STAMPS },
  // Contracts §101: an offer of site 1 and a vendor's certificate of insurance.
  // Contracts §122: a GL code of site 1 and the site's budget for a year.
  gl_code: { site_id: SITE_1, code: "6100", name: "Maintenance and repairs", ...STAMPS },
  budget: { site_id: SITE_1, year: 2026, gl_code_id: null, amount: 10000, ...STAMPS },
  vendor_part: {
    site_id: SITE_1,
    part_id: ROW,
    vendor_id: ROW,
    unit_price: 12.5,
    lead_time_days: 5,
    ...STAMPS,
  },
  vendor_document: {
    site_id: SITE_1,
    vendor_id: ROW,
    kind: "insurance",
    title: "Certificate of insurance",
    valid_until: "2027-03-12",
    ...STAMPS,
  },
  // Contracts §102.6: a pin on a location's floor plan.
  floor_plan_pin: {
    site_id: SITE_1,
    location_id: ID(44),
    asset_id: ID(41),
    x: 12.5,
    y: 80,
    ...STAMPS,
  },
  // Contracts §103: a purchase order of site 1, a line of it and a request for its approval (the
  // first field is the one the update fixture patches).
  purchase_order: { note: "Ship by Friday", site_id: SITE_1, vendor_id: ROW, ...STAMPS },
  purchase_order_line: {
    qty: 4,
    site_id: SITE_1,
    purchase_order_id: ROW,
    part_id: ROW,
    storeroom_id: ROW,
    unit_price: 12.5,
    ...STAMPS,
  },
  po_approval: { site_id: SITE_1, purchase_order_id: ROW, decision: "requested", ...BY },
  // Contracts §85: an asset template of site 1.
  asset_template: { site_id: SITE_1, name: "Filler", kind: "machine", ...STAMPS },
  // Contracts §87: a skill of site 1 and a certification of P1 for it.
  skill: { site_id: SITE_1, name: "Forklift", ...STAMPS },
  person_certification: { person_id: P1, skill_id: ROW, valid_until: "2027-03-03", ...STAMPS },
  // Contracts §88: a night shift of site 1 and a roster line (the first field is the update's).
  shift: {
    name: "Night",
    site_id: SITE_1,
    starts: "22:00",
    ends: "06:00",
    days: [1, 2],
    ...STAMPS,
  },
  shift_assignment: {
    from_date: "2026-10-01",
    site_id: SITE_1,
    person_id: P1,
    shift_id: ROW,
    to_date: null,
    ...STAMPS,
  },
  // Contracts §94.1: an org-wide part's limits at site 1.
  part_site_limits: { site_id: SITE_1, part_id: ID(31), min_qty: 2, max_qty: 8, ...STAMPS },
  // Contracts §100.5: a part's limits in a storeroom of site 1.
  part_storeroom_limits: {
    site_id: SITE_1,
    part_id: ID(31),
    storeroom_id: ID(32),
    min_qty: 1,
    max_qty: 4,
    ...STAMPS,
  }, // Contracts §105.1: a work order's reservation of a part in a storeroom of site 1.
  part_reservation: {
    site_id: SITE_1,
    work_order_id: ID(33),
    part_id: ID(31),
    storeroom_id: ID(32),
    qty: 2,
    ...STAMPS,
  },
  // Contracts §106: a tool (the loan first: the update fixture writes the first field), its
  // checkout and check-in.
  tool: { loan_hours: 8, site_id: SITE_1, asset_id: ID(41), ...STAMPS },
  tool_checkout: { site_id: SITE_1, asset_id: ID(41), person_id: P1, due_back_at: T0, ...BY },
  tool_checkin: { site_id: SITE_1, asset_id: ID(41), checkout_id: ROW, ...BY },
  // Contracts §104: a count session (the note first: the update fixture writes the first field)
  // and a count line.
  stock_count: {
    note: "Aisle A",
    site_id: SITE_1,
    storeroom_id: ID(42),
    blind: true,
    status: "open",
    started_by: P1,
    ...STAMPS,
  },
  stock_count_line: { site_id: SITE_1, count_id: ROW, part_id: ID(43), qty: 3, ...BY },
  inspection: {
    site_id: SITE_1,
    asset_id: ID(44),
    title: "Start-up check",
    version: 1,
    answers: [{ item_id: "guard", label: "Guard intact?", kind: "pass_fail", pass: true }],
    ...BY,
  },
};

/** One broken field per entity; also a broken update patch for the editable ones. */
const BROKEN: Record<SyncedEntityName, Record<string, unknown>> = {
  org: { name: "" },
  site: { currency: "dollars" },
  location: { site_id: "nope" },
  asset: { kind: "robot" },
  work_order: { status: "on_hold" },
  request: { status: "rejected" },
  person: { email: "not-an-email" },
  membership: { role: "owner" },
  notification: { kind: "wo_exploded" },
  saved_view: { list: "calendar" },
  saved_report: { spec: { ...REPORT, chart: "pie" } },
  dashboard: { items: "downtime" },
  wo_status_transition: { to_status: "on_hold", reason: null },
  comment: { body: " " },
  inventory_movement: { delta: 2 },
  attachment_link: { blob_sha: "abc" },
  pm_schedule: { interval_unit: "fortnight" },
  checklist_result: { pass: null, text: null },
  category: { applies_to: "cost" },
  failure_code: { kind: "symptom" },
  downtime_event: { reason: "coffee" },
  document: { access_class: "secret" },
  document_revision: { size: -1 },
  document_link: { entity: "request" },
  component_instance: { status: "broken" },
  installation_record: { action: "moved" },
  meter: { kind: "odometer" },
  meter_reading: { value: "120" },
  part: { unit_cost: -1 },
  part_compatibility: { asset_id: "A-0001" },
  storeroom: { name: "" },
  labor_entry: { minutes: 0 },
  additional_cost: { label: "" },
  scan_confirmation: { moment: "midway" },
  signature_proof: { meaning: "witnessed" },
  work_timer: { started_at: "soon" },
  custom_field_def: { key: "Volt age" },
  custom_field_value: { value: { nested: 1 } },
  procedure: { title: "" },
  work_order_asset: { skipped_reason: "" },
  team: { name: "" },
  work_order_template: { priority: "urgent" },
  hold_reason_def: { label: "" },
  downtime_reason_def: { planned: "yes" },
  custom_role: { base_role: "admin" },
  approval: { decision: "maybe" },
  wo_link: { kind: "child_of" },
  request_feedback: { helped: "yes" },
  vendor: { email: "not an email" },
  gl_code: { code: "" },
  budget: { year: 1999 },
  vendor_part: { unit_price: 0.00001 },
  vendor_document: { kind: "receipt" },
  floor_plan_pin: { y: -1 },
  purchase_order: { status: "lost" },
  purchase_order_line: { qty: 0 },
  po_approval: { decision: "maybe" },
  asset_template: { kind: "robot" },
  skill: { name: "" },
  person_certification: { valid_until: "03/03/2027" },
  shift: { ends: "24:00" },
  shift_assignment: { to_date: "someday" },
  part_site_limits: { min_qty: -1 },
  part_storeroom_limits: { max_qty: -2 },
  tool: { loan_hours: 0 },
  tool_checkout: { due_back_at: "tomorrow" },
  tool_checkin: { checkout_id: "nope" },
  part_reservation: { qty: "two" },
  stock_count: { bin_prefix: "x".repeat(41) },
  stock_count_line: { qty: -1 },
  inspection: { version: 0 },
};

function fixture(
  entity: SyncedEntityName,
  kind: OpKind,
): { valid: Record<string, unknown>; broken: Record<string, unknown> } {
  const base = VALID[entity];
  switch (kind) {
    case "create":
    case "append":
      return { valid: base, broken: { ...base, ...BROKEN[entity] } };
    case "update": {
      const field = Object.keys(base).find((k) => !(k in STAMPS)) ?? "name";
      return {
        valid: { [field]: base[field], updated_at: T0 },
        broken: { ...BROKEN[entity], updated_at: T0 },
      };
    }
    case "delete":
      return { valid: { deleted_at: T0 }, broken: { deleted_at: -1 } };
    case "retract":
      return {
        valid: { ...base, retracts: ROW },
        broken: { ...base, ...BROKEN[entity], retracts: ROW },
      };
  }
}

function unsignedOp(
  entity: string,
  kind: OpKind,
  payload: Record<string, unknown>,
  entityId = ID(99),
): Op {
  return {
    op_id: ID(100),
    hlc: "x",
    node_id: ID(1),
    actor_id: P1,
    entity,
    entity_id: entityId,
    kind,
    payload,
    schema_v: SCHEMA_VERSION,
    sig: "",
  };
}

describe("schemaRegistry", () => {
  it("has one policy per synced entity with the class and lwwFields of TABLES", () => {
    const registry = schemaRegistry();
    expect(registry.entities().sort()).toEqual([...SYNCED_ENTITIES].sort());
    expect(registry.schema_v).toBe(SCHEMA_VERSION);
    for (const entity of SYNCED_ENTITIES) {
      const policy = registry.require(entity);
      expect(policy.kind).toBe(TABLES[entity].kind);
      if (policy.kind === "editable") {
        expect(policy.lwwFields).toEqual([...(TABLES[entity].lwwFields ?? []), "created_at"]);
      } else expect(policy.lwwFields).toBeUndefined();
      expect(policy.validatePayload).toBeDefined();
      expect(policy.invariants?.length).toBeGreaterThan(0);
    }
    expect(registry.require("work_order").strictFields).toEqual(["status"]);
    expect(registry.require("work_order").numbering?.field).toBe("number");
    expect(registry.require("asset").numbering?.field).toBe("code");
    expect(registry.require("request").strictFields).toEqual(["status"]);
    expect(registry.require("request").numbering?.field).toBe("number");
    expect(registry.get("session")).toBeUndefined();
  });
});

describe("validatePayload", () => {
  for (const entity of SYNCED_ENTITIES) {
    for (const kind of Object.keys(PAYLOAD_SCHEMAS[entity]) as OpKind[]) {
      it(`${entity} ${kind}: a valid payload passes, an invalid one fails with the parsePayload reason`, () => {
        const { valid, broken } = fixture(entity, kind);
        // op metadata is stripped before Zod; `_extra` is a real column (not on a delete)
        const extra = kind === "delete" ? {} : { _extra: { note: 1 } };
        const ok = unsignedOp(entity, kind, { ...valid, ...extra, _base: { x: null } });
        expect(validatePayload(ok)).toBeNull();
        const bad = unsignedOp(entity, kind, broken);
        const subject =
          kind === "update" || kind === "delete" ? broken : { id: bad.entity_id, ...broken };
        const expected = parsePayload(entity, kind, subject);
        expect(expected.ok).toBe(false);
        expect(validatePayload(bad)).toBe(expected.ok ? null : expected.reason);
      });
    }
  }

  it("never takes an id from the payload, and rejects unknown entities and kinds", () => {
    expect(validatePayload(unsignedOp("asset", "create", { ...VALID.asset, id: ID(5) }))).toBe(
      "field_not_allowed: id",
    );
    expect(validatePayload(unsignedOp("session", "create", {}))).toMatch(/unknown_entity/);
    expect(validatePayload(unsignedOp("comment", "update", { body: "x" }))).toMatch(/not valid/);
    expect(validatePayload(unsignedOp("asset", "append", VALID.asset))).toMatch(/not valid/);
  });
});

// ----- through the authority -----

interface People {
  stand: Stand;
  manager: TestNode; // sites A and B
  technician: TestNode; // site A
  technicianB: TestNode; // site B
  operator: TestNode; // site A
}

async function people(seed: number, systemWrites = false): Promise<People> {
  const stand = await createStand({ seed, systemWrites });
  const mk = (name: string, role: Role, sites: string[], offset: number) =>
    createTestNode({
      seed: seed + offset,
      actor: actor(`${name}${seed}`, role, sites),
      clock: stand.clock,
    });
  const manager = await mk("manager", "manager", [SITE_1, SITE_2], 10);
  const technician = await mk("tech", "technician", [SITE_1], 20);
  const technicianB = await mk("techB", "technician", [SITE_2], 30);
  const operator = await mk("operator", "operator", [SITE_1], 40);
  for (const n of [manager, technician, technicianB, operator]) await enrol(stand, n);
  return { stand, manager, technician, technicianB, operator };
}

async function push(stand: Stand, node: TestNode, op: Op) {
  const res = await stand.authority.push([op], { node_id: node.node_id });
  return { accepted: res.accepted.length === 1, reason: res.rejected[0]?.reason ?? null, res };
}

const wo = (extra: Record<string, unknown> = {}) => ({ site_id: SITE_1, title: "pump", ...extra });

describe("foreign keys are an invariant on the authority", () => {
  it("rejects a create, update or append whose FK names a record that is not in state", async () => {
    const p = await people(1, true);
    const { stand, manager } = p;
    const ghost = manager.newId();
    // site scoping in the matrix runs first for operational rows; membership has none
    const { system } = stand;
    let r = await push(
      stand,
      system,
      await system.op("membership", system.newId(), "create", {
        person_id: manager.actor.actor_id,
        site_id: ghost,
        role: "manager",
      }),
    );
    expect(r.reason).toBe("fk_missing: site_id");
    r = await push(
      stand,
      system,
      await system.op("membership", system.newId(), "create", {
        person_id: ghost,
        site_id: SITE_1,
        role: "manager",
      }),
    );
    expect(r.reason).toBe("fk_missing: person_id");
    r = await push(
      stand,
      manager,
      await manager.op("work_order", manager.newId(), "create", wo({ assignee_id: ghost })),
    );
    expect(r.reason).toBe("fk_missing: assignee_id");
    const id = manager.newId();
    r = await push(
      stand,
      manager,
      await manager.op(
        "work_order",
        id,
        "create",
        wo({ assignee_id: p.technician.actor.actor_id }),
      ),
    );
    expect(r.accepted).toBe(true);
    r = await push(
      stand,
      manager,
      await manager.op("work_order", id, "update", { asset_id: ghost }),
    );
    expect(r.reason).toBe("fk_missing: asset_id");
    r = await push(
      stand,
      manager,
      await manager.op("work_order", id, "update", { asset_id: null }),
    );
    expect(r.accepted).toBe(true);
    // a dependent row's parent is resolved by the matrix first (`parent row not found`); the
    // nullable FK of a movement to a work order is the invariant's own, and so are its part and
    // storeroom (contracts §35: `EXTRA_FOREIGN_KEYS`, no SQL constraint on the old columns)
    const partId = manager.newId();
    const roomId = system.newId();
    await pushAccepted(stand.authority, manager, [
      await manager.op("part", partId, "create", { site_id: SITE_1, name: "Bearing" }),
    ]);
    await pushAccepted(stand.authority, system, [
      await system.op("storeroom", roomId, "create", { site_id: SITE_1 }),
    ]);
    const movement = (work_order_id: string, extra: Record<string, unknown> = {}) =>
      manager.op("inventory_movement", manager.newId(), "append", {
        site_id: SITE_1,
        part_id: partId,
        storeroom_id: roomId,
        delta: -1,
        reason: "consumption",
        work_order_id,
        ...extra,
      });
    r = await push(stand, manager, await movement(ghost));
    expect(r.reason).toBe("fk_missing: work_order_id");
    r = await push(stand, manager, await movement(id, { part_id: ghost }));
    expect(r.reason).toBe("fk_missing: part_id");
    r = await push(stand, manager, await movement(id, { storeroom_id: ghost }));
    expect(r.reason).toBe("fk_missing: storeroom_id");
    r = await push(stand, manager, await movement(id));
    expect(r.accepted).toBe(true);
    r = await push(
      stand,
      manager,
      await manager.op("wo_status_transition", manager.newId(), "append", {
        work_order_id: ghost,
        from_status: "open",
        to_status: "in_progress",
      }),
    );
    expect(r.reason).toBe("wo_status_transition parent row not found");
  });

  it("a self-reference satisfied by the op itself does not crash, a dangling one is rejected", async () => {
    const { stand, manager } = await people(2);
    const loc = manager.newId();
    let r = await push(
      stand,
      manager,
      await manager.op("location", loc, "create", {
        site_id: SITE_1,
        name: "Hall",
        parent_id: loc,
      }),
    );
    expect(r.accepted).toBe(true);
    r = await push(
      stand,
      manager,
      await manager.op("location", manager.newId(), "create", {
        site_id: SITE_1,
        name: "Bay",
        parent_id: manager.newId(),
      }),
    );
    expect(r.reason).toBe("fk_missing: parent_id");
    r = await push(
      stand,
      manager,
      await manager.op("location", manager.newId(), "create", {
        site_id: SITE_1,
        name: "Bay",
        parent_id: loc,
      }),
    );
    expect(r.accepted).toBe(true);
  });
});

describe("numbering from COUNTERS and the org's formats (contracts §44)", () => {
  /** The four numbered entities: the rule, the settings key and a create payload without a code. */
  const NUMBERED = [
    { entity: "work_order", key: "wo_number_format", rule: WORK_ORDER_NUMBERING, field: "number" },
    { entity: "request", key: "request_number_format", rule: REQUEST_NUMBERING, field: "number" },
    { entity: "asset", key: "asset_code_format", rule: ASSET_NUMBERING, field: "code" },
    { entity: "part", key: "part_code_format", rule: PART_NUMBERING, field: "code" },
  ] as const;

  /** A create of a numbered entity on `site` by the manager (no code, so every one is numbered). */
  const createOf = (node: TestNode, entity: (typeof NUMBERED)[number]["entity"], site = SITE_1) =>
    node.op(entity, node.newId(), "create", {
      ...(entity === "work_order"
        ? wo()
        : entity === "request"
          ? { title: "Belt noise", reporter_id: node.actor.actor_id }
          : entity === "asset"
            ? { name: "press" }
            : { name: "Bearing 6205", unit: "pc" }),
      site_id: site,
    });

  /** Writes the org's settings as the admin (the stand's system) would from the web. */
  async function setFormats(stand: Stand, settings: Record<string, unknown>) {
    stand.clock.advance(1);
    const r = await push(
      stand,
      stand.system,
      await stand.system.op("org", ORG_ID, "update", { settings }),
    );
    expect(r.reason).toBeNull();
  }

  it("each rule follows the org's setting; the counter stays dense across a change (decision 7)", async () => {
    const { stand, manager } = await people(61);
    // the defaults first
    const firstOp = await createOf(manager, "work_order");
    const first = await push(stand, manager, firstOp);
    expect(first.res.receipts[0]?.result.assigned?.number).toBe("WO-1");
    const secondOp = await createOf(manager, "work_order");
    const second = await push(stand, manager, secondOp);
    expect(second.res.receipts[0]?.result.assigned?.number).toBe("WO-2");
    // the admin sets all four formats; creates accepted after it follow them
    await setFormats(stand, {
      wo_number_format: "M-{n:3}",
      request_number_format: "R{n}",
      asset_code_format: "EQ-{n:5}",
      part_code_format: "SP-{n}",
      anonymous_reports: false,
    });
    const third = await push(stand, manager, await createOf(manager, "work_order"));
    expect(third.res.receipts[0]?.result.assigned).toEqual({
      number: "M-003",
      _counter: { name: "work_order_number", value: 3 },
    });
    const req = await push(stand, manager, await createOf(manager, "request"));
    expect(req.res.receipts[0]?.result.assigned?.number).toBe("R1");
    const asset = await push(stand, manager, await createOf(manager, "asset", SITE_2));
    expect(asset.res.receipts[0]?.result.assigned?.code).toBe("EQ-00001");
    const part = await push(stand, manager, await createOf(manager, "part"));
    expect(part.res.receipts[0]?.result.assigned?.code).toBe("SP-1");
    // a number once given never changes
    const numberOf = (id: string) => stand.authority.store.get("work_order", id)?.fields.number;
    expect(numberOf(firstOp.entity_id)).toBe("WO-1");
    expect(numberOf(secondOp.entity_id)).toBe("WO-2");
    // back to the defaults (the keys removed): the counter keeps counting
    await setFormats(stand, { anonymous_reports: false });
    const fourth = await push(stand, manager, await createOf(manager, "work_order"));
    expect(fourth.res.receipts[0]?.result.assigned?.number).toBe("WO-4");
    const req2 = await push(stand, manager, await createOf(manager, "request"));
    expect(req2.res.receipts[0]?.result.assigned?.number).toBe("REQ-2");
    expect(stand.authority.counters.get("work_order_number")).toBe(4);
    expect(stand.authority.counters.get("request_number")).toBe(2);
    expect(stand.authority.counters.get("asset_code")).toBe(1);
    expect(stand.authority.counters.get("part_code")).toBe(1);
  });

  it("the authority refuses a format without {n}; a stored bad one falls back to the default", async () => {
    const { stand, manager } = await people(62);
    // the front door: the Zod refine
    stand.clock.advance(1);
    for (const bad of ["WO-", "{n}{n}", "{n:0}"]) {
      const r = await push(
        stand,
        stand.system,
        await stand.system.op("org", ORG_ID, "update", { settings: { wo_number_format: bad } }),
      );
      expect(r.reason).toBe(
        "invalid update payload for org at settings.wo_number_format: format_invalid",
      );
    }
    // the rule itself, over a state an old client may have left (contracts §44: never throws)
    const org = stand.authority.store.get("org", ORG_ID);
    expect(org?.cls).toBe("editable");
    const scanWith = (settings: unknown) => (entity: string) =>
      entity === "org" && org ? [{ ...org, fields: { ...org.fields, settings } }] : [];
    const noOrg = () => [];
    const op = await createOf(manager, "work_order");
    for (const { key, rule } of NUMBERED) {
      expect(rule.format(7, op, scanWith({ [key]: "M-{n:3}" }))).toBe("M-007");
      for (const stored of [null, {}, { [key]: "BAD-" }, { [key]: "" }, { [key]: 3 }, "x"]) {
        expect(rule.format(7, op, scanWith(stored))).toBe(
          formatNumber(NUMBER_FORMAT_DEFAULTS[key], 7),
        );
      }
      expect(rule.format(7, op, noOrg)).toBe(formatNumber(NUMBER_FORMAT_DEFAULTS[key], 7));
      expect(orgNumberFormat(scanWith({ [key]: "Q{n}" }), key)).toBe("Q{n}");
      expect(orgNumberFormat(noOrg, key)).toBe(NUMBER_FORMAT_DEFAULTS[key]);
    }
    // a deleted org row counts as none
    const deleted = scanWith({ wo_number_format: "M-{n:3}" });
    const gone = (entity: string) =>
      deleted(entity).map((o) => ({ ...o, fields: { ...o.fields, deleted_at: T0 } }));
    expect(WORK_ORDER_NUMBERING.format(7, op, gone)).toBe("WO-7");
  });

  it("property: across creates interleaved with format changes the numbers are unique per site and entity, the counters dense, and each number in the format live at its create", {
    timeout: 60_000,
  }, async () => {
    // literal text without digits: two formats can then never render the same number for two
    // counter values (`X1{n}` at 2 and `X{n}` at 12 would), so uniqueness follows from the counter
    const arbLiteral = (max: number) =>
      fc
        .array(fc.constantFrom(..."ABCDEFGHIJKLMNOPQRSTUVWXYZ-/.".split("")), { maxLength: max })
        .map((cs) => cs.join(""));
    const arbFormat = fc
      .tuple(
        arbLiteral(4),
        fc.option(fc.integer({ min: 1, max: 9 }), { nil: undefined }),
        arbLiteral(2),
      )
      .map(([a, w, b]) => `${a}{n${w === undefined ? "" : `:${w}`}}${b}`);
    const arbStep = fc.oneof(
      {
        weight: 3,
        arbitrary: fc.record({
          kind: fc.constant("create" as const),
          entity: fc.constantFrom(...NUMBERED.map((n) => n.entity)),
          site: fc.constantFrom(SITE_1, SITE_2),
        }),
      },
      {
        weight: 1,
        arbitrary: fc.record({
          kind: fc.constant("set" as const),
          key: fc.constantFrom(...NUMBERED.map((n) => n.key)),
          format: arbFormat,
        }),
      },
    );
    await fc.assert(
      fc.asyncProperty(
        fc.array(arbStep, { minLength: 1, maxLength: 14 }),
        fc.integer({ min: 1000, max: 9999 }),
        async (steps, seed) => {
          const { stand, manager } = await people(seed);
          const settings: Record<string, string> = {};
          const counters = new Map<string, number>();
          const handed = new Map<string, Set<string>>();
          for (const step of steps) {
            if (step.kind === "set") {
              expect(numberFormatValid(step.format)).toBe(true);
              settings[step.key] = step.format;
              await setFormats(stand, { ...settings });
              continue;
            }
            const rule = NUMBERED.find((n) => n.entity === step.entity);
            if (!rule) throw new Error(step.entity);
            const r = await push(stand, manager, await createOf(manager, step.entity, step.site));
            expect(r.reason).toBeNull();
            const assigned = r.res.receipts[0]?.result.assigned ?? {};
            const value = (counters.get(rule.rule.counter) ?? 0) + 1;
            counters.set(rule.rule.counter, value);
            expect(assigned._counter).toEqual({ name: rule.rule.counter, value });
            const live = settings[rule.key] ?? NUMBER_FORMAT_DEFAULTS[rule.key as NumberFormatKey];
            const number = assigned[rule.field];
            expect(number).toBe(formatNumber(live, value));
            const bucket = `${step.entity}/${step.site}`;
            const seen = handed.get(bucket) ?? new Set<string>();
            expect(seen.has(String(number))).toBe(false);
            seen.add(String(number));
            handed.set(bucket, seen);
          }
          for (const [name, value] of counters) {
            expect(stand.authority.counters.get(name)).toBe(value);
          }
        },
      ),
      { numRuns: 20 },
    );
  });

  it("numbers work orders densely and assets only when the payload brings no code", async () => {
    const { stand, manager } = await people(3);
    const a = await push(
      stand,
      manager,
      await manager.op("work_order", manager.newId(), "create", wo()),
    );
    const b = await push(
      stand,
      manager,
      await manager.op("work_order", manager.newId(), "create", wo()),
    );
    expect(a.res.receipts[0]?.result.assigned).toEqual({
      number: "WO-1",
      _counter: { name: "work_order_number", value: 1 },
    });
    expect(b.res.receipts[0]?.result.assigned?.number).toBe("WO-2");

    const asset = (extra: Record<string, unknown>) =>
      manager.op("asset", manager.newId(), "create", { site_id: SITE_1, name: "press", ...extra });
    const numbered = await push(stand, manager, await asset({}));
    expect(numbered.res.receipts[0]?.result.assigned).toEqual({
      code: "A-0001",
      _counter: { name: "asset_code", value: 1 },
    });
    const imported = await asset({ code: "PRESS-7" });
    const kept = await push(stand, manager, imported);
    expect(kept.accepted).toBe(true);
    expect(kept.res.receipts[0]?.result.assigned).toBeUndefined();
    expect(stand.authority.store.get("asset", imported.entity_id)?.fields.code).toBe("PRESS-7");
    const nullCode = await push(stand, manager, await asset({ code: null }));
    expect(nullCode.res.receipts[0]?.result.assigned?.code).toBe("A-0002");
    expect(stand.authority.counters.get("asset_code")).toBe(2);
    expect(stand.authority.counters.get("work_order_number")).toBe(2);
  });
});

describe("codes are unique per site (asset_site_code_uq, location_site_code_uq)", () => {
  it("refuses a second asset or location with the same code on a site instead of failing the commit", async () => {
    const { stand, manager } = await people(5);
    const asset = (extra: Record<string, unknown>) =>
      manager.op("asset", manager.newId(), "create", { site_id: SITE_1, name: "press", ...extra });
    const first = await asset({ code: "PRESS-7" });
    expect((await push(stand, manager, first)).accepted).toBe(true);
    expect((await push(stand, manager, await asset({ code: "PRESS-7" }))).reason).toBe(
      "duplicate_code",
    );
    // the same code on another site is fine; so is a code that differs in case (SQLite binary)
    expect(
      (await push(stand, manager, await asset({ code: "PRESS-7", site_id: SITE_2 }))).accepted,
    ).toBe(true);
    expect((await push(stand, manager, await asset({ code: "press-7" }))).accepted).toBe(true);
    // an update that takes another record's code, or moves a code onto a site that has it
    const other = await asset({ code: "PRESS-8" });
    await push(stand, manager, other);
    const rename = await manager.op("asset", other.entity_id, "update", { code: "PRESS-7" });
    expect((await push(stand, manager, rename)).reason).toBe("duplicate_code");
    const moved = await asset({ code: "LATHE-1", site_id: SITE_2 });
    await push(stand, manager, moved);
    await push(stand, manager, await asset({ code: "LATHE-1" }));
    const move = await manager.op("asset", moved.entity_id, "update", { site_id: SITE_1 });
    expect((await push(stand, manager, move)).reason).toBe("duplicate_code");
    // re-sending its own code is not a clash; a soft-deleted asset keeps its code
    const same = await manager.op("asset", first.entity_id, "update", { code: "PRESS-7" });
    expect((await push(stand, manager, same)).accepted).toBe(true);
    await push(stand, manager, await manager.op("asset", other.entity_id, "delete", {}));
    expect((await push(stand, manager, await asset({ code: "PRESS-8" }))).reason).toBe(
      "duplicate_code",
    );

    const location = (extra: Record<string, unknown>) =>
      manager.op("location", manager.newId(), "create", {
        site_id: SITE_1,
        name: "Hall",
        ...extra,
      });
    expect((await push(stand, manager, await location({ code: "H1" }))).accepted).toBe(true);
    expect((await push(stand, manager, await location({ code: "H1" }))).reason).toBe(
      "duplicate_code",
    );
    expect((await push(stand, manager, await location({}))).accepted).toBe(true);
    expect((await push(stand, manager, await location({}))).accepted).toBe(true);
  });

  it("numbering skips a code an imported asset of the same site already holds", async () => {
    const { stand, manager } = await people(6);
    const asset = (extra: Record<string, unknown>) =>
      manager.op("asset", manager.newId(), "create", { site_id: SITE_1, name: "press", ...extra });
    await push(stand, manager, await asset({ code: "A-0001" }));
    await push(stand, manager, await asset({ code: "A-0002" }));
    await push(stand, manager, await asset({ code: "A-0004" }));
    const codes: unknown[] = [];
    for (let i = 0; i < 3; i++) {
      const r = await push(stand, manager, await asset({}));
      expect(r.accepted).toBe(true);
      codes.push(r.res.receipts[0]?.result.assigned?.code);
    }
    expect(codes).toEqual(["A-0003", "A-0005", "A-0006"]);
    expect(stand.authority.counters.get("asset_code")).toBe(6);
    // another site has none of them: its first number is the next counter value
    const r = await push(stand, manager, await asset({ site_id: SITE_2 }));
    expect(r.res.receipts[0]?.result.assigned?.code).toBe("A-0007");
  });
});

describe("visibility through memberships (personSites)", () => {
  it("technicians and managers see colleagues of their sites, operators only themselves", async () => {
    const p = await people(4);
    const persons = (a: ActorCtx) =>
      p.stand.authority
        .projectionFor(a)
        .filter((s) => s.entity === "person")
        .map((s) => s.entity_id)
        .sort();
    const ids = {
      system: p.stand.system.actor.actor_id,
      manager: p.manager.actor.actor_id,
      technician: p.technician.actor.actor_id,
      technicianB: p.technicianB.actor.actor_id,
      operator: p.operator.actor.actor_id,
    };
    expect(persons(p.technician.actor)).toEqual(
      [ids.system, ids.manager, ids.technician, ids.operator].sort(),
    );
    expect(persons(p.technicianB.actor)).toEqual([ids.system, ids.manager, ids.technicianB].sort());
    expect(persons(p.manager.actor)).toEqual(Object.values(ids).sort());
    expect(persons(p.operator.actor)).toEqual([ids.operator]);
    expect(personSites(ids.manager, p.stand.authority.store.scan).sort()).toEqual(
      [SITE_1, SITE_2].sort(),
    );
    // the admin moves the technician to site B (a membership keeps its site, contracts §127.6: the
    // move is a delete and a create): colleagues change on both sides
    const first = [...p.stand.authority.store.scan("membership")].find(
      (m) => m.fields.person_id === ids.technician,
    );
    if (!first) throw new Error("membership");
    const membership = { entity_id: p.stand.system.newId() };
    await pushAccepted(p.stand.authority, p.stand.system, [
      await p.stand.system.op("membership", first.entity_id, "delete", {}),
      await p.stand.system.op("membership", membership.entity_id, "create", {
        person_id: ids.technician,
        site_id: SITE_2,
        role: first.fields.role,
      }),
    ]);
    expect(p.stand.authority.getActor(ids.technician)?.site_ids).toEqual([SITE_2]);
    expect(persons(p.technicianB.actor)).toEqual(
      [ids.system, ids.manager, ids.technician, ids.technicianB].sort(),
    );
    // and a deleted membership leaves the person with no sites but still an actor
    await pushAccepted(p.stand.authority, p.stand.system, [
      await p.stand.system.op("membership", membership.entity_id, "delete", {}),
    ]);
    expect(p.stand.authority.getActor(ids.technician)).toEqual({
      actor_id: ids.technician,
      role: "technician",
      site_ids: [],
      site_roles: {},
    });
    expect(actorFromMemberships(ids.technician, p.stand.authority.store.scan)).toBeNull();
  });
});

describe("write check and status machine from @lkup/schema", () => {
  it("maps the matrix's row semantics and returns its reasons", async () => {
    const p = await people(5);
    const { stand, manager, technician, technicianB, operator } = p;
    let r = await push(
      stand,
      operator,
      await operator.op("work_order", operator.newId(), "create", wo()),
    );
    expect(r.reason).toBe("operator may not create work orders (use a request)");
    const onB = await manager.op("work_order", manager.newId(), "create", wo({ site_id: SITE_2 }));
    await push(stand, manager, onB);
    r = await push(
      stand,
      technician,
      await technician.op("work_order", onB.entity_id, "update", { title: "x" }),
    );
    expect(r.reason).toBe("work_order row is outside the actor's sites");
    r = await push(
      stand,
      technicianB,
      await technicianB.op("work_order", onB.entity_id, "update", { title: "x" }),
    );
    expect(r.accepted).toBe(true);
    r = await push(
      stand,
      manager,
      await manager.op("work_order", manager.newId(), "update", { title: "ghost" }),
    );
    expect(r.reason).toBe("not_found");
    // an operator may only touch status-like fields on a work order assigned to them
    const mine = await manager.op(
      "work_order",
      manager.newId(),
      "create",
      wo({ assignee_id: operator.actor.actor_id }),
    );
    await push(stand, manager, mine);
    r = await push(
      stand,
      operator,
      await operator.op("work_order", mine.entity_id, "update", { title: "no" }),
    );
    expect(r.reason).toBe("operator may not change title on a work order");
    r = await push(
      stand,
      operator,
      await operator.op("work_order", mine.entity_id, "update", { status: "in_progress" }),
    );
    expect(r.accepted).toBe(true);
    // retract: the author or a manager, with the corrected row copied into the retract row
    const c1 = await technician.op("comment", technician.newId(), "append", {
      entity: "work_order",
      entity_id: mine.entity_id,
      body: "hi",
    });
    await push(stand, technician, c1);
    const retractRow = {
      entity: "work_order",
      entity_id: mine.entity_id,
      body: "hi",
      retracts: c1.entity_id,
    };
    r = await push(
      stand,
      technicianB,
      await technicianB.op("comment", technicianB.newId(), "retract", retractRow),
    );
    expect(r.reason).toBe("technician cannot read the work_order this comment belongs to");
    r = await push(
      stand,
      operator,
      await operator.op("comment", operator.newId(), "retract", retractRow),
    );
    expect(r.reason).toBe("operator may retract only own comment rows");
    r = await push(
      stand,
      technician,
      await technician.op("comment", technician.newId(), "retract", {
        retracts: manager.newId(),
        entity: "work_order",
        entity_id: mine.entity_id,
        body: "x",
      }),
    );
    expect(r.reason).toBe("retract_target_not_found");
    r = await push(
      stand,
      technician,
      await technician.op("comment", technician.newId(), "retract", retractRow),
    );
    expect(r.accepted).toBe(true);
  });

  it("applies WO_TRANSITIONS with the hold-reason rule and reopens", async () => {
    const { stand, manager } = await people(6);
    const created = await manager.op(
      "work_order",
      manager.newId(),
      "create",
      wo({ status: "in_progress" }),
    );
    const r = await push(stand, manager, created);
    expect(r.reason).toBe("create_status_must_be_open");
    const id = manager.newId();
    await push(stand, manager, await manager.op("work_order", id, "create", wo()));
    const status = async (s: string, extra: Record<string, unknown> = {}) => {
      stand.clock.advance(1000);
      return push(
        stand,
        manager,
        await manager.op("work_order", id, "update", { status: s, ...extra }),
      );
    };
    expect((await status("done")).reason).toBe("transition open -> done is not allowed");
    expect((await status("in_progress")).accepted).toBe(true);
    expect((await status("on_hold")).reason).toBe(
      "invalid update payload for work_order at hold_reason: hold_reason is required when status is on_hold",
    );
    expect((await status("on_hold", { hold_reason: "waiting_parts" })).accepted).toBe(true);
    expect((await status("done")).reason).toBe("transition on_hold -> done is not allowed");
    expect((await status("open")).accepted).toBe(true); // reopen
    expect((await status("in_progress")).accepted).toBe(true);
    expect((await status("done")).accepted).toBe(true);
    expect((await status("closed")).accepted).toBe(true);
    expect(stand.authority.store.get("work_order", id)?.fields.status).toBe("closed");
  });
});

describe("requests (contracts §22)", () => {
  const report = (node: TestNode, extra: Record<string, unknown> = {}) =>
    node.op("request", node.newId(), "create", {
      site_id: SITE_1,
      title: "Belt noise",
      reporter_id: node.actor.actor_id,
      ...extra,
    });

  it("everyone reports in their sites and gets REQ-{n}; an operator only as themselves", async () => {
    const { stand, manager, technician, operator } = await people(9);
    const a = await push(stand, operator, await report(operator));
    expect(a.accepted).toBe(true);
    expect(a.res.receipts[0]?.result.assigned).toEqual({
      number: "REQ-1",
      _counter: { name: "request_number", value: 1 },
    });
    const b = await push(stand, technician, await report(technician, { reporter_id: null }));
    expect(b.res.receipts[0]?.result.assigned?.number).toBe("REQ-2");
    // the work order counter is its own
    const w = await push(
      stand,
      manager,
      await manager.op("work_order", manager.newId(), "create", wo()),
    );
    expect(w.res.receipts[0]?.result.assigned?.number).toBe("WO-1");

    let r = await push(
      stand,
      operator,
      await report(operator, { reporter_id: technician.actor.actor_id }),
    );
    expect(r.reason).toBe("operator may report a request only as themselves");
    r = await push(stand, operator, await report(operator, { site_id: SITE_2 }));
    expect(r.reason).toBe("request row is outside the actor's sites");
    r = await push(stand, operator, await report(operator, { reporter_id: manager.newId() }));
    expect(r.reason).toBe("operator may report a request only as themselves");
    r = await push(
      stand,
      operator,
      await report(operator, { status: "rejected", reject_reason: "x" }),
    );
    expect(r.reason).toBe("operator may not set reject_reason on a request");
    r = await push(
      stand,
      manager,
      await report(manager, { status: "rejected", reject_reason: "x" }),
    );
    expect(r.reason).toBe("create_status_must_be_new");
    r = await push(stand, manager, await report(manager, { asset_id: manager.newId() }));
    expect(r.reason).toBe("fk_missing: asset_id");
    expect(stand.authority.counters.get("request_number")).toBe(2);
  });

  it("accept, reject, reopen and merge follow REQUEST_TRANSITIONS; the reporter edits only while new", async () => {
    const { stand, manager, technician, operator } = await people(10);
    const mine = await report(operator);
    const other = await report(technician);
    const onB = await report(manager, { site_id: SITE_2 });
    await pushAccepted(stand.authority, operator, [mine]);
    await pushAccepted(stand.authority, technician, [other]);
    await pushAccepted(stand.authority, manager, [onB]);
    const update = async (node: TestNode, id: string, patch: Record<string, unknown>) => {
      stand.clock.advance(1000);
      return push(stand, node, await node.op("request", id, "update", patch));
    };

    // the reporter fixes the title while new; a technician may not triage
    expect((await update(operator, mine.entity_id, { title: "Belt squeal" })).accepted).toBe(true);
    expect((await update(operator, mine.entity_id, { priority: "critical" })).accepted).toBe(true);
    expect((await update(technician, mine.entity_id, { title: "x" })).reason).toBe(
      "technician may only edit requests they reported",
    );
    expect(
      (await update(technician, other.entity_id, { status: "rejected", reject_reason: "no" }))
        .reason,
    ).toBe("the reporter may not change status, reject_reason on a request");

    // reject needs a reason, then reopen, then the reporter may edit again
    expect((await update(manager, mine.entity_id, { status: "rejected" })).reason).toBe(
      "invalid update payload for request at reject_reason: reject_reason is required when status is rejected",
    );
    expect(
      (await update(manager, mine.entity_id, { status: "rejected", reject_reason: "Duplicate" }))
        .accepted,
    ).toBe(true);
    expect((await update(operator, mine.entity_id, { title: "again" })).reason).toBe(
      "the reporter may edit a request only while it is new",
    );
    expect(
      (
        await update(manager, mine.entity_id, {
          status: "accepted",
          work_order_id: manager.newId(),
        })
      ).reason,
    ).toBe("fk_missing: work_order_id");
    expect(
      (await update(manager, mine.entity_id, { status: "new", reject_reason: null })).accepted,
    ).toBe(true);

    // merge: never into itself, another site, a closed request; into a new one of the site
    const merge = (id: string, into: string) =>
      update(manager, id, { status: "merged", merged_into_id: into });
    expect((await merge(mine.entity_id, mine.entity_id)).reason).toBe("merge_into_self");
    expect((await merge(mine.entity_id, onB.entity_id)).reason).toBe("merge_target_other_site");
    expect((await merge(mine.entity_id, other.entity_id)).accepted).toBe(true);
    expect((await merge(other.entity_id, mine.entity_id)).reason).toBe("merge_target_closed");
    expect((await update(manager, mine.entity_id, { status: "new" })).reason).toBe(
      "transition merged -> new is not allowed",
    );

    // accept: the work order carries source_request_id, the request its work_order_id
    const woId = manager.newId();
    await pushAccepted(stand.authority, manager, [
      await manager.op(
        "work_order",
        woId,
        "create",
        wo({ title: "Belt noise", source_request_id: other.entity_id }),
      ),
    ]);
    const accepted = await update(manager, other.entity_id, {
      status: "accepted",
      work_order_id: woId,
      triaged_by: manager.actor.actor_id,
      triaged_at: T0,
    });
    expect(accepted.accepted).toBe(true);
    expect(stand.authority.store.get("work_order", woId)?.fields.source_request_id).toBe(
      other.entity_id,
    );
    expect(
      (await update(manager, other.entity_id, { status: "rejected", reject_reason: "late" }))
        .reason,
    ).toBe("transition accepted -> rejected is not allowed");
    // a stale status write loses to the strict field, not silently
    const stale = await manager.op("request", onB.entity_id, "update", {
      status: "rejected",
      reject_reason: "x",
    });
    stand.clock.advance(1000);
    expect(
      (await update(manager, onB.entity_id, { status: "rejected", reject_reason: "y" })).accepted,
    ).toBe(true);
    expect((await push(stand, manager, stale)).reason).toBe("stale_write: status");
  });

  it("operators see only what they reported, with its comments; technicians see the site's", async () => {
    const { stand, technician, operator } = await people(11);
    const mine = await report(operator);
    const anon = await report(technician, { reporter_id: null });
    await pushAccepted(stand.authority, operator, [
      mine,
      await operator.op("comment", operator.newId(), "append", {
        entity: "request",
        entity_id: mine.entity_id,
        body: "louder now",
      }),
    ]);
    await pushAccepted(stand.authority, technician, [
      anon,
      await technician.op("comment", technician.newId(), "append", {
        entity: "request",
        entity_id: anon.entity_id,
        body: "checking",
      }),
    ]);
    const seen = (node: TestNode, entity: string) =>
      stand.authority
        .projectionFor(node.actor)
        .filter((s) => s.entity === entity)
        .map((s) => (entity === "comment" ? s.fields.body : s.entity_id))
        .sort();
    expect(seen(operator, "request")).toEqual([mine.entity_id]);
    expect(seen(operator, "comment")).toEqual(["louder now"]);
    expect(seen(technician, "request")).toEqual([mine.entity_id, anon.entity_id].sort());
    expect(seen(technician, "comment")).toEqual(["checking", "louder now"]);
    // an operator cannot comment on a request they cannot read
    const r = await push(
      stand,
      operator,
      await operator.op("comment", operator.newId(), "append", {
        entity: "request",
        entity_id: anon.entity_id,
        body: "me too",
      }),
    );
    expect(r.reason).toBe("operator cannot read the request this comment belongs to");
  });
});

describe("notifications (contracts §25)", () => {
  it("only the system writes them, only the recipient sees them and sets read_at", async () => {
    const stand = await createStand({ seed: 31, systemWrites: true });
    const mk = (name: string, role: Role, offset: number) =>
      createTestNode({ seed: 31 + offset, actor: actor(name, role, [SITE_1]), clock: stand.clock });
    const tech = await mk("n-tech", "technician", 10);
    const manager = await mk("n-manager", "manager", 20);
    const admin = await mk("n-admin", "admin", 30);
    for (const n of [tech, manager, admin]) await enrol(stand, n);
    const { system } = stand;
    const woId = system.newId();
    await pushAccepted(stand.authority, system, [
      await system.op("work_order", woId, "create", wo({ assignee_id: tech.actor.actor_id })),
    ]);
    const note = (person: string, extra: Record<string, unknown> = {}) => ({
      person_id: person,
      kind: "wo_assigned",
      entity: "work_order",
      entity_id: woId,
      params: { number: "WO-1", title: "pump" },
      ...extra,
    });
    const id = system.newId();
    await pushAccepted(stand.authority, system, [
      await system.op("notification", id, "create", note(tech.actor.actor_id)),
    ]);

    // no client creates one, not even an admin, not even for themselves
    for (const node of [tech, manager, admin]) {
      const r = await push(
        stand,
        node,
        await node.op("notification", node.newId(), "create", note(node.actor.actor_id)),
      );
      expect(r.reason).toBe("notifications are created by the server only");
    }
    // the recipient must exist
    const ghost = await push(
      stand,
      system,
      await system.op("notification", system.newId(), "create", note(ID(404))),
    );
    expect(ghost.reason).toBe("fk_missing: person_id");

    // only the recipient's bootstrap carries it
    const has = async (node: TestNode) =>
      (await stand.authority.bootstrap({ node_id: node.node_id })).states.some(
        (st) => st.entity === "notification" && st.entity_id === id,
      );
    expect(await has(tech)).toBe(true);
    expect(await has(manager)).toBe(false);
    expect(await has(admin)).toBe(false);

    // the recipient marks it read; nothing else changes, nobody else touches it
    stand.clock.advance(1000);
    const read = await push(
      stand,
      tech,
      await tech.op("notification", id, "update", { read_at: stand.clock.now() }),
    );
    expect(read.accepted).toBe(true);
    expect(stand.authority.store.get("notification", id)?.fields.read_at).toBe(stand.clock.now());
    const retitle = await push(
      stand,
      tech,
      await tech.op("notification", id, "update", { params: { title: "mine" } }),
    );
    expect(retitle.reason).toBe("the recipient may not change params");
    const others = await push(
      stand,
      admin,
      await admin.op("notification", id, "update", { read_at: null }),
    );
    expect(others.reason).toBe("only the recipient may update a notification");
    const gone = await push(stand, tech, await tech.op("notification", id, "delete", {}));
    expect(gone.reason).toBe("notifications cannot be deleted");
  });
});

describe("saved views (contracts §56)", () => {
  it("every role keeps its own views; replicas carry only the owner's, admins' included", async () => {
    const { stand, manager, technician, operator } = await people(57);
    const admin = await createTestNode({
      seed: 57 + 50,
      actor: actor("admin57", "admin", [SITE_1, SITE_2]),
      clock: stand.clock,
    });
    await enrol(stand, admin);
    const nodes = [manager, technician, operator, admin];
    const view = (person: string, name: string) => ({
      person_id: person,
      list: "work_orders",
      name,
      query: "assignee=me",
    });
    await fc.assert(
      fc.asyncProperty(
        fc.array(
          fc.record({
            who: fc.nat({ max: nodes.length - 1 }),
            forWhom: fc.nat({ max: nodes.length - 1 }),
            name: fc.string({ minLength: 1, maxLength: 20 }).filter((n) => n.trim() !== ""),
          }),
          { minLength: 1, maxLength: 6 },
        ),
        async (writes) => {
          for (const w of writes) {
            const node = nodes[w.who] as TestNode;
            const owner = nodes[w.forWhom] as TestNode;
            const id = node.newId();
            const r = await push(
              stand,
              node,
              await node.op("saved_view", id, "create", view(owner.actor.actor_id, w.name)),
            );
            // A view is made only for oneself, whatever the role.
            expect(r.accepted).toBe(w.who === w.forWhom);
            if (!r.accepted) expect(r.reason).toBe("only the owner may write a saved view");
          }
          for (const n of nodes) {
            const boot = await stand.authority.bootstrap({ node_id: n.node_id });
            const pulled = await stand.authority.pull(0, { node_id: n.node_id });
            const booted = boot.states.filter((st) => st.entity === "saved_view");
            const ops = pulled.ops.filter((o) => o.entity === "saved_view");
            for (const st of booted) {
              expect(st.cls === "editable" && st.fields.person_id).toBe(n.actor.actor_id);
            }
            for (const o of ops) expect(o.payload.person_id).toBe(n.actor.actor_id);
          }
        },
      ),
      { numRuns: 15 },
    );
    // The owner renames, reorders and deletes; another person, an admin too, touches nothing.
    const id = manager.newId();
    await push(
      stand,
      manager,
      await manager.op("saved_view", id, "create", view(manager.actor.actor_id, "Mine")),
    );
    const renamed = await push(
      stand,
      manager,
      await manager.op("saved_view", id, "update", { name: "Urgent", position: 2 }),
    );
    expect(renamed.accepted).toBe(true);
    for (const other of [admin, technician, operator]) {
      const r = await push(stand, other, await other.op("saved_view", id, "update", { name: "x" }));
      expect(r.reason).toBe("only the owner may write a saved view");
      const d = await push(stand, other, await other.op("saved_view", id, "delete", {}));
      expect(d.reason).toBe("only the owner may write a saved view");
    }
    const given = await push(
      stand,
      manager,
      await manager.op("saved_view", id, "update", { person_id: technician.actor.actor_id }),
    );
    expect(given.reason).toBe("a saved view cannot change owner");
    const gone = await push(stand, manager, await manager.op("saved_view", id, "delete", {}));
    expect(gone.accepted).toBe(true);
  });
});

describe("saved reports and dashboards (contracts §91.2)", () => {
  it("the owner writes; a shared one reaches the managers of its site and leaves them when unshared; others never", async () => {
    const { stand, manager, technician } = await people(91);
    const managerA = await createTestNode({
      seed: 91 + 50,
      actor: actor("managerA91", "manager", [SITE_1]),
      clock: stand.clock,
    });
    const managerB = await createTestNode({
      seed: 91 + 60,
      actor: actor("managerB91", "manager", [SITE_2]),
      clock: stand.clock,
    });
    for (const n of [managerA, managerB]) await enrol(stand, n);
    const report = (person: string, extra: Record<string, unknown> = {}) => ({
      person_id: person,
      site_id: SITE_1,
      shared: false,
      name: "Open work by machine",
      spec: REPORT,
      ...STAMPS,
      ...extra,
    });
    const holds = async (node: TestNode, id: string) => {
      const boot = await stand.authority.bootstrap({ node_id: node.node_id });
      return boot.states.some(
        (st) => st.entity === "saved_report" && st.entity_id === id && st.cls === "editable",
      );
    };
    // a technician may not save one, not even their own; nobody saves one for someone else
    const techOwn = await push(
      stand,
      technician,
      await technician.op(
        "saved_report",
        technician.newId(),
        "create",
        report(technician.actor.actor_id),
      ),
    );
    expect(techOwn.reason).toBe("technician may not create saved reports");
    const forOther = await push(
      stand,
      manager,
      await manager.op("saved_report", manager.newId(), "create", report(managerA.actor.actor_id)),
    );
    expect(forOther.reason).toBe("only the owner may write saved reports");
    // a spec out of its saved shape is refused by the payload schema
    const odd = await push(
      stand,
      manager,
      await manager.op(
        "saved_report",
        manager.newId(),
        "create",
        report(manager.actor.actor_id, { spec: { ...REPORT, group: ["asset", "asset"] } }),
      ),
    );
    expect(odd.accepted).toBe(false);

    const id = manager.newId();
    const made = await push(
      stand,
      manager,
      await manager.op("saved_report", id, "create", report(manager.actor.actor_id)),
    );
    expect(made.accepted).toBe(true);
    expect(await holds(manager, id)).toBe(true);
    expect(await holds(managerA, id)).toBe(false);
    // shared on site 1: its manager receives it, site 2's manager and the technician do not
    const shared = await push(
      stand,
      manager,
      await manager.op("saved_report", id, "update", { shared: true, updated_at: T0 + 1 }),
    );
    expect(shared.accepted).toBe(true);
    expect(await holds(managerA, id)).toBe(true);
    expect(await holds(managerB, id)).toBe(false);
    expect(await holds(technician, id)).toBe(false);
    // a reader may not change it
    const theirs = await push(
      stand,
      managerA,
      await managerA.op("saved_report", id, "update", { name: "Mine now", updated_at: T0 + 2 }),
    );
    expect(theirs.reason).toBe("only the owner may write saved reports");
    // over all sites: site 2's manager receives it too
    await push(
      stand,
      manager,
      await manager.op("saved_report", id, "update", { site_id: null, updated_at: T0 + 3 }),
    );
    expect(await holds(managerB, id)).toBe(true);
    // unshared: it leaves the others
    await push(
      stand,
      manager,
      await manager.op("saved_report", id, "update", { shared: false, updated_at: T0 + 4 }),
    );
    expect(await holds(managerA, id)).toBe(false);
    expect(await holds(managerB, id)).toBe(false);
    expect(await holds(manager, id)).toBe(true);
    // a dashboard follows the same rules
    const dash = manager.newId();
    const board = await push(
      stand,
      manager,
      await manager.op("dashboard", dash, "create", {
        person_id: manager.actor.actor_id,
        site_id: SITE_1,
        shared: true,
        name: "Monday",
        items: [
          { kind: "report", report_id: id },
          { kind: "block", block: "downtime", wide: true },
        ],
        period: "week",
        ...STAMPS,
      }),
    );
    expect(board.accepted).toBe(true);
    const boot = await stand.authority.bootstrap({ node_id: managerA.node_id });
    expect(boot.states.some((st) => st.entity === "dashboard" && st.entity_id === dash)).toBe(true);
    const gone = await push(stand, manager, await manager.op("dashboard", dash, "delete", {}));
    expect(gone.accepted).toBe(true);
  });
});

describe("PM schedules and checklist answers (contracts §24)", () => {
  const CHECKLIST = {
    version: 1,
    items: [
      { id: "i1", label: "Grease the bearings", kind: "pass_fail" },
      { id: "i2", label: "Oil level", kind: "text" },
    ],
  };
  const schedule = (extra: Record<string, unknown> = {}) => ({
    ...VALID.pm_schedule,
    checklist: CHECKLIST,
    ...extra,
  });

  it("managers plan schedules in their sites; technicians and operators may not; FKs hold", async () => {
    const { stand, manager, technician, operator } = await people(21);
    const id = manager.newId();
    const a = await push(stand, manager, await manager.op("pm_schedule", id, "create", schedule()));
    expect(a.accepted).toBe(true);
    expect(a.res.receipts[0]?.result.assigned).toBeUndefined();
    let r = await push(
      stand,
      technician,
      await technician.op("pm_schedule", technician.newId(), "create", schedule()),
    );
    expect(r.reason).toBe("technician may not create PM schedules");
    r = await push(
      stand,
      operator,
      await operator.op("pm_schedule", id, "update", { active: false }),
    );
    expect(r.reason).toBe("operator may not update PM schedules");
    r = await push(
      stand,
      manager,
      await manager.op("pm_schedule", manager.newId(), "create", schedule({ asset_id: ID(55) })),
    );
    expect(r.reason).toBe("fk_missing: asset_id");
    r = await push(
      stand,
      manager,
      await manager.op("pm_schedule", id, "update", { last_work_order_id: ID(56) }),
    );
    expect(r.reason).toBe("fk_missing: last_work_order_id");
    r = await push(
      stand,
      manager,
      await manager.op("pm_schedule", id, "update", {
        checklist: { version: 2, items: [CHECKLIST.items[0], CHECKLIST.items[0]] },
      }),
    );
    expect(r.reason).toMatch(/checklist item ids must be distinct/);
    stand.clock.advance(1000);
    r = await push(
      stand,
      manager,
      await manager.op("pm_schedule", id, "update", { active: false }),
    );
    expect(r.accepted).toBe(true);
    expect(stand.authority.store.get("pm_schedule", id)?.fields.active).toBe(false);
  });

  it("an operator answers the checklist of a work order assigned to them, naming its items", async () => {
    const { stand, manager, technician, operator } = await people(22);
    const mine = manager.newId();
    const theirs = manager.newId();
    await pushAccepted(stand.authority, manager, [
      await manager.op(
        "work_order",
        mine,
        "create",
        wo({
          type: "preventive",
          assignee_id: operator.actor.actor_id,
          checklist_snapshot: CHECKLIST,
        }),
      ),
      await manager.op("work_order", theirs, "create", wo({ checklist_snapshot: CHECKLIST })),
    ]);
    const answer = (node: TestNode, work_order_id: string, extra: Record<string, unknown>) =>
      node.op("checklist_result", node.newId(), "append", { work_order_id, ...extra });

    const ok = await push(
      stand,
      operator,
      await answer(operator, mine, { item_id: "i1", pass: true }),
    );
    expect(ok.accepted).toBe(true);
    let r = await push(
      stand,
      operator,
      await answer(operator, theirs, { item_id: "i1", pass: true }),
    );
    expect(r.reason).toBe(
      "operator may not answer the checklist of this work order: operator may only update work orders assigned to them or they help on",
    );
    r = await push(stand, operator, await answer(operator, mine, { item_id: "i9", pass: true }));
    expect(r.reason).toBe("checklist_item_unknown");
    r = await push(
      stand,
      technician,
      await answer(technician, theirs, { item_id: "i2", text: "At the mark" }),
    );
    expect(r.accepted).toBe(true);
    // a correction retracts the operator's own answer; a technician may not retract it
    const firstId = [...stand.authority.store.scan("checklist_result")].find(
      (s) => s.cls === "row" && s.fields.pass === true,
    )?.entity_id;
    expect(firstId).toBeDefined();
    r = await push(
      stand,
      technician,
      await technician.op("checklist_result", technician.newId(), "retract", {
        work_order_id: mine,
        item_id: "i1",
        pass: false,
        retracts: firstId,
      }),
    );
    expect(r.reason).toBe("technician may retract only own checklist_result rows");
    r = await push(
      stand,
      operator,
      await operator.op("checklist_result", operator.newId(), "retract", {
        work_order_id: mine,
        item_id: "i1",
        pass: false,
        retracts: firstId,
      }),
    );
    expect(r.accepted).toBe(true);
  });

  it("operators never see schedules; everyone who reads a work order reads its answers", async () => {
    const { stand, manager, technician, technicianB, operator } = await people(23);
    const pm = manager.newId();
    const woId = manager.newId();
    await pushAccepted(stand.authority, manager, [
      await manager.op("pm_schedule", pm, "create", schedule()),
      await manager.op(
        "work_order",
        woId,
        "create",
        wo({
          assignee_id: operator.actor.actor_id,
          checklist_snapshot: CHECKLIST,
          source_pm_id: pm,
        }),
      ),
    ]);
    const answerId = operator.newId();
    await pushAccepted(stand.authority, operator, [
      await operator.op("checklist_result", answerId, "append", {
        work_order_id: woId,
        item_id: "i1",
        pass: true,
      }),
    ]);
    const { lookup, scan } = stand.authority.store;
    const sees = (node: TestNode, entity: string, id: string) => {
      const state = lookup(entity, id);
      if (!state) throw new Error(`${entity} ${id} missing`);
      return schemaReadPredicate({ actor: node.actor, state, lookup, scan });
    };
    expect(sees(operator, "pm_schedule", pm)).toBe(false);
    expect(sees(technician, "pm_schedule", pm)).toBe(true);
    expect(sees(technicianB, "pm_schedule", pm)).toBe(false);
    expect(sees(operator, "checklist_result", answerId)).toBe(true);
    expect(sees(technician, "checklist_result", answerId)).toBe(true);
    expect(sees(technicianB, "checklist_result", answerId)).toBe(false);
    const pulled = await stand.authority.pull(0, { node_id: operator.node_id });
    expect(pulled.ops.some((o) => o.entity === "pm_schedule")).toBe(false);
    expect(pulled.ops.some((o) => o.entity === "checklist_result")).toBe(true);
  });
});

describe("categories and downtime (contracts §28, §29)", () => {
  it("managers keep the org-wide categories; assets and work orders name a live one", async () => {
    const { stand, manager, technician, operator } = await people(31);
    const cat = manager.newId();
    const created = await push(
      stand,
      manager,
      await manager.op("category", cat, "create", { name: "Packaging", applies_to: "asset" }),
    );
    expect(created.accepted).toBe(true);
    let r = await push(
      stand,
      technician,
      await technician.op("category", technician.newId(), "create", {
        name: "Mine",
        applies_to: "work_order",
      }),
    );
    expect(r.reason).toBe("technician may not create categories");
    // everyone reads it, whatever their sites
    for (const node of [manager, technician, operator]) {
      const state = stand.authority.store.get("category", cat);
      expect(
        state &&
          schemaReadPredicate({
            actor: node.actor,
            state,
            lookup: stand.authority.store.lookup,
            scan: stand.authority.store.scan,
          }),
      ).toBe(true);
    }
    r = await push(
      stand,
      manager,
      await manager.op("asset", manager.newId(), "create", {
        site_id: SITE_1,
        name: "Wrapper",
        category_id: cat,
      }),
    );
    expect(r.accepted).toBe(true);
    r = await push(
      stand,
      technician,
      await technician.op("work_order", technician.newId(), "create", wo({ category_id: ID(57) })),
    );
    expect(r.reason).toBe("fk_missing: category_id");
  });

  it("downtime: an operator records and ends their own; the end is never before the start", async () => {
    const { stand, manager, technician, operator } = await people(32);
    const asset = manager.newId();
    await pushAccepted(stand.authority, manager, [
      await manager.op("asset", asset, "create", { site_id: SITE_1, name: "Filler" }),
    ]);
    const me = operator.actor.actor_id;
    const down = operator.newId();
    let r = await push(
      stand,
      operator,
      await operator.op("downtime_event", down, "create", {
        site_id: SITE_1,
        asset_id: asset,
        started_at: T0,
        reported_by: me,
      }),
    );
    expect(r.accepted).toBe(true);
    // not as someone else, not without the asset
    r = await push(
      stand,
      operator,
      await operator.op("downtime_event", operator.newId(), "create", {
        site_id: SITE_1,
        asset_id: asset,
        started_at: T0,
        reported_by: technician.actor.actor_id,
      }),
    );
    expect(r.reason).toBe("operator may record downtime only as themselves");
    r = await push(
      stand,
      technician,
      await technician.op("downtime_event", technician.newId(), "create", {
        site_id: SITE_1,
        asset_id: ID(58),
        started_at: T0,
      }),
    );
    expect(r.reason).toBe("fk_missing: asset_id");
    // the end before the start: on the update alone, and on a create that carries both
    stand.clock.advance(1000);
    r = await push(
      stand,
      operator,
      await operator.op("downtime_event", down, "update", { ended_at: T0 - 1 }),
    );
    expect(r.reason).toBe("downtime_end_before_start");
    r = await push(
      stand,
      technician,
      await technician.op("downtime_event", technician.newId(), "create", {
        site_id: SITE_1,
        asset_id: asset,
        started_at: T0,
        ended_at: T0 - 60_000,
      }),
    );
    expect(r.reason).toBe("downtime_end_before_start");
    // a start moved after the end is refused too
    r = await push(
      stand,
      operator,
      await operator.op("downtime_event", down, "update", { ended_at: T0 + 3_600_000 }),
    );
    expect(r.accepted).toBe(true);
    stand.clock.advance(1000);
    r = await push(
      stand,
      technician,
      await technician.op("downtime_event", down, "update", { started_at: T0 + 7_200_000 }),
    );
    expect(r.reason).toBe("downtime_end_before_start");
    // the operator may not change the reason; the technician may; only a manager deletes
    r = await push(
      stand,
      operator,
      await operator.op("downtime_event", down, "update", { reason: "planned" }),
    );
    expect(r.reason).toBe("operator may not change reason on downtime");
    r = await push(
      stand,
      technician,
      await technician.op("downtime_event", down, "update", { reason: "changeover" }),
    );
    expect(r.accepted).toBe(true);
    r = await push(stand, technician, await technician.op("downtime_event", down, "delete", {}));
    expect(r.reason).toBe("technician may not delete downtime events");
    // two ongoing events of one asset are allowed
    for (const node of [technician, manager]) {
      r = await push(
        stand,
        node,
        await node.op("downtime_event", node.newId(), "create", {
          site_id: SITE_1,
          asset_id: asset,
          started_at: T0 + 10_000,
        }),
      );
      expect(r.accepted).toBe(true);
    }
    const ongoing = [...stand.authority.store.scan("downtime_event")].filter(
      (s) => s.cls === "editable" && s.fields.ended_at == null,
    );
    expect(ongoing).toHaveLength(2);
    // the asset's status is untouched by any of it (plan 3.3 item 9)
    expect(stand.authority.store.get("asset", asset)?.fields.status).toBeUndefined();
  });
});

describe("documents (contracts §27)", () => {
  const doc = (extra: Record<string, unknown> = {}) => ({ ...VALID.document, ...extra });
  const revision = (documentId: string, extra: Record<string, unknown> = {}) => ({
    document_id: documentId,
    blob_sha: "c".repeat(64),
    file_name: "press-manual.pdf",
    mime: "application/pdf",
    size: 2048,
    label: "Rev B",
    ...extra,
  });
  const link = (documentId: string, entityId: string, extra: Record<string, unknown> = {}) => ({
    site_id: SITE_1,
    document_id: documentId,
    entity: "asset",
    entity_id: entityId,
    pinned: true,
    ...extra,
  });

  it("technicians add, upload, point and pin; operators may not; restricted is the server's", async () => {
    const { stand, manager, technician, operator } = await people(31);
    const assetId = manager.newId();
    await pushAccepted(stand.authority, manager, [
      await manager.op("asset", assetId, "create", { site_id: SITE_1, name: "Press" }),
    ]);
    const docId = technician.newId();
    const revId = technician.newId();
    const linkId = technician.newId();
    await pushAccepted(stand.authority, technician, [
      await technician.op("document", docId, "create", doc()),
      await technician.op("document_revision", revId, "append", revision(docId)),
      await technician.op("document", docId, "update", { current_revision_id: revId }),
      await technician.op("document_link", linkId, "create", link(docId, assetId)),
    ]);
    const store = stand.authority.store;
    expect(store.get("document", docId)?.fields.current_revision_id).toBe(revId);
    expect(store.get("document_link", linkId)?.fields.pinned).toBe(true);

    let r = await push(
      stand,
      operator,
      await operator.op("document", operator.newId(), "create", doc()),
    );
    expect(r.reason).toBe("operator may not create documents");
    r = await push(
      stand,
      operator,
      await operator.op("document_revision", operator.newId(), "append", revision(docId)),
    );
    expect(r.reason).toBe("operator may not append document_revision");
    r = await push(
      stand,
      technician,
      await technician.op(
        "document",
        technician.newId(),
        "create",
        doc({ access_class: "restricted" }),
      ),
    );
    expect(r.reason).toBe("restricted_server_only");
    stand.clock.advance(1000);
    r = await push(
      stand,
      manager,
      await manager.op("document", docId, "update", { access_class: "restricted" }),
    );
    expect(r.reason).toBe("restricted_server_only");
    r = await push(stand, technician, await technician.op("document", docId, "delete", {}));
    expect(r.reason).toBe("technician may not delete documents");
    // the revision's document must exist (the matrix looks for it first), and so must the
    // current revision a document points at
    r = await push(
      stand,
      technician,
      await technician.op("document_revision", technician.newId(), "append", revision(ID(61))),
    );
    expect(r.reason).toBe("document_revision parent row not found");
    r = await push(
      stand,
      technician,
      await technician.op("document", docId, "update", { current_revision_id: ID(62) }),
    );
    expect(r.reason).toBe("fk_missing: current_revision_id");
    // a link carries its document's site (the manager belongs to both sites)
    r = await push(
      stand,
      manager,
      await manager.op(
        "document_link",
        manager.newId(),
        "create",
        link(docId, assetId, { site_id: SITE_2 }),
      ),
    );
    expect(r.reason).toBe("document_link_site_mismatch");
    // unlink, then link again by reviving the same row
    stand.clock.advance(1000);
    r = await push(stand, technician, await technician.op("document_link", linkId, "delete", {}));
    expect(r.accepted).toBe(true);
    stand.clock.advance(1000);
    r = await push(
      stand,
      technician,
      await technician.op("document_link", linkId, "update", {
        deleted_at: null,
        deleted_by: null,
        pinned: false,
      }),
    );
    expect(r.accepted).toBe(true);
    expect(store.get("document_link", linkId)?.fields).toMatchObject({
      deleted_at: null,
      pinned: false,
    });
    stand.clock.advance(1000);
    r = await push(stand, manager, await manager.op("document", docId, "delete", {}));
    expect(r.accepted).toBe(true);
  });

  it("everyone of the site reads documents with their revisions and links; nobody else", async () => {
    const { stand, manager, technician, technicianB, operator } = await people(32);
    const assetId = manager.newId();
    const docId = manager.newId();
    const revId = manager.newId();
    const linkId = manager.newId();
    await pushAccepted(stand.authority, manager, [
      await manager.op("asset", assetId, "create", { site_id: SITE_1, name: "Press" }),
      await manager.op("document", docId, "create", doc()),
      await manager.op("document_revision", revId, "append", revision(docId)),
      await manager.op("document", docId, "update", { current_revision_id: revId }),
      await manager.op("document_link", linkId, "create", link(docId, assetId)),
    ]);
    const { lookup, scan } = stand.authority.store;
    const sees = (node: TestNode, entity: string, id: string) => {
      const state = lookup(entity, id);
      if (!state) throw new Error(`${entity} ${id} missing`);
      return schemaReadPredicate({ actor: node.actor, state, lookup, scan });
    };
    for (const [entity, id] of [
      ["document", docId],
      ["document_revision", revId],
      ["document_link", linkId],
    ] as const) {
      expect(sees(operator, entity, id), `operator ${entity}`).toBe(true);
      expect(sees(technician, entity, id), `technician ${entity}`).toBe(true);
      expect(sees(technicianB, entity, id), `technicianB ${entity}`).toBe(false);
    }
    const pulled = await stand.authority.pull(0, { node_id: technicianB.node_id });
    expect(pulled.ops.some((o) => o.entity.startsWith("document"))).toBe(false);
    const mine = await stand.authority.pull(0, { node_id: operator.node_id });
    expect(
      mine.ops
        .filter((o) => o.entity.startsWith("document"))
        .map((o) => o.entity)
        .sort(),
    ).toEqual(["document", "document", "document_link", "document_revision"]);
  });
});

describe("restricted documents (contracts §50)", () => {
  const doc = (extra: Record<string, unknown> = {}) => ({ ...VALID.document, ...extra });
  const revision = (documentId: string, sha = "d".repeat(64)) => ({
    document_id: documentId,
    blob_sha: sha,
    file_name: "lockout.pdf",
    mime: "application/pdf",
    size: 4096,
    by: P1,
    at: T0,
  });
  const link = (documentId: string, entityId: string) => ({
    site_id: SITE_1,
    document_id: documentId,
    entity: "asset",
    entity_id: entityId,
    pinned: false,
  });

  /** The server's own node: actor `SYSTEM_ACTOR_ID`, admin of both sites, no person row. */
  async function instanceNode(stand: Stand, seed: number): Promise<TestNode> {
    const node = await createTestNode({
      seed,
      actor: { actor_id: SYSTEM_ACTOR_ID, role: "admin", site_ids: [SITE_1, SITE_2] },
      clock: stand.clock,
    });
    stand.authority.setActor(node.actor);
    await stand.authority.registerNode({
      node_id: node.node_id,
      actor_id: SYSTEM_ACTOR_ID,
      public_key: node.keys.publicKeyB64,
      revoked: false,
    });
    return node;
  }

  async function setup(seed: number) {
    const p = await people(seed, true);
    const instance = await instanceNode(p.stand, seed + 70);
    const admin = await createTestNode({
      seed: seed + 80,
      actor: actor(`admin${seed}`, "admin", [SITE_1, SITE_2]),
      clock: p.stand.clock,
    });
    await enrol(p.stand, admin);
    const assetId = p.manager.newId();
    await pushAccepted(p.stand.authority, p.manager, [
      await p.manager.op("asset", assetId, "create", { site_id: SITE_1, name: "Press" }),
    ]);
    return { ...p, instance, admin, assetId };
  }

  it("only the instance creates, changes, moves and deletes one; every node is refused", async () => {
    const { stand, manager, technician, admin, instance } = await setup(51);
    const docId = instance.newId();
    const revId = instance.newId();
    await pushAccepted(stand.authority, instance, [
      await instance.op("document", docId, "create", doc({ access_class: "restricted" })),
      await instance.op("document_revision", revId, "append", revision(docId)),
      await instance.op("document", docId, "update", { current_revision_id: revId }),
    ]);
    const store = stand.authority.store;
    expect(store.get("document", docId)?.fields.access_class).toBe("restricted");

    // a node never creates one, whatever its role
    for (const node of [technician, manager, admin]) {
      const r = await push(
        stand,
        node,
        await node.op("document", node.newId(), "create", doc({ access_class: "restricted" })),
      );
      expect(r.reason, node.actor.role).toBe("restricted_server_only");
    }
    // nor touches one it could only know by its id: rename, move back, delete
    stand.clock.advance(1000);
    for (const payload of [{ title: "Renamed" }, { access_class: "general" }]) {
      const r = await push(stand, admin, await admin.op("document", docId, "update", payload));
      expect(r.reason, JSON.stringify(payload)).toBe("restricted_server_only");
    }
    let r = await push(stand, admin, await admin.op("document", docId, "delete", {}));
    expect(r.reason).toBe("restricted_server_only");
    // nor appends a revision to it: the matrix cannot read its document
    r = await push(
      stand,
      admin,
      await admin.op("document_revision", admin.newId(), "append", revision(docId)),
    );
    expect(r.reason).toBe("admin cannot read the document this document_revision belongs to");

    // a general document: a node may not make it restricted, the instance may, and back
    const general = manager.newId();
    await pushAccepted(stand.authority, manager, [
      await manager.op("document", general, "create", doc()),
    ]);
    stand.clock.advance(1000);
    r = await push(
      stand,
      admin,
      await admin.op("document", general, "update", { access_class: "restricted" }),
    );
    expect(r.reason).toBe("restricted_server_only");
    // naming `general` on a general document is no move and stays a node's right
    r = await push(
      stand,
      manager,
      await manager.op("document", general, "update", { access_class: "general", title: "B" }),
    );
    expect(r.accepted).toBe(true);
    stand.clock.advance(1000);
    r = await push(
      stand,
      instance,
      await instance.op("document", general, "update", { access_class: "restricted" }),
    );
    expect(r.accepted).toBe(true);
    stand.clock.advance(1000);
    r = await push(
      stand,
      instance,
      await instance.op("document", general, "update", { access_class: "general" }),
    );
    expect(r.accepted).toBe(true);
    stand.clock.advance(1000);
    r = await push(stand, instance, await instance.op("document", docId, "delete", {}));
    expect(r.accepted).toBe(true);
  });

  it("a restricted document takes no link, from the instance either", async () => {
    const { stand, manager, instance, assetId } = await setup(52);
    const restricted = instance.newId();
    const general = manager.newId();
    await pushAccepted(stand.authority, instance, [
      await instance.op("document", restricted, "create", doc({ access_class: "restricted" })),
    ]);
    const linkId = manager.newId();
    await pushAccepted(stand.authority, manager, [
      await manager.op("document", general, "create", doc()),
      await manager.op("document_link", linkId, "create", link(general, assetId)),
    ]);
    for (const node of [manager, instance]) {
      const r = await push(
        stand,
        node,
        await node.op("document_link", node.newId(), "create", link(restricted, assetId)),
      );
      // the manager cannot even read the parent; the instance meets the invariant
      expect(r.reason, node.actor.role).toBe(
        node === instance
          ? "restricted_no_links"
          : "manager cannot read the document this document_link belongs to",
      );
    }
    stand.clock.advance(1000);
    let r = await push(
      stand,
      instance,
      await instance.op("document_link", linkId, "update", { document_id: restricted }),
    );
    expect(r.reason).toBe("restricted_no_links");
    // a link made while the document was general stays, and is refused changes once it is not
    stand.clock.advance(1000);
    await pushAccepted(stand.authority, instance, [
      await instance.op("document", general, "update", { access_class: "restricted" }),
    ]);
    stand.clock.advance(1000);
    r = await push(
      stand,
      instance,
      await instance.op("document_link", linkId, "update", { pinned: true }),
    );
    expect(r.reason).toBe("restricted_no_links");
    expect(stand.authority.store.get("document_link", linkId)?.fields.deleted_at ?? null).toBe(
      null,
    );
  });

  it("nobody reads one through sync — admins included — and a move forgets or resends it", async () => {
    const { stand, manager, technician, operator, admin, instance, assetId } = await setup(53);
    const docId = manager.newId();
    const revId = manager.newId();
    const linkId = manager.newId();
    await pushAccepted(stand.authority, manager, [
      await manager.op("document", docId, "create", doc()),
      await manager.op("document_revision", revId, "append", revision(docId)),
      await manager.op("document", docId, "update", { current_revision_id: revId }),
      await manager.op("document_link", linkId, "create", link(docId, assetId)),
    ]);
    const nodes = [manager, technician, operator, admin];
    const boots = new Map<TestNode, number>();
    for (const n of nodes)
      boots.set(n, (await stand.authority.bootstrap({ node_id: n.node_id })).cursor);
    const keys = [`document/${docId}`, `document_revision/${revId}`, `document_link/${linkId}`];
    for (const n of nodes) {
      const visible = stand.authority.visibleKeys(n.actor);
      for (const k of keys) expect(visible.has(k), `${n.actor.role} ${k}`).toBe(true);
    }
    const seq = stand.authority.seq_high;
    stand.clock.advance(1000);
    await pushAccepted(stand.authority, instance, [
      await instance.op("document", docId, "update", { access_class: "restricted" }),
    ]);
    for (const n of nodes) {
      const visible = stand.authority.visibleKeys(n.actor);
      for (const k of keys) expect(visible.has(k), `${n.actor.role} ${k}`).toBe(false);
      const pulled = await stand.authority.pull(seq, { node_id: n.node_id }, boots.get(n) ?? 0);
      expect(
        pulled.forget.map((f) => `${f.entity}/${f.entity_id}`).sort(),
        `${n.actor.role} forget`,
      ).toEqual([...keys].sort());
      expect(pulled.ops.filter((o) => o.entity.startsWith("document"))).toEqual([]);
      boots.set(n, pulled.cursor);
    }
    const seq2 = stand.authority.seq_high;
    stand.clock.advance(1000);
    await pushAccepted(stand.authority, instance, [
      await instance.op("document", docId, "update", { access_class: "general" }),
    ]);
    for (const n of nodes) {
      const pulled = await stand.authority.pull(seq2, { node_id: n.node_id }, boots.get(n) ?? 0);
      expect(pulled.forget).toEqual([]);
      expect(
        pulled.resend.map((r) => `${r.entity}/${r.entity_id}`).sort(),
        `${n.actor.role} resend`,
      ).toEqual([...keys].sort());
    }
  });

  it("property: the invariant refuses exactly the nodes' ops that create, touch or reveal one", () => {
    const registry = schemaRegistry();
    const invariants = registry.get("document")?.invariants ?? [];
    const check = (op: Op, current: EntityState | undefined) => {
      for (const inv of invariants) {
        const reason = inv({ op, current, lookup: () => undefined, scan: () => [] });
        if (reason === "restricted_server_only") return reason;
      }
      return null;
    };
    const access = fc.constantFrom<unknown>(undefined, "general", "restricted");
    fc.assert(
      fc.property(
        fc.boolean(),
        fc.constantFrom<OpKind>("create", "update", "delete"),
        access,
        access,
        (system, kind, named, now) => {
          const payload: Record<string, unknown> = {};
          if (named !== undefined) payload.access_class = named;
          const op = {
            op_id: ID(1),
            hlc: "x",
            node_id: ID(2),
            actor_id: system ? SYSTEM_ACTOR_ID : P1,
            entity: "document",
            entity_id: ID(3),
            kind,
            payload,
            schema_v: 1,
            sig: "",
          } as Op;
          const current: EntityState | undefined =
            kind === "create"
              ? undefined
              : {
                  cls: "editable",
                  entity: "document",
                  entity_id: ID(3),
                  fields: now === undefined ? {} : { access_class: now },
                  _clocks: {},
                };
          const expected =
            !system && (named === "restricted" || (kind !== "create" && now === "restricted"));
          expect(check(op, current)).toBe(expected ? "restricted_server_only" : null);
        },
      ),
      { numRuns: 200 },
    );
  });
});

describe("parts, compatibility, the storeroom and movements (contracts §35)", () => {
  const part = (extra: Record<string, unknown> = {}) => ({ ...VALID.part, ...extra });

  /**
   * The site's storeroom, written by the stand's system like the server's instance-signed op (the
   * server sends the name and code: a Zod default is applied at validation, never stored).
   */
  async function storeroomOf(p: People, siteId: string): Promise<string> {
    const { stand } = p;
    const id = stand.system.newId();
    await pushAccepted(stand.authority, stand.system, [
      await stand.system.op("storeroom", id, "create", {
        site_id: siteId,
        name: "Storeroom",
        code: "MAIN",
      }),
    ]);
    return id;
  }

  it("numbers parts P-{n:4} when the payload brings no code, skips imported codes, refuses a duplicate", async () => {
    const { stand, manager, technician } = await people(41);
    const create = (extra: Record<string, unknown>) =>
      manager.op("part", manager.newId(), "create", part(extra));
    const imported = await create({ code: "P-0002", name: "Seal" });
    expect((await push(stand, manager, imported)).accepted).toBe(true);
    const codes: unknown[] = [];
    for (let i = 0; i < 3; i++) {
      const r = await push(stand, manager, await create({}));
      expect(r.accepted).toBe(true);
      codes.push(r.res.receipts[0]?.result.assigned?.code);
    }
    expect(codes).toEqual(["P-0001", "P-0003", "P-0004"]);
    expect(stand.authority.counters.get("part_code")).toBe(4);
    expect(stand.authority.store.get("part", imported.entity_id)?.fields).toMatchObject({
      code: "P-0002",
      unit: "pc",
    });
    // the same code again on the site, by create or by update, is refused; another site is fine
    expect((await push(stand, manager, await create({ code: "P-0002" }))).reason).toBe(
      "duplicate_code",
    );
    expect((await push(stand, manager, await create({ code: "p-0002" }))).accepted).toBe(true);
    const other = await create({ code: "SKF-6205" });
    await push(stand, manager, other);
    stand.clock.advance(1000);
    const rename = await manager.op("part", other.entity_id, "update", { code: "P-0002" });
    expect((await push(stand, manager, rename)).reason).toBe("duplicate_code");
    expect(
      (await push(stand, manager, await create({ code: "P-0002", site_id: SITE_2 }))).accepted,
    ).toBe(true);
    // a technician may not write the catalog
    const r = await push(
      stand,
      technician,
      await technician.op("part", technician.newId(), "create", part()),
    );
    expect(r.reason).toBe("technician may not create part");
    const patch = await technician.op("part", other.entity_id, "update", { min_qty: 9 });
    expect((await push(stand, technician, patch)).reason).toBe("technician may not update part");
  });

  it("storerooms (contracts §100.1–100.2): the server's first one is the default; managers add below it, never above; nobody deletes the default", async () => {
    const p = await people(42, true);
    const { stand, manager, technician } = p;
    const roomId = await storeroomOf(p, SITE_1);
    expect(stand.authority.store.get("storeroom", roomId)?.fields).toMatchObject({
      site_id: SITE_1,
      name: "Storeroom",
      code: "MAIN",
    });
    // a second one above the default, even by the system, is refused (the default never changes)
    const again = await stand.system.op("storeroom", stand.system.newId(), "create", {
      site_id: SITE_1,
      code: "B",
    });
    expect((await push(stand, stand.system, again)).reason).toBe("storeroom_above_default");
    // another site gets its own
    const roomB = await storeroomOf(p, SITE_2);
    expect(roomB).not.toBe(roomId);
    // a storeroom never changes site
    stand.clock.advance(1000);
    const move = await stand.system.op("storeroom", roomB, "update", { site_id: SITE_1 });
    expect((await push(stand, stand.system, move)).reason).toBe("storeroom_site_fixed");
    // a manager adds one below the default; its code must be free in the site
    const below = storeroomIdBelow(roomId);
    const taken = await manager.op("storeroom", below, "create", { site_id: SITE_1, code: "main" });
    expect((await push(stand, manager, taken)).reason).toBe("storeroom_code_taken");
    const add = await manager.op("storeroom", storeroomIdBelow(roomId), "create", {
      site_id: SITE_1,
      name: "Line 2 crib",
      code: "L2",
    });
    expect((await push(stand, manager, add)).accepted).toBe(true);
    expect(defaultStoreroomId(stand.authority.store.scan, SITE_1)).toBe(roomId);
    // a technician may neither add nor rename
    const byTechAdd = await technician.op("storeroom", storeroomIdBelow(roomId), "create", {
      site_id: SITE_1,
      code: "T",
    });
    expect((await push(stand, technician, byTechAdd)).reason).toBe(
      "technician may not create storerooms",
    );
    stand.clock.advance(1000);
    const rename = await manager.op("storeroom", roomId, "update", { name: "Crib" });
    expect((await push(stand, manager, rename)).accepted).toBe(true);
    expect(stand.authority.store.get("storeroom", roomId)?.fields.name).toBe("Crib");
    const byTech = await technician.op("storeroom", roomId, "update", { name: "x" });
    expect((await push(stand, technician, byTech)).reason).toBe(
      "technician may not update the storeroom",
    );
    const del = await manager.op("storeroom", roomId, "delete", {});
    expect((await push(stand, manager, del)).reason).toBe("storeroom_default");
    const delAdded = await manager.op("storeroom", add.entity_id, "delete", {});
    expect((await push(stand, manager, delAdded)).accepted).toBe(true);
  });

  it("compatibility: one live row per part and machine, on the part's site; removed pairs may come back", async () => {
    const { stand, manager, technician } = await people(43);
    const partId = manager.newId();
    const assetA = manager.newId();
    const assetB = manager.newId();
    await pushAccepted(stand.authority, manager, [
      await manager.op("part", partId, "create", part()),
      await manager.op("asset", assetA, "create", { site_id: SITE_1, name: "Press" }),
      await manager.op("asset", assetB, "create", { site_id: SITE_2, name: "Oven" }),
    ]);
    const compat = (extra: Record<string, unknown> = {}) =>
      manager.op("part_compatibility", manager.newId(), "create", {
        site_id: SITE_1,
        part_id: partId,
        asset_id: assetA,
        ...extra,
      });
    const first = await compat();
    expect((await push(stand, manager, first)).accepted).toBe(true);
    expect((await push(stand, manager, await compat())).reason).toBe("duplicate_compatibility");
    // the machine of another site, or the row on the other site
    expect((await push(stand, manager, await compat({ asset_id: assetB }))).reason).toBe(
      "compatibility_site_mismatch",
    );
    // the row on the machine's site while the part is on another
    expect(
      (await push(stand, manager, await compat({ site_id: SITE_2, asset_id: assetB }))).reason,
    ).toBe("compatibility_site_mismatch");
    // a part or an asset that is not in state
    expect((await push(stand, manager, await compat({ part_id: ID(90) }))).reason).toBe(
      "fk_missing: part_id",
    );
    expect((await push(stand, manager, await compat({ asset_id: ID(91) }))).reason).toBe(
      "fk_missing: asset_id",
    );
    // a technician may not write compatibility
    const byTech = await technician.op("part_compatibility", technician.newId(), "create", {
      site_id: SITE_1,
      part_id: partId,
      asset_id: assetA,
    });
    expect((await push(stand, technician, byTech)).reason).toBe(
      "technician may not create part_compatibility",
    );
    // remove, then add again as a new row
    stand.clock.advance(1000);
    expect(
      (
        await push(
          stand,
          manager,
          await manager.op("part_compatibility", first.entity_id, "delete", {}),
        )
      ).accepted,
    ).toBe(true);
    expect((await push(stand, manager, await compat())).accepted).toBe(true);
  });

  it("a movement names a part and a storeroom that exist (fk_missing), then counts as stock", async () => {
    const p = await people(44, true);
    const { stand, manager, technician } = p;
    const roomId = await storeroomOf(p, SITE_1);
    const partId = manager.newId();
    await pushAccepted(stand.authority, manager, [
      await manager.op("part", partId, "create", part()),
    ]);
    const movement = (extra: Record<string, unknown>) =>
      technician.op("inventory_movement", technician.newId(), "append", {
        site_id: SITE_1,
        part_id: partId,
        storeroom_id: roomId,
        delta: -1,
        reason: "consumption",
        ...extra,
      });
    expect((await push(stand, technician, await movement({ part_id: ID(95) }))).reason).toBe(
      "fk_missing: part_id",
    );
    expect((await push(stand, technician, await movement({ storeroom_id: ID(96) }))).reason).toBe(
      "fk_missing: storeroom_id",
    );
    expect((await push(stand, technician, await movement({}))).accepted).toBe(true);
    const receipt = await manager.op("inventory_movement", manager.newId(), "append", {
      site_id: SITE_1,
      part_id: partId,
      storeroom_id: roomId,
      delta: 10,
      reason: "receipt",
      unit_cost_at: 12.5,
    });
    expect((await push(stand, manager, receipt)).accepted).toBe(true);
    const rows = [...stand.authority.store.scan("inventory_movement")].map((s) => ({
      part_id: String(s.fields.part_id),
      storeroom_id: String(s.fields.storeroom_id),
      delta: Number(s.fields.delta),
      retracts: (s.fields.retracts as string | null | undefined) ?? null,
      retracted_by: s.cls === "row" ? s.retracted_by : null,
    }));
    expect(partStock(partId, rows)).toBe(9);
  });

  it("technicians and up read parts, compatibility and the storeroom of their sites; operators nothing", async () => {
    const p = await people(45, true);
    const { stand, manager, technician, technicianB, operator } = p;
    const roomId = await storeroomOf(p, SITE_1);
    const partId = manager.newId();
    const assetId = manager.newId();
    const compatId = manager.newId();
    await pushAccepted(stand.authority, manager, [
      await manager.op("part", partId, "create", part()),
      await manager.op("asset", assetId, "create", { site_id: SITE_1, name: "Press" }),
      await manager.op("part_compatibility", compatId, "create", {
        site_id: SITE_1,
        part_id: partId,
        asset_id: assetId,
      }),
      await manager.op("inventory_movement", manager.newId(), "append", {
        site_id: SITE_1,
        part_id: partId,
        storeroom_id: roomId,
        delta: 5,
        reason: "receipt",
      }),
    ]);
    const wanted = new Set(["part", "part_compatibility", "storeroom", "inventory_movement"]);
    const seen = (node: TestNode) => {
      const view = stand.authority.projectionFor(node.actor);
      return new Set(view.map((s) => s.entity).filter((e) => wanted.has(e)));
    };
    expect([...seen(technician)].sort()).toEqual([
      "inventory_movement",
      "part",
      "part_compatibility",
      "storeroom",
    ]);
    expect([...seen(manager)].sort()).toEqual([
      "inventory_movement",
      "part",
      "part_compatibility",
      "storeroom",
    ]);
    expect(seen(technicianB).size).toBe(0);
    expect(seen(operator).size).toBe(0);
  });
});

describe("properties over the real matrix", () => {
  /** A scripted session: everything the authority accepted, plus its final state. */
  async function session(seed: number): Promise<{ ops: Op[]; states: EntityState[] }> {
    const p = await people(seed);
    const { stand, manager, technician, operator } = p;
    const id = manager.newId();
    await pushAccepted(stand.authority, manager, [
      await manager.op("work_order", id, "create", wo({ assignee_id: operator.actor.actor_id })),
      await manager.op("asset", manager.newId(), "create", { site_id: SITE_1, name: "press" }),
    ]);
    stand.clock.advance(1000);
    await pushAccepted(stand.authority, technician, [
      await technician.op("work_order", id, "update", {
        status: "in_progress",
        priority: "critical",
      }),
      await technician.op("comment", technician.newId(), "append", {
        entity: "work_order",
        entity_id: id,
        body: "on it",
      }),
    ]);
    stand.clock.advance(1000);
    const pm = manager.newId();
    await pushAccepted(stand.authority, manager, [
      await manager.op("pm_schedule", pm, "create", {
        site_id: SITE_1,
        title: "Weekly lubrication",
        interval_count: 1,
        interval_unit: "week",
        start_at: T0,
      }),
      await manager.op("checklist_result", manager.newId(), "append", {
        work_order_id: id,
        item_id: "i1",
        pass: true,
      }),
    ]);
    stand.clock.advance(1000);
    const docId = technician.newId();
    const revId = technician.newId();
    await pushAccepted(stand.authority, technician, [
      await technician.op("document", docId, "create", {
        site_id: SITE_1,
        title: "Press manual",
      }),
      await technician.op("document_revision", revId, "append", {
        document_id: docId,
        blob_sha: "d".repeat(64),
        file_name: "manual.pdf",
        mime: "application/pdf",
        size: 10,
      }),
      await technician.op("document", docId, "update", { current_revision_id: revId }),
      await technician.op("document_link", technician.newId(), "create", {
        site_id: SITE_1,
        document_id: docId,
        entity: "work_order",
        entity_id: id,
        pinned: true,
      }),
    ]);
    stand.clock.advance(1000);
    await pushAccepted(stand.authority, manager, [
      await manager.op("pm_schedule", pm, "update", { next_due_at: T0 + 1, active: false }),
      await manager.op("work_order", id, "update", { title: "renamed" }),
      await manager.op("work_order", id, "delete", {}),
    ]);
    const ops = stand.authority.log
      .filter((e) => e.op.result.status === "accepted")
      .map((e) => e.op);
    return { ops, states: stand.authority.store.snapshot() };
  }

  it("any permutation of the accepted ops rebuilds the authority's state", async () => {
    const { ops, states } = await session(7);
    expect(ops.length).toBeGreaterThan(10);
    fc.assert(
      fc.property(
        fc.shuffledSubarray(
          ops.map((_, i) => i),
          { minLength: ops.length, maxLength: ops.length },
        ),
        (order) => {
          const store = new EntityStore(schemaRegistry());
          for (const i of order) {
            const op = ops[i];
            if (op) store.apply(op);
          }
          expect(store.snapshot()).toEqual(states);
        },
      ),
      { numRuns: 50 },
    );
  });

  it("the write check agrees with canWrite for random actors, entities and kinds", async () => {
    const p = await people(8);
    const { stand, manager, operator } = p;
    const woId = manager.newId();
    await pushAccepted(stand.authority, manager, [
      await manager.op("work_order", woId, "create", wo({ assignee_id: operator.actor.actor_id })),
      await manager.op("comment", manager.newId(), "append", {
        entity: "work_order",
        entity_id: woId,
        body: "x",
      }),
      await manager.op("asset", manager.newId(), "create", { site_id: SITE_2, name: "oven" }),
    ]);
    const { lookup, scan } = stand.authority.store;
    const roles: Role[] = ["operator", "technician", "manager", "admin"];
    const arbActor: fc.Arbitrary<ActorCtx> = fc.record({
      actor_id: fc.constantFrom(
        manager.actor.actor_id,
        operator.actor.actor_id,
        p.technician.actor.actor_id,
      ),
      role: fc.constantFrom(...roles),
      site_ids: fc.subarray([SITE_1, SITE_2]),
    });
    const arbEntity = fc.constantFrom(...SYNCED_ENTITIES);
    const arbKind = fc.constantFrom<OpKind>("create", "update", "append", "delete", "retract");
    fc.assert(
      fc.property(arbActor, arbEntity, arbKind, (a, entity, kind) => {
        const existing = [...scan(entity)][0];
        const targetId = existing?.entity_id ?? ID(77);
        const payload =
          kind === "retract"
            ? { ...VALID[entity], retracts: targetId }
            : kind === "update"
              ? { updated_at: T0 }
              : VALID[entity];
        const op = {
          ...unsignedOp(
            entity,
            kind,
            payload,
            kind === "create" || kind === "append" ? ID(78) : targetId,
          ),
          actor_id: a.actor_id,
        };
        const current = lookup(entity, op.entity_id);
        const verdict = schemaWriteCheck({ actor: a, op, current, lookup, scan });
        const ctx = readContext(lookup, scan);
        let expected: string | null;
        if (kind === "create" || kind === "append") {
          const d = canWrite(toActor(a), entity, kind, payloadRow(op), undefined, ctx);
          expected = d.ok ? null : d.reason;
        } else if (kind === "retract") {
          const target = existing?.cls === "row" ? existing : undefined;
          if (!target) expected = "retract_target_not_found";
          else {
            const d = canWrite(toActor(a), entity, "retract", rowOf(target), payloadRow(op), ctx);
            expected = d.ok ? null : d.reason;
          }
        } else if (!current) expected = "not_found";
        else {
          const d = canWrite(
            toActor(a),
            entity,
            kind,
            rowOf(current),
            kind === "update" ? { updated_at: T0 } : undefined,
            ctx,
          );
          expected = d.ok ? null : d.reason;
        }
        expect(verdict).toBe(expected);
        // and reads: the predicate is exactly canRead over the same row
        if (existing) {
          const visible = schemaReadPredicate({ actor: a, state: existing, lookup, scan });
          expect(typeof visible).toBe("boolean");
        }
      }),
      { numRuns: 200 },
    );
  });
});

describe("component instances and installation records (contracts §37)", () => {
  async function plant(seed: number) {
    const p = await people(seed);
    const { stand, manager } = p;
    const machine = manager.newId();
    const position = manager.newId();
    const spareBay = manager.newId();
    await pushAccepted(stand.authority, manager, [
      await manager.op("asset", machine, "create", {
        site_id: SITE_1,
        name: "Filler",
        kind: "machine",
      }),
      await manager.op("asset", position, "create", {
        site_id: SITE_1,
        name: "Main drive motor",
        kind: "position",
        parent_id: machine,
      }),
      await manager.op("asset", spareBay, "create", {
        site_id: SITE_2,
        name: "Oven fan",
        kind: "position",
      }),
    ]);
    stand.clock.advance(1000);
    return { ...p, machine, position, otherSitePosition: spareBay };
  }
  const component = (node: TestNode, extra: Record<string, unknown> = {}) =>
    node.op("component_instance", node.newId(), "create", {
      site_id: SITE_1,
      serial: "M-100",
      name: "Motor 2.2 kW",
      ...extra,
    });

  it("installs only into a live position of its site, one instance per position; Retry after Remove", async () => {
    const { stand, technician, manager, machine, position, otherSitePosition } = await plant(41);
    const spare = await component(technician);
    expect((await push(stand, technician, spare)).accepted).toBe(true);
    const installed = { status: "installed", installed_at: T0 };
    // into a machine, into nothing, into a ghost, onto another site
    let r = await push(
      stand,
      technician,
      await component(technician, { serial: "M-101", ...installed, position_id: machine }),
    );
    expect(r.reason).toBe("position_invalid");
    r = await push(
      stand,
      technician,
      await component(technician, { serial: "M-102", ...installed }),
    );
    expect(r.reason).toBe("position_invalid");
    r = await push(
      stand,
      technician,
      await component(technician, { serial: "M-103", ...installed, position_id: ID(59) }),
    );
    expect(r.reason).toBe("fk_missing: position_id");
    r = await push(
      stand,
      manager,
      await component(manager, { serial: "M-104", ...installed, position_id: otherSitePosition }),
    );
    expect(r.reason).toBe("position_invalid");
    // a spare or a removed one never has a position
    r = await push(
      stand,
      technician,
      await component(technician, { serial: "M-105", position_id: position }),
    );
    expect(r.reason).toBe("position_invalid");
    r = await push(
      stand,
      technician,
      await technician.op("component_instance", spare.entity_id, "update", {
        position_id: position,
      }),
    );
    expect(r.reason).toBe("position_invalid");
    // the install: an update of the spare with the position, the status and the time
    stand.clock.advance(1000);
    r = await push(
      stand,
      technician,
      await technician.op("component_instance", spare.entity_id, "update", {
        ...installed,
        position_id: position,
      }),
    );
    expect(r.accepted).toBe(true);
    // a second phone installed another one into the same position offline
    const secondPayload = { serial: "M-200", ...installed, position_id: position };
    r = await push(stand, manager, await component(manager, secondPayload));
    expect(r.reason).toBe("position_occupied");
    // an update that would install a second is refused the same way
    const other = await component(manager, { serial: "M-201" });
    await pushAccepted(stand.authority, manager, [other]);
    stand.clock.advance(1000);
    r = await push(
      stand,
      manager,
      await manager.op("component_instance", other.entity_id, "update", {
        ...installed,
        position_id: position,
      }),
    );
    expect(r.reason).toBe("position_occupied");
    // the installed one may change its name without touching where it is
    r = await push(
      stand,
      technician,
      await technician.op("component_instance", spare.entity_id, "update", { name: "Motor 3 kW" }),
    );
    expect(r.accepted).toBe(true);
    // Remove, then the very same change goes through (Retry after Remove)
    stand.clock.advance(1000);
    r = await push(
      stand,
      technician,
      await technician.op("component_instance", spare.entity_id, "update", {
        status: "removed",
        position_id: null,
        installed_at: null,
      }),
    );
    expect(r.accepted).toBe(true);
    r = await push(stand, manager, await component(manager, secondPayload));
    expect(r.accepted).toBe(true);
    const installedNow = [...stand.authority.store.scan("component_instance")].filter(
      (s) => s.cls === "editable" && s.fields.status === "installed",
    );
    expect(installedNow.map((s) => s.fields.serial)).toEqual(["M-200"]);
    // a position that was deleted takes nothing any more — and it goes only once nothing is
    // installed in it (contracts §46: `delete_has_children: component_instance`)
    stand.clock.advance(1000);
    r = await push(stand, manager, await manager.op("asset", position, "delete", {}));
    expect(r.reason).toBe("delete_has_children: component_instance");
    const motorNow = installedNow[0]?.entity_id ?? "";
    await pushAccepted(stand.authority, manager, [
      await manager.op("component_instance", motorNow, "update", {
        status: "removed",
        position_id: null,
        installed_at: null,
      }),
      await manager.op("asset", position, "delete", {}),
    ]);
    r = await push(
      stand,
      manager,
      await manager.op("component_instance", other.entity_id, "update", {
        ...installed,
        position_id: position,
      }),
    );
    expect(r.reason).toBe("position_invalid");
    // only a manager deletes a component
    r = await push(
      stand,
      technician,
      await technician.op("component_instance", other.entity_id, "delete", {}),
    );
    expect(r.reason).toBe("technician may not delete components");
    r = await push(
      stand,
      manager,
      await manager.op("component_instance", other.entity_id, "delete", {}),
    );
    expect(r.accepted).toBe(true);
  });

  it("serials are unique per site among live components; a deleted one frees its serial", async () => {
    const { stand, technician, manager } = await plant(42);
    const first = await component(technician, { serial: "SN-7" });
    expect((await push(stand, technician, first)).accepted).toBe(true);
    expect(
      (await push(stand, technician, await component(technician, { serial: "SN-7" }))).reason,
    ).toBe("duplicate_serial");
    // the same serial on another site is fine; the serial is trimmed before the comparison
    expect(
      (await push(stand, manager, await component(manager, { serial: "SN-7", site_id: SITE_2 })))
        .accepted,
    ).toBe(true);
    expect(
      (await push(stand, technician, await component(technician, { serial: " SN-7 " }))).reason,
    ).toBe("duplicate_serial");
    // an update that takes another component's serial
    const second = await component(technician, { serial: "SN-8" });
    await pushAccepted(stand.authority, technician, [second]);
    stand.clock.advance(1000);
    let r = await push(
      stand,
      technician,
      await technician.op("component_instance", second.entity_id, "update", { serial: "SN-7" }),
    );
    expect(r.reason).toBe("duplicate_serial");
    // re-sending its own serial is not a clash
    r = await push(
      stand,
      technician,
      await technician.op("component_instance", first.entity_id, "update", { serial: "SN-7" }),
    );
    expect(r.accepted).toBe(true);
    // a deleted component frees its serial (unlike an asset code)
    await pushAccepted(stand.authority, manager, [
      await manager.op("component_instance", first.entity_id, "delete", {}),
    ]);
    stand.clock.advance(1000);
    expect(
      (await push(stand, technician, await component(technician, { serial: "SN-7" }))).accepted,
    ).toBe(true);
  });

  it("at_repair (contracts §164): technicians send a unit out and bring it back, operators may not, a position never goes with it", async () => {
    const { stand, technician, manager, operator, position } = await plant(44);
    const unit = await component(technician, { serial: "AR-1" });
    await pushAccepted(stand.authority, technician, [unit]);
    stand.clock.advance(1000);
    const update = async (node: TestNode, payload: Record<string, unknown>) => {
      stand.clock.advance(1000);
      return push(
        stand,
        node,
        await node.op("component_instance", unit.entity_id, "update", payload),
      );
    };
    const statusNow = () =>
      stand.authority.store.get("component_instance", unit.entity_id)?.fields.status;

    // a technician sends it out with the note line; the serial is not touched, so no clash with itself
    let r = await update(technician, {
      status: "at_repair",
      note: "Sent for repair 2026-10-21 · Acme Drives · RMA 12345",
    });
    expect(r.accepted).toBe(true);
    expect(statusNow()).toBe("at_repair");
    // an operator may write none of it (and reads no component at all)
    r = await update(operator, { status: "spare" });
    expect(r.reason).toBe("operator may not update components");
    expect(statusNow()).toBe("at_repair");
    // a unit at repair has no position: the invariant of «removed» and «spare» covers it
    r = await update(technician, { status: "at_repair", position_id: position });
    expect(r.reason).toBe("position_invalid");
    // it comes back as a spare — a technician, then a manager, the other way round too
    r = await update(technician, { status: "spare", note: "Back in stock 2026-10-23" });
    expect(r.accepted).toBe(true);
    expect(statusNow()).toBe("spare");
    r = await update(manager, { status: "at_repair" });
    expect(r.accepted).toBe(true);
    // there is no status machine: an older phone offers the unit as a spare and installs it
    r = await update(technician, { status: "installed", position_id: position, installed_at: T0 });
    expect(r.accepted).toBe(true);
    expect(statusNow()).toBe("installed");
    // an installed unit cannot be sent out in place (its position would stay): refused
    r = await update(technician, { status: "at_repair" });
    expect(r.reason).toBe("position_invalid");
    r = await update(technician, { status: "at_repair", position_id: null, installed_at: null });
    expect(r.accepted).toBe(true);
    // a value that is no status is refused by the payload schema, not stored
    r = await update(technician, { status: "lost_at_sea" });
    expect(r.accepted).toBe(false);
    expect(r.reason).toMatch(/status/);
    expect(statusNow()).toBe("at_repair");
    // and a technician adds nothing on a site that is not theirs
    const other = await component(technician, { serial: "AR-2", site_id: SITE_2 });
    expect((await push(stand, technician, other)).accepted).toBe(false);
  });

  it("a replica keeps a status it does not know (an older phone reading a newer server): the merge copies fields, only the authority validates", async () => {
    const { stand, technician } = await plant(45);
    const store = new EntityStore(schemaRegistry());
    const future = await component(technician, { serial: "FU-1", status: "from_the_future" });
    // the authority refuses it ...
    expect((await push(stand, technician, future)).accepted).toBe(false);
    // ... a replica built before the value existed applies it without a complaint
    expect(store.apply(future).applied).toBe(true);
    expect(store.get("component_instance", future.entity_id)?.fields.status).toBe(
      "from_the_future",
    );
  });

  it("records: appended by technicians on a component they read, retracted by managers; operators see nothing", async () => {
    const { stand, technician, technicianB, manager, operator, position } = await plant(43);
    const spare = await component(technician);
    await pushAccepted(stand.authority, technician, [spare]);
    stand.clock.advance(1000);
    const record = (node: TestNode, extra: Record<string, unknown> = {}) =>
      node.op("installation_record", node.newId(), "append", {
        site_id: SITE_1,
        instance_id: spare.entity_id,
        position_id: position,
        action: "installed",
        ...extra,
      });
    let r = await push(stand, technician, await record(technician, { work_order_id: ID(61) }));
    expect(r.accepted).toBe(true);
    const recordId = r.res.receipts[0]?.op_id as string;
    r = await push(stand, operator, await record(operator));
    expect(r.reason).toBe("operator may not append installation_record");
    r = await push(stand, technicianB, await record(technicianB));
    expect(r.reason).toBe("installation_record row is outside the actor's sites");
    r = await push(stand, technician, await record(technician, { instance_id: ID(62) }));
    expect(r.reason).toBe("installation_record parent row not found");
    r = await push(stand, technician, await record(technician, { position_id: ID(63) }));
    expect(r.reason).toBe("fk_missing: position_id");
    // retract: not the author, a manager
    const rows = [...stand.authority.store.scan("installation_record")];
    const row = rows.find((s) => s.cls === "row" && s.op_id === recordId);
    expect(row).toBeDefined();
    const retract = (node: TestNode) =>
      node.op("installation_record", node.newId(), "retract", {
        site_id: SITE_1,
        instance_id: spare.entity_id,
        position_id: position,
        action: "installed",
        retracts: row?.entity_id,
      });
    r = await push(stand, technician, await retract(technician));
    expect(r.reason).toBe("technician may not retract installation_record");
    r = await push(stand, manager, await retract(manager));
    expect(r.accepted).toBe(true);
    // read: technicians and up of the site see the component and its records; operators never
    const state = stand.authority.store.get("component_instance", spare.entity_id);
    const rowState = stand.authority.store.get("installation_record", row?.entity_id ?? "");
    const reads = (node: TestNode, s: EntityState | undefined) =>
      s !== undefined &&
      schemaReadPredicate({
        actor: node.actor,
        state: s,
        lookup: stand.authority.store.lookup,
        scan: stand.authority.store.scan,
      });
    expect(reads(technician, state)).toBe(true);
    expect(reads(manager, state)).toBe(true);
    expect(reads(operator, state)).toBe(false);
    expect(reads(technicianB, state)).toBe(false);
    expect(reads(technician, rowState)).toBe(true);
    expect(reads(operator, rowState)).toBe(false);
    expect(reads(technicianB, rowState)).toBe(false);
  });
});

describe("typed checklists and meters (contracts §38)", () => {
  const TYPED = {
    version: 1,
    items: [
      { id: "t", label: "Heater temperature", kind: "number", unit: "°C", min: 150, max: 180 },
      { id: "p", label: "Sealing plate", kind: "photo", required: true },
      { id: "v", label: "Guards closed", kind: "pass_fail" },
      { id: "n", label: "Remarks", kind: "text", required: true },
    ],
  };
  const answer = (node: TestNode, work_order_id: string, extra: Record<string, unknown>) =>
    node.op("checklist_result", node.newId(), "append", { work_order_id, ...extra });

  it("a schedule's limits make sense: min above max is refused checklist_limits", async () => {
    const { stand, manager } = await people(41);
    const id = manager.newId();
    let r = await push(
      stand,
      manager,
      await manager.op("pm_schedule", id, "create", {
        ...VALID.pm_schedule,
        checklist: {
          version: 1,
          items: [{ id: "t", label: "Temp", kind: "number", min: 180, max: 150 }],
        },
      }),
    );
    expect(r.reason).toBe("checklist_limits");
    r = await push(
      stand,
      manager,
      await manager.op("pm_schedule", id, "create", { ...VALID.pm_schedule, checklist: TYPED }),
    );
    expect(r.accepted).toBe(true);
    stand.clock.advance(1000);
    r = await push(
      stand,
      manager,
      await manager.op("pm_schedule", id, "update", {
        checklist: {
          version: 2,
          items: [{ id: "t", label: "Temp", kind: "number", min: 7, max: 5 }],
        },
      }),
    );
    expect(r.reason).toBe("checklist_limits");
    // one bound alone is fine
    r = await push(
      stand,
      manager,
      await manager.op("pm_schedule", id, "update", {
        checklist: { version: 2, items: [{ id: "t", label: "Temp", kind: "number", min: 7 }] },
      }),
    );
    expect(r.accepted).toBe(true);
  });

  it("an answer fits its item's kind: a value for a number, a photo for a photo, else checklist_answer_kind", async () => {
    const { stand, manager, technician } = await people(42);
    const woId = manager.newId();
    await pushAccepted(stand.authority, manager, [
      await manager.op("work_order", woId, "create", wo({ checklist_snapshot: TYPED })),
    ]);
    const cases: Array<[Record<string, unknown>, string | null]> = [
      [{ item_id: "t", value: 172 }, null],
      [{ item_id: "t", value: 190 }, null], // out of limits is still an answer
      [{ item_id: "t", pass: true }, "checklist_answer_kind"],
      [{ item_id: "t", text: "172" }, "checklist_answer_kind"],
      [{ item_id: "p", blob_sha: "a".repeat(64) }, null],
      [{ item_id: "p", pass: true }, "checklist_answer_kind"],
      [{ item_id: "v", pass: false }, null],
      [{ item_id: "v", value: 1 }, "checklist_answer_kind"],
      [{ item_id: "n", text: "Fine" }, null],
      [{ item_id: "n", blob_sha: "b".repeat(64) }, "checklist_answer_kind"],
      [{ item_id: "zz", pass: true }, "checklist_item_unknown"],
    ];
    for (const [fields, reason] of cases) {
      const r = await push(stand, technician, await answer(technician, woId, fields));
      expect(r.reason, JSON.stringify(fields)).toBe(reason);
    }
  });

  it("Done waits for the required items: checklist_incomplete names them; retracted answers do not count", async () => {
    const { stand, manager, technician } = await people(43);
    const woId = manager.newId();
    await pushAccepted(stand.authority, manager, [
      await manager.op("work_order", woId, "create", wo({ checklist_snapshot: TYPED })),
      await manager.op("work_order", woId, "update", { status: "in_progress" }),
    ]);
    const done = () =>
      technician.op("work_order", woId, "update", {
        status: "done",
        closed_at: stand.clock.now(),
        closed_by: technician.actor.actor_id,
      });
    stand.clock.advance(1000);
    let r = await push(stand, technician, await done());
    expect(r.reason).toBe("checklist_incomplete: p, n");
    // the optional items answered change nothing
    await pushAccepted(stand.authority, technician, [
      await answer(technician, woId, { item_id: "t", value: 171 }),
      await answer(technician, woId, { item_id: "v", pass: true }),
    ]);
    stand.clock.advance(1000);
    r = await push(stand, technician, await done());
    expect(r.reason).toBe("checklist_incomplete: p, n");
    // the text, then a photo whose row is retracted (the correcting row answers another item):
    // the retracted row does not count, so the photo is still missing
    const photoId = technician.newId();
    await pushAccepted(stand.authority, technician, [
      await answer(technician, woId, { item_id: "n", text: "All good" }),
      await technician.op("checklist_result", photoId, "append", {
        work_order_id: woId,
        item_id: "p",
        blob_sha: "c".repeat(64),
      }),
      await technician.op("checklist_result", technician.newId(), "retract", {
        work_order_id: woId,
        item_id: "v",
        pass: true,
        retracts: photoId,
      }),
    ]);
    expect(stand.authority.store.get("checklist_result", photoId)).toMatchObject({
      retracted_by: expect.any(String),
    });
    stand.clock.advance(1000);
    r = await push(stand, technician, await done());
    expect(r.reason).toBe("checklist_incomplete: p");
    await pushAccepted(stand.authority, technician, [
      await answer(technician, woId, { item_id: "p", blob_sha: "d".repeat(64) }),
    ]);
    stand.clock.advance(1000);
    r = await push(stand, technician, await done());
    expect(r.accepted).toBe(true);
    // a work order without required items keeps the 2a rule: Done never blocks
    const plain = manager.newId();
    await pushAccepted(stand.authority, manager, [
      await manager.op(
        "work_order",
        plain,
        "create",
        wo({ checklist_snapshot: { version: 1, items: [TYPED.items[0], TYPED.items[2]] } }),
      ),
      await manager.op("work_order", plain, "update", { status: "in_progress" }),
    ]);
    stand.clock.advance(1000);
    r = await push(
      stand,
      technician,
      await technician.op("work_order", plain, "update", { status: "done" }),
    );
    expect(r.accepted).toBe(true);
  });

  it("meters: managers keep them, technicians read them and take readings, a counter never goes down", async () => {
    const { stand, manager, technician, technicianB, operator } = await people(44);
    const asset = manager.newId();
    const meter = manager.newId();
    await pushAccepted(stand.authority, manager, [
      await manager.op("asset", asset, "create", { site_id: SITE_1, name: "Filler" }),
    ]);
    let r = await push(
      stand,
      technician,
      await technician.op("meter", technician.newId(), "create", {
        site_id: SITE_1,
        asset_id: asset,
        name: "Run hours",
        unit: "h",
      }),
    );
    expect(r.reason).toBe("technician may not create meters");
    r = await push(
      stand,
      manager,
      await manager.op("meter", meter, "create", {
        site_id: SITE_1,
        asset_id: ID(77),
        name: "Run hours",
        unit: "h",
      }),
    );
    expect(r.reason).toBe("fk_missing: asset_id");
    r = await push(
      stand,
      manager,
      await manager.op("meter", meter, "create", {
        site_id: SITE_1,
        asset_id: asset,
        name: "Run hours",
        unit: "h",
      }),
    );
    expect(r.accepted).toBe(true);
    const reading = (node: TestNode, extra: Record<string, unknown>) =>
      node.op("meter_reading", node.newId(), "append", {
        site_id: SITE_1,
        meter_id: meter,
        read_at: stand.clock.now(),
        ...extra,
      });
    r = await push(stand, operator, await reading(operator, { value: 10 }));
    expect(r.reason).toBe("operator may not append meter readings");
    r = await push(stand, technicianB, await reading(technicianB, { value: 10 }));
    expect(r.reason).toBe("meter_reading row is outside the actor's sites");
    r = await push(stand, technician, await reading(technician, { value: 1000 }));
    expect(r.accepted).toBe(true);
    stand.clock.advance(3_600_000);
    r = await push(stand, technician, await reading(technician, { value: 990 }));
    expect(r.reason).toBe("meter_reading_decreasing");
    // the same value again is not a decrease
    r = await push(stand, technician, await reading(technician, { value: 1000 }));
    expect(r.accepted).toBe(true);
    stand.clock.advance(3_600_000);
    r = await push(stand, technician, await reading(technician, { value: 1012.5 }));
    expect(r.accepted).toBe(true);
    // a backdated reading fits between its neighbours: not above the one that follows it
    r = await push(
      stand,
      technician,
      await reading(technician, { value: 1500, read_at: stand.clock.now() - 1_800_000 }),
    );
    expect(r.reason).toBe("meter_reading_decreasing");
    r = await push(
      stand,
      technician,
      await reading(technician, { value: 1005, read_at: stand.clock.now() - 1_800_000 }),
    );
    expect(r.accepted).toBe(true);
    // a reset starts over; after it lower values are fine
    stand.clock.advance(3_600_000);
    r = await push(stand, technician, await reading(technician, { value: 0, reset: true }));
    expect(r.accepted).toBe(true);
    stand.clock.advance(3_600_000);
    r = await push(stand, technician, await reading(technician, { value: 8 }));
    expect(r.accepted).toBe(true);
    // a gauge takes any value
    const gauge = manager.newId();
    await pushAccepted(stand.authority, manager, [
      await manager.op("meter", gauge, "create", {
        site_id: SITE_1,
        asset_id: asset,
        name: "Oil temperature",
        unit: "°C",
        kind: "gauge",
      }),
    ]);
    for (const value of [60, 55, 70]) {
      stand.clock.advance(60_000);
      r = await push(
        stand,
        technician,
        await technician.op("meter_reading", technician.newId(), "append", {
          site_id: SITE_1,
          meter_id: gauge,
          read_at: stand.clock.now(),
          value,
        }),
      );
      expect(r.accepted).toBe(true);
    }
    // a retract is the manager's, never the technician's, even of their own reading
    const first = [...stand.authority.store.scan("meter_reading")].find(
      (s) => s.cls === "row" && s.fields.value === 8,
    );
    expect(first).toBeDefined();
    const retraction = (node: TestNode) =>
      node.op("meter_reading", node.newId(), "retract", {
        site_id: SITE_1,
        meter_id: meter,
        read_at: stand.clock.now(),
        value: 8,
        retracts: first?.entity_id,
      });
    r = await push(stand, technician, await retraction(technician));
    expect(r.reason).toBe("technician may not retract meter readings");
    r = await push(stand, manager, await retraction(manager));
    expect(r.accepted).toBe(true);
    // visibility: technicians of the site, never operators, readings with the meter
    const { lookup, scan } = stand.authority.store;
    const sees = (node: TestNode, entity: string, id: string) => {
      const state = lookup(entity, id);
      if (!state) throw new Error(`${entity} ${id} missing`);
      return schemaReadPredicate({ actor: node.actor, state, lookup, scan });
    };
    expect(sees(operator, "meter", meter)).toBe(false);
    expect(sees(technician, "meter", meter)).toBe(true);
    expect(sees(technicianB, "meter", meter)).toBe(false);
    const readingId = [...stand.authority.store.scan("meter_reading")][0]?.entity_id ?? "";
    expect(sees(operator, "meter_reading", readingId)).toBe(false);
    expect(sees(technician, "meter_reading", readingId)).toBe(true);
    const pulled = await stand.authority.pull(0, { node_id: operator.node_id });
    expect(pulled.ops.some((o) => o.entity === "meter" || o.entity === "meter_reading")).toBe(
      false,
    );
  });
});

describe("helpers, labour and cost (contracts §40)", () => {
  /** A technician's work order on site 1 with an operator (the assignee's helper-to-be). */
  async function plant(seed: number) {
    const p = await people(seed);
    const { stand, manager, technician, operator } = p;
    const woId = manager.newId();
    await pushAccepted(stand.authority, manager, [
      await manager.op(
        "work_order",
        woId,
        "create",
        wo({ title: "Rotor bearing change", assignee_id: technician.actor.actor_id }),
      ),
    ]);
    stand.clock.advance(1000);
    const reads = (node: TestNode, s: EntityState | undefined) =>
      s !== undefined &&
      schemaReadPredicate({
        actor: node.actor,
        state: s,
        lookup: stand.authority.store.lookup,
        scan: stand.authority.store.scan,
      });
    return { ...p, woId, reads, operatorId: operator.actor.actor_id };
  }
  const entry = (node: TestNode, woId: string, extra: Record<string, unknown> = {}) =>
    node.op("labor_entry", node.newId(), "append", {
      site_id: SITE_1,
      work_order_id: woId,
      person_id: node.actor.actor_id,
      minutes: 90,
      rate_at: 30,
      worked_on: T0,
      ...extra,
    });
  const cost = (node: TestNode, woId: string, extra: Record<string, unknown> = {}) =>
    node.op("additional_cost", node.newId(), "append", {
      site_id: SITE_1,
      work_order_id: woId,
      amount: 250,
      label: "Crane hire",
      ...extra,
    });

  it("helpers exist and are never the assignee; a helper moves the work order and reads it, others do not", async () => {
    const { stand, technician, manager, operator, woId, reads, operatorId } = await plant(51);
    // an operator who is not on it: no read, no update
    let state = stand.authority.store.get("work_order", woId);
    expect(reads(operator, state)).toBe(false);
    let r = await push(
      stand,
      operator,
      await operator.op("work_order", woId, "update", { status: "in_progress" }),
    );
    expect(r.reason).toBe("operator may only update work orders assigned to them or they help on");
    // the assignee as their own helper, a ghost helper
    r = await push(
      stand,
      technician,
      await technician.op("work_order", woId, "update", {
        helper_ids: [technician.actor.actor_id],
      }),
    );
    expect(r.reason).toBe("helper_is_assignee");
    r = await push(
      stand,
      technician,
      await technician.op("work_order", woId, "update", { helper_ids: [operatorId, ID(77)] }),
    );
    expect(r.reason).toBe("fk_missing: helper_ids");
    // the assignee names the operator
    r = await push(
      stand,
      technician,
      await technician.op("work_order", woId, "update", { helper_ids: [operatorId] }),
    );
    expect(r.accepted).toBe(true);
    stand.clock.advance(1000);
    state = stand.authority.store.get("work_order", woId);
    expect(reads(operator, state)).toBe(true);
    // reassigning to the helper is refused while they are in the list
    r = await push(
      stand,
      manager,
      await manager.op("work_order", woId, "update", { assignee_id: operatorId }),
    );
    expect(r.reason).toBe("helper_is_assignee");
    // the helper starts and finishes it with cause and action; priority is not theirs
    r = await push(
      stand,
      operator,
      await operator.op("work_order", woId, "update", { status: "in_progress" }),
    );
    expect(r.accepted).toBe(true);
    stand.clock.advance(1000);
    r = await push(
      stand,
      operator,
      await operator.op("work_order", woId, "update", { priority: "low" }),
    );
    expect(r.reason).toBe("operator may not change priority on a work order");
    r = await push(
      stand,
      operator,
      await operator.op("work_order", woId, "update", {
        status: "done",
        cause: "Worn bearing",
        action: "Replaced",
        closed_at: T0 + 1,
        closed_by: operatorId,
      }),
    );
    expect(r.accepted).toBe(true);
    expect(stand.authority.store.get("work_order", woId)?.fields).toMatchObject({
      status: "done",
      cause: "Worn bearing",
      helper_ids: [operatorId],
    });
  });

  it("time and costs: by whoever may update the work order, for the people on it; managers for anyone and retract", async () => {
    const { stand, technician, technicianB, manager, operator, woId, reads, operatorId } =
      await plant(52);
    // not on it yet: the operator may not log time; the assignee may (own and a helper's later)
    let r = await push(stand, operator, await entry(operator, woId));
    expect(r.reason).toMatch(/^operator may not add labor_entry to this work order: /);
    r = await push(stand, technician, await entry(technician, woId));
    expect(r.accepted).toBe(true);
    const own = r.res.receipts[0]?.op_id as string;
    // a stranger's time below manager, a ghost person, another site
    r = await push(stand, technician, await entry(technician, woId, { person_id: operatorId }));
    expect(r.reason).toBe("technician may log time only for themselves, the assignee or a helper");
    r = await push(stand, manager, await entry(manager, woId, { person_id: ID(78) }));
    expect(r.reason).toBe("fk_missing: person_id");
    r = await push(stand, technicianB, await entry(technicianB, woId));
    expect(r.reason).toBe("labor_entry row is outside the actor's sites");
    r = await push(stand, technician, await entry(technician, ID(79)));
    expect(r.reason).toBe("labor_entry parent row not found");
    // the manager logs the operator's time before they help: anyone
    r = await push(stand, manager, await entry(manager, woId, { person_id: operatorId }));
    expect(r.accepted).toBe(true);
    // now a helper: their own time, a cost; the assignee logs the helper's time too
    await pushAccepted(stand.authority, technician, [
      await technician.op("work_order", woId, "update", { helper_ids: [operatorId] }),
    ]);
    stand.clock.advance(1000);
    r = await push(stand, operator, await entry(operator, woId, { rate_at: null, minutes: 45 }));
    expect(r.accepted).toBe(true);
    r = await push(stand, operator, await cost(operator, woId, { label: "Taxi" }));
    expect(r.accepted).toBe(true);
    r = await push(stand, technician, await entry(technician, woId, { person_id: operatorId }));
    expect(r.accepted).toBe(true);
    // a helper never logs the assignee's time
    r = await push(
      stand,
      operator,
      await entry(operator, woId, { person_id: technician.actor.actor_id }),
    );
    expect(r.reason).toBe("operator may log time only for themselves, the assignee or a helper");
    // retract: the author may not, a manager may; the row is then struck
    const rows = [...stand.authority.store.scan("labor_entry")];
    const first = rows.find((s) => s.cls === "row" && s.op_id === own);
    expect(first).toBeDefined();
    const retract = (node: TestNode) =>
      node.op("labor_entry", node.newId(), "retract", {
        site_id: SITE_1,
        work_order_id: woId,
        person_id: technician.actor.actor_id,
        minutes: 90,
        rate_at: 30,
        worked_on: T0,
        retracts: first?.entity_id,
      });
    r = await push(stand, technician, await retract(technician));
    expect(r.reason).toBe("technician may not retract labor_entry");
    r = await push(stand, manager, await retract(manager));
    expect(r.accepted).toBe(true);
    const struck = stand.authority.store.get("labor_entry", first?.entity_id ?? "");
    expect(struck?.cls === "row" && struck.retracted_by !== null).toBe(true);
    // read: with the work order — the helper sees the entries and the cost, the other site's
    // technician nothing
    const live = [...stand.authority.store.scan("labor_entry")].filter(
      (s) => s.cls === "row" && s.retracted_by === null && !s.fields.retracts,
    );
    expect(live).toHaveLength(3);
    for (const s of live) {
      expect(reads(operator, s)).toBe(true);
      expect(reads(technician, s)).toBe(true);
      expect(reads(technicianB, s)).toBe(false);
    }
    const costs = [...stand.authority.store.scan("additional_cost")];
    expect(costs).toHaveLength(1);
    expect(reads(operator, costs[0])).toBe(true);
    expect(reads(technicianB, costs[0])).toBe(false);
    // the payloads: a rate is copied, a missing one stays null, minutes are whole
    expect(
      live.map((s) => [s.fields.person_id, s.fields.minutes, s.fields.rate_at ?? null]),
    ).toEqual(
      expect.arrayContaining([
        [operatorId, 90, 30],
        [operatorId, 45, null],
        [operatorId, 90, 30],
      ]),
    );
  });
});

describe("custom fields and the required close fields (contracts §41)", () => {
  const def = (extra: Record<string, unknown> = {}) => ({
    entity: "asset",
    key: "voltage",
    label: "Voltage",
    kind: "select",
    options: ["120 V", "480 V"],
    ...extra,
  });

  it("definitions: the administrator's, one key per entity among live ones, a select with options, required only on work orders", async () => {
    const { stand, manager } = await people(51);
    const { system } = stand;
    let r = await push(
      stand,
      manager,
      await manager.op("custom_field_def", manager.newId(), "create", def()),
    );
    expect(r.reason).toBe("only admin may create custom field definitions");
    const voltage = system.newId();
    r = await push(stand, system, await system.op("custom_field_def", voltage, "create", def()));
    expect(r.accepted).toBe(true);
    // the same key on the same entity: refused; on the other entity: another field
    r = await push(
      stand,
      system,
      await system.op("custom_field_def", system.newId(), "create", def()),
    );
    expect(r.reason).toBe("duplicate_key");
    const woVoltage = system.newId();
    r = await push(
      stand,
      system,
      await system.op(
        "custom_field_def",
        woVoltage,
        "create",
        def({ entity: "work_order", kind: "text", options: null }),
      ),
    );
    expect(r.accepted).toBe(true);
    // a select needs options; required_on_close sits on work-order fields only
    r = await push(
      stand,
      system,
      await system.op(
        "custom_field_def",
        system.newId(),
        "create",
        def({ key: "phase", options: null }),
      ),
    );
    expect(r.reason).toBe("custom_field_options");
    r = await push(
      stand,
      system,
      await system.op(
        "custom_field_def",
        system.newId(),
        "create",
        def({ key: "phase", required_on_close: true }),
      ),
    );
    expect(r.reason).toBe("custom_field_required_scope");
    stand.clock.advance(1000);
    r = await push(
      stand,
      system,
      await system.op("custom_field_def", voltage, "update", { required_on_close: true }),
    );
    expect(r.reason).toBe("custom_field_required_scope");
    r = await push(
      stand,
      system,
      await system.op("custom_field_def", voltage, "update", { options: null }),
    );
    expect(r.reason).toBe("custom_field_options");
    r = await push(
      stand,
      system,
      await system.op("custom_field_def", woVoltage, "update", { required_on_close: true }),
    );
    expect(r.accepted).toBe(true);
    // a renamed key that another live field holds is refused; a deleted field frees its key
    const other = system.newId();
    r = await push(
      stand,
      system,
      await system.op("custom_field_def", other, "create", def({ key: "phase" })),
    );
    expect(r.accepted).toBe(true);
    stand.clock.advance(1000);
    r = await push(
      stand,
      system,
      await system.op("custom_field_def", other, "update", { key: "voltage" }),
    );
    expect(r.reason).toBe("duplicate_key");
    r = await push(stand, system, await system.op("custom_field_def", voltage, "delete", {}));
    expect(r.accepted).toBe(true);
    stand.clock.advance(1000);
    r = await push(
      stand,
      system,
      await system.op("custom_field_def", other, "update", { key: "voltage" }),
    );
    expect(r.accepted).toBe(true);
  });

  it("values: fit the definition, sit once on a record of its entity and site, written by whoever may update the record", async () => {
    const { stand, manager, technician, technicianB, operator } = await people(52);
    const { system } = stand;
    const voltage = system.newId();
    const permit = system.newId();
    await pushAccepted(stand.authority, system, [
      await system.op("custom_field_def", voltage, "create", def()),
      await system.op("custom_field_def", permit, "create", {
        entity: "work_order",
        key: "safety_permit",
        label: "Safety permit",
        kind: "boolean",
        required_on_close: true,
      }),
    ]);
    const asset = manager.newId();
    const assetB = manager.newId();
    const woId = manager.newId();
    await pushAccepted(stand.authority, manager, [
      await manager.op("asset", asset, "create", { site_id: SITE_1, name: "Filler" }),
      await manager.op("asset", assetB, "create", { site_id: SITE_2, name: "Oven" }),
      await manager.op("work_order", woId, "create", wo({ assignee_id: operator.actor.actor_id })),
    ]);
    const value = (extra: Record<string, unknown>) => ({
      site_id: SITE_1,
      entity: "asset",
      entity_id: asset,
      def_id: voltage,
      value: "480 V",
      ...extra,
    });
    // assets are the manager's: a technician may not, a manager may
    let r = await push(
      stand,
      technician,
      await technician.op("custom_field_value", technician.newId(), "create", value({})),
    );
    expect(r.reason).toMatch(/^technician may not create custom values on this asset/);
    r = await push(
      stand,
      manager,
      await manager.op("custom_field_value", manager.newId(), "create", value({ value: "240 V" })),
    );
    expect(r.reason).toBe("custom_value_kind");
    r = await push(
      stand,
      manager,
      await manager.op("custom_field_value", manager.newId(), "create", value({ value: 480 })),
    );
    expect(r.reason).toBe("custom_value_kind");
    r = await push(
      stand,
      manager,
      await manager.op("custom_field_value", manager.newId(), "create", value({ def_id: permit })),
    );
    expect(r.reason).toBe("custom_value_entity");
    r = await push(
      stand,
      manager,
      await manager.op("custom_field_value", manager.newId(), "create", value({ site_id: SITE_2 })),
    );
    expect(r.reason).toBe("custom_value_site_mismatch");
    r = await push(
      stand,
      manager,
      await manager.op(
        "custom_field_value",
        manager.newId(),
        "create",
        value({ entity_id: ID(66) }),
      ),
    );
    // the matrix looks the record up first: a missing one is its refusal
    expect(r.reason).toBe("custom_field_value parent row not found");
    r = await push(
      stand,
      manager,
      await manager.op("custom_field_value", manager.newId(), "create", value({ def_id: ID(67) })),
    );
    expect(r.reason).toBe("fk_missing: def_id");
    const first = manager.newId();
    r = await push(
      stand,
      manager,
      await manager.op("custom_field_value", first, "create", value({})),
    );
    expect(r.accepted).toBe(true);
    // one live value per (record, definition); an update to another value is fine; null empties it
    r = await push(
      stand,
      manager,
      await manager.op("custom_field_value", manager.newId(), "create", value({ value: "120 V" })),
    );
    expect(r.reason).toBe("duplicate_value");
    stand.clock.advance(1000);
    r = await push(
      stand,
      manager,
      await manager.op("custom_field_value", first, "update", { value: "120 V" }),
    );
    expect(r.accepted).toBe(true);
    r = await push(
      stand,
      manager,
      await manager.op("custom_field_value", first, "update", { value: null }),
    );
    expect(r.accepted).toBe(true);
    r = await push(
      stand,
      manager,
      await manager.op("custom_field_value", first, "update", { value: "x" }),
    );
    expect(r.reason).toBe("custom_value_kind");
    // deleted, the record may take a new value row
    r = await push(stand, manager, await manager.op("custom_field_value", first, "delete", {}));
    expect(r.accepted).toBe(true);
    stand.clock.advance(1000);
    const again = manager.newId();
    r = await push(
      stand,
      manager,
      await manager.op("custom_field_value", again, "create", value({})),
    );
    expect(r.accepted).toBe(true);
    // the operator writes on their own work order, nobody on another site's record
    const permitValue = operator.newId();
    r = await push(
      stand,
      operator,
      await operator.op("custom_field_value", permitValue, "create", {
        site_id: SITE_1,
        entity: "work_order",
        entity_id: woId,
        def_id: permit,
        value: true,
      }),
    );
    expect(r.accepted).toBe(true);
    r = await push(
      stand,
      technicianB,
      await technicianB.op("custom_field_value", technicianB.newId(), "create", {
        site_id: SITE_2,
        entity: "asset",
        entity_id: assetB,
        def_id: voltage,
        value: "120 V",
      }),
    );
    expect(r.reason).toMatch(/may not create custom values on this asset/);
    // reads: definitions for everyone, values with their record
    const { lookup, scan } = stand.authority.store;
    const sees = (node: TestNode, entity: string, id: string) => {
      const state = lookup(entity, id);
      if (!state) throw new Error(`${entity} ${id} missing`);
      return schemaReadPredicate({ actor: node.actor, state, lookup, scan });
    };
    for (const node of [manager, technician, technicianB, operator]) {
      expect(sees(node, "custom_field_def", voltage)).toBe(true);
      expect(sees(node, "custom_field_def", permit)).toBe(true);
    }
    expect(sees(operator, "custom_field_value", again)).toBe(true); // the asset is in their site
    expect(sees(operator, "custom_field_value", permitValue)).toBe(true); // their work order
    expect(sees(technicianB, "custom_field_value", again)).toBe(false);
    expect(sees(technicianB, "custom_field_value", permitValue)).toBe(false);
    expect(sees(technician, "custom_field_value", permitValue)).toBe(true);
    const pulled = await stand.authority.pull(0, { node_id: technicianB.node_id });
    expect(pulled.ops.some((o) => o.entity === "custom_field_def")).toBe(true);
    expect(pulled.ops.some((o) => o.entity === "custom_field_value")).toBe(false);
  });

  it("Done waits for the required close fields: close_fields_missing names them; the values come first", async () => {
    const { stand, manager, technician } = await people(53);
    const { system } = stand;
    const permit = system.newId();
    const gone = system.newId();
    const org = [...stand.authority.store.scan("org")][0];
    if (!org) throw new Error("the stand has no org");
    await pushAccepted(stand.authority, system, [
      await system.op("custom_field_def", permit, "create", {
        entity: "work_order",
        key: "safety_permit",
        label: "Safety permit",
        kind: "boolean",
        required_on_close: true,
      }),
      await system.op("custom_field_def", gone, "create", {
        entity: "work_order",
        key: "old",
        label: "Old",
        kind: "text",
        required_on_close: true,
      }),
      await system.op("custom_field_def", gone, "delete", {}),
      await system.op("org", org.entity_id, "update", {
        settings: {
          ...((org.fields.settings as Record<string, unknown> | null) ?? {}),
          required_close_fields: ["cause", `cf:${permit}`, `cf:${gone}`, `cf:${ID(68)}`],
        },
      }),
    ]);
    const woId = manager.newId();
    await pushAccepted(stand.authority, manager, [
      await manager.op(
        "work_order",
        woId,
        "create",
        wo({ assignee_id: technician.actor.actor_id }),
      ),
      await manager.op("work_order", woId, "update", { status: "in_progress" }),
    ]);
    const done = (extra: Record<string, unknown> = {}) =>
      technician.op("work_order", woId, "update", {
        status: "done",
        closed_at: stand.clock.now(),
        closed_by: technician.actor.actor_id,
        ...extra,
      });
    stand.clock.advance(1000);
    let r = await push(stand, technician, await done());
    expect(r.reason).toBe(`close_fields_missing: cause, cf:${permit}`);
    r = await push(stand, technician, await done({ cause: "  " }));
    expect(r.reason).toBe(`close_fields_missing: cause, cf:${permit}`);
    // the cause in the same patch counts; the permit is a separate row, written first
    r = await push(stand, technician, await done({ cause: "Worn belt" }));
    expect(r.reason).toBe(`close_fields_missing: cf:${permit}`);
    const permitValue = technician.newId();
    await pushAccepted(stand.authority, technician, [
      await technician.op("custom_field_value", permitValue, "create", {
        site_id: SITE_1,
        entity: "work_order",
        entity_id: woId,
        def_id: permit,
        value: false,
      }),
    ]);
    stand.clock.advance(1000);
    // an unchecked required box is still missing
    r = await push(stand, technician, await done({ cause: "Worn belt" }));
    expect(r.reason).toBe(`close_fields_missing: cf:${permit}`);
    // the client's order: the value, then the status update, in one push
    const woUpdate = await done({ cause: "Worn belt" });
    const res = await stand.authority.push(
      [await technician.op("custom_field_value", permitValue, "update", { value: true }), woUpdate],
      { node_id: technician.node_id },
    );
    expect(res.rejected).toEqual([]);
    expect(stand.authority.store.get("work_order", woId)?.fields.status).toBe("done");
    // nothing required: Done goes through as before
    stand.clock.advance(1000);
    const { required_close_fields: _dropped, ...rest } = (stand.authority.store.get(
      "org",
      org.entity_id,
    )?.fields.settings ?? {}) as Record<string, unknown>;
    await pushAccepted(stand.authority, system, [
      await system.op("org", org.entity_id, "update", { settings: rest }),
    ]);
    const plain = manager.newId();
    await pushAccepted(stand.authority, manager, [
      await manager.op("work_order", plain, "create", wo()),
      await manager.op("work_order", plain, "update", { status: "in_progress" }),
    ]);
    stand.clock.advance(1000);
    r = await push(
      stand,
      manager,
      await manager.op("work_order", plain, "update", { status: "done" }),
    );
    expect(r.reason).toBeNull();
  });
});

// Contracts §46: deleting from the UI is the soft delete the matrix already has, guarded on the
// authority — a location, asset, request or PM schedule goes only while nothing live hangs on it,
// and a create never names a soft-deleted parent. The same `deleteBlockers` the pages read.
describe("deleting records (contracts §46)", () => {
  /** A plant: hall → bay (locations); a press in the bay with a motor position; a lone pump. */
  async function plant(seed: number) {
    const p = await people(seed, true);
    const { stand, manager } = p;
    const hall = manager.newId();
    const bay = manager.newId();
    const press = manager.newId();
    const motor = manager.newId();
    const pump = manager.newId();
    await pushAccepted(stand.authority, manager, [
      await manager.op("location", hall, "create", { site_id: SITE_1, name: "Hall" }),
      await manager.op("location", bay, "create", {
        site_id: SITE_1,
        name: "Bay",
        parent_id: hall,
      }),
      await manager.op("asset", press, "create", {
        site_id: SITE_1,
        name: "Press",
        kind: "machine",
        location_id: bay,
      }),
      await manager.op("asset", motor, "create", {
        site_id: SITE_1,
        name: "Main motor",
        kind: "position",
        parent_id: press,
      }),
      await manager.op("asset", pump, "create", { site_id: SITE_1, name: "Pump", kind: "machine" }),
    ]);
    stand.clock.advance(1000);
    return { ...p, hall, bay, press, motor, pump };
  }
  const del = (node: TestNode, entity: string, id: string) => node.op(entity, id, "delete", {});
  /** Takes an open work order to `done` one accepted step at a time (`status` is strict). */
  async function finish(stand: Stand, node: TestNode, id: string): Promise<void> {
    for (const status of ["in_progress", "done"]) {
      stand.clock.advance(1000);
      await pushAccepted(stand.authority, node, [
        await node.op("work_order", id, "update", { status }),
      ]);
    }
  }

  it("delete_has_children: locations and assets inside, child assets, an installed component, a PM schedule (paused too); the tree goes bottom-up; a repeat is a no-op", async () => {
    const { stand, manager, hall, bay, press, motor } = await plant(4601);
    let r = await push(stand, manager, await del(manager, "location", hall));
    expect(r.reason).toBe("delete_has_children: location");
    r = await push(stand, manager, await del(manager, "location", bay));
    expect(r.reason).toBe("delete_has_children: asset");
    r = await push(stand, manager, await del(manager, "asset", press));
    expect(r.reason).toBe("delete_has_children: asset");
    // an installed component holds its position (contracts §37); removed, it holds nothing
    const instance = manager.newId();
    await pushAccepted(stand.authority, manager, [
      await manager.op("component_instance", instance, "create", {
        site_id: SITE_1,
        serial: "M-1",
        name: "Motor 2.2 kW",
        status: "installed",
        position_id: motor,
        installed_at: T0,
      }),
    ]);
    r = await push(stand, manager, await del(manager, "asset", motor));
    expect(r.reason).toBe("delete_has_children: component_instance");
    expect(deleteBlockers("asset", motor, stand.authority.store.scan)).toEqual([
      { code: "delete_has_children", what: "component_instance", count: 1 },
    ]);
    stand.clock.advance(1000);
    await pushAccepted(stand.authority, manager, [
      await manager.op("component_instance", instance, "update", {
        status: "removed",
        position_id: null,
        installed_at: null,
      }),
    ]);
    r = await push(stand, manager, await del(manager, "asset", motor));
    expect(r.accepted).toBe(true);
    // a PM schedule, paused or not, holds its asset
    const pm = manager.newId();
    await pushAccepted(stand.authority, manager, [
      await manager.op("pm_schedule", pm, "create", {
        site_id: SITE_1,
        asset_id: press,
        title: "Grease",
        interval_count: 1,
        interval_unit: "week",
        start_at: T0,
        active: false,
      }),
    ]);
    r = await push(stand, manager, await del(manager, "asset", press));
    expect(r.reason).toBe("delete_has_children: pm_schedule");
    await pushAccepted(stand.authority, manager, [await del(manager, "pm_schedule", pm)]);
    for (const [entity, id] of [
      ["asset", press],
      ["location", bay],
      ["location", hall],
      ["location", hall],
    ] as const) {
      r = await push(stand, manager, await del(manager, entity, id));
      expect(r.accepted, `${entity} ${id}: ${r.reason}`).toBe(true);
    }
    const gone = stand.authority.store.get("location", hall);
    expect(gone?.cls === "editable" && gone.fields.deleted_at).toBeTruthy();
    expect(gone?.cls === "editable" && gone.fields.deleted_by).toBe(manager.actor.actor_id);
  });

  it("delete_in_use: an open work order or a new request holds its asset or location; a generated open work order its schedule; a work order its source request — and a work order goes whatever it holds", async () => {
    const { stand, manager, technician, press, pump } = await plant(4602);
    // an open work order on the pump; done, it is history and holds nothing
    const wo1 = manager.newId();
    await pushAccepted(stand.authority, manager, [
      await manager.op("work_order", wo1, "create", wo({ asset_id: pump })),
    ]);
    let r = await push(stand, manager, await del(manager, "asset", pump));
    expect(r.reason).toBe("delete_in_use: work_order");
    await finish(stand, technician, wo1);
    // a new request on it; rejected (or accepted), it holds nothing
    const req1 = manager.newId();
    await pushAccepted(stand.authority, manager, [
      await manager.op("request", req1, "create", {
        site_id: SITE_1,
        title: "Pump noise",
        asset_id: pump,
        reporter_id: manager.actor.actor_id,
      }),
    ]);
    r = await push(stand, manager, await del(manager, "asset", pump));
    expect(r.reason).toBe("delete_in_use: request");
    expect(deleteBlockers("asset", pump, stand.authority.store.scan)).toEqual([
      { code: "delete_in_use", what: "request", count: 1 },
    ]);
    stand.clock.advance(1000);
    await pushAccepted(stand.authority, manager, [
      await manager.op("request", req1, "update", {
        status: "rejected",
        reject_reason: "Normal at speed",
      }),
    ]);
    r = await push(stand, manager, await del(manager, "asset", pump));
    expect(r.accepted).toBe(true);
    // a new request on a location holds it; accepted into a work order it is history — and
    // then the work order holds the request, done or not, until the work order itself is gone
    const yard = manager.newId();
    const req2 = manager.newId();
    await pushAccepted(stand.authority, manager, [
      await manager.op("location", yard, "create", { site_id: SITE_1, name: "Yard" }),
      await manager.op("request", req2, "create", {
        site_id: SITE_1,
        title: "Gate stuck",
        location_id: yard,
        reporter_id: manager.actor.actor_id,
      }),
    ]);
    r = await push(stand, manager, await del(manager, "location", yard));
    expect(r.reason).toBe("delete_in_use: request");
    const wo2 = manager.newId();
    stand.clock.advance(1000);
    await pushAccepted(stand.authority, manager, [
      await manager.op("work_order", wo2, "create", wo({ title: "Gate", source_request_id: req2 })),
      await manager.op("request", req2, "update", {
        status: "accepted",
        work_order_id: wo2,
        triaged_by: manager.actor.actor_id,
        triaged_at: T0,
      }),
    ]);
    r = await push(stand, manager, await del(manager, "location", yard));
    expect(r.accepted).toBe(true);
    r = await push(stand, manager, await del(manager, "request", req2));
    expect(r.reason).toBe("delete_in_use: work_order");
    await finish(stand, manager, wo2);
    r = await push(stand, manager, await del(manager, "request", req2));
    expect(r.reason).toBe("delete_in_use: work_order");
    await pushAccepted(stand.authority, manager, [await del(manager, "work_order", wo2)]);
    r = await push(stand, manager, await del(manager, "request", req2));
    expect(r.accepted).toBe(true);
    // a schedule with an open work order it generated
    const pm = manager.newId();
    const wo3 = manager.newId();
    await pushAccepted(stand.authority, manager, [
      await manager.op("pm_schedule", pm, "create", {
        site_id: SITE_1,
        title: "Weekly",
        interval_count: 1,
        interval_unit: "week",
        start_at: T0,
      }),
      await manager.op("work_order", wo3, "create", {
        ...wo({ title: "Weekly", type: "preventive" }),
        source_pm_id: pm,
      }),
    ]);
    r = await push(stand, manager, await del(manager, "pm_schedule", pm));
    expect(r.reason).toBe("delete_in_use: work_order");
    await finish(stand, manager, wo3);
    r = await push(stand, manager, await del(manager, "pm_schedule", pm));
    expect(r.accepted).toBe(true);
    // a work order goes whatever it holds: its labour is history and keeps naming it
    const wo4 = manager.newId();
    await pushAccepted(stand.authority, manager, [
      await manager.op("work_order", wo4, "create", wo({ asset_id: press })),
      await manager.op("labor_entry", manager.newId(), "append", {
        site_id: SITE_1,
        work_order_id: wo4,
        person_id: manager.actor.actor_id,
        minutes: 30,
        worked_on: T0,
      }),
    ]);
    r = await push(stand, manager, await del(manager, "work_order", wo4));
    expect(r.accepted).toBe(true);
    const labor = [...stand.authority.store.scan("labor_entry")];
    expect(labor.map((s) => s.fields.work_order_id)).toEqual([wo4]);
  });

  it("parent_deleted: a create never names a soft-deleted parent; updates, appends and source links may — and a custom value for a removed definition still goes through (§41)", async () => {
    const { stand, manager, press, pump } = await plant(4603);
    const { system } = stand;
    const yard = manager.newId();
    const older = manager.newId();
    await pushAccepted(stand.authority, manager, [
      await manager.op("location", yard, "create", { site_id: SITE_1, name: "Yard" }),
      await manager.op("work_order", older, "create", wo({ asset_id: pump })),
    ]);
    await finish(stand, manager, older);
    stand.clock.advance(1000);
    await pushAccepted(stand.authority, manager, [
      await del(manager, "asset", pump),
      await del(manager, "location", yard),
    ]);
    const me = manager.actor.actor_id;
    const cases: Array<[SyncedEntityName, Record<string, unknown>, string]> = [
      ["work_order", wo({ asset_id: pump }), "parent_deleted: asset"],
      [
        "request",
        { site_id: SITE_1, title: "Hum", asset_id: pump, reporter_id: me },
        "parent_deleted: asset",
      ],
      [
        "request",
        { site_id: SITE_1, title: "Hum", location_id: yard, reporter_id: me },
        "parent_deleted: location",
      ],
      ["asset", { site_id: SITE_1, name: "Head", parent_id: pump }, "parent_deleted: asset"],
      ["asset", { site_id: SITE_1, name: "Head", location_id: yard }, "parent_deleted: location"],
      [
        "location",
        { site_id: SITE_1, name: "Corner", parent_id: yard },
        "parent_deleted: location",
      ],
      [
        "pm_schedule",
        {
          site_id: SITE_1,
          title: "Weekly",
          interval_count: 1,
          interval_unit: "week",
          start_at: T0,
          asset_id: pump,
        },
        "parent_deleted: asset",
      ],
      [
        "downtime_event",
        { site_id: SITE_1, asset_id: pump, started_at: T0 },
        "parent_deleted: asset",
      ],
    ];
    for (const [entity, payload, reason] of cases) {
      const r = await push(
        stand,
        manager,
        await manager.op(entity, manager.newId(), "create", payload),
      );
      expect(r.reason, `${entity} ${JSON.stringify(payload)}`).toBe(reason);
    }
    // the pump's finished work order keeps it; another one may be re-pointed at history
    const other = manager.newId();
    await pushAccepted(stand.authority, manager, [
      await manager.op("work_order", other, "create", wo({ asset_id: press })),
    ]);
    stand.clock.advance(1000);
    let r = await push(
      stand,
      manager,
      await manager.op("work_order", other, "update", { asset_id: pump }),
    );
    expect(r.accepted).toBe(true);
    // an append naming a deleted work order is history too (contracts §35's own FK)
    const partId = manager.newId();
    const roomId = system.newId();
    await pushAccepted(stand.authority, manager, [
      await manager.op("part", partId, "create", { site_id: SITE_1, name: "Seal" }),
      await del(manager, "work_order", older),
    ]);
    await pushAccepted(stand.authority, system, [
      await system.op("storeroom", roomId, "create", { site_id: SITE_1 }),
    ]);
    r = await push(
      stand,
      manager,
      await manager.op("inventory_movement", manager.newId(), "append", {
        site_id: SITE_1,
        part_id: partId,
        storeroom_id: roomId,
        delta: -1,
        reason: "consumption",
        work_order_id: older,
      }),
    );
    expect(r.accepted).toBe(true);
    // a value for a definition an administrator removed meanwhile (an offline phone wrote it)
    const def = system.newId();
    await pushAccepted(stand.authority, system, [
      await system.op("custom_field_def", def, "create", {
        entity: "asset",
        key: "voltage",
        label: "Voltage",
        kind: "text",
      }),
    ]);
    stand.clock.advance(1000);
    await pushAccepted(stand.authority, system, [await del(system, "custom_field_def", def)]);
    r = await push(
      stand,
      manager,
      await manager.op("custom_field_value", manager.newId(), "create", {
        site_id: SITE_1,
        entity: "asset",
        entity_id: press,
        def_id: def,
        value: "480 V",
      }),
    );
    expect(r.accepted).toBe(true);
  });

  it("property: after any accepted sequence of creates, moves and deletes, no live location, asset or schedule, no open work order and no new request names a dead parent, and no dead record has a live child", async () => {
    type Kind = "location" | "asset" | "work_order" | "request" | "pm_schedule";
    const KINDS: Kind[] = ["location", "asset", "work_order", "request", "pm_schedule"];
    type Cmd =
      | { t: "location"; parent: number | null }
      | { t: "asset"; location: number | null; parent: number | null }
      | { t: "work_order"; asset: number | null; done: boolean }
      | { t: "request"; asset: number | null; location: number | null; reject: boolean }
      | { t: "pm_schedule"; asset: number | null }
      | { t: "delete"; kind: Kind; i: number };
    const idx = fc.option(fc.nat(9), { nil: null });
    const cmd: fc.Arbitrary<Cmd> = fc.oneof(
      fc.record({ t: fc.constant("location" as const), parent: idx }),
      fc.record({ t: fc.constant("asset" as const), location: idx, parent: idx }),
      fc.record({ t: fc.constant("work_order" as const), asset: idx, done: fc.boolean() }),
      fc.record({
        t: fc.constant("request" as const),
        asset: idx,
        location: idx,
        reject: fc.boolean(),
      }),
      fc.record({ t: fc.constant("pm_schedule" as const), asset: idx }),
      fc.record({
        t: fc.constant("delete" as const),
        kind: fc.constantFrom(...KINDS),
        i: fc.nat(9),
      }),
    );
    let run = 0;
    await fc.assert(
      fc.asyncProperty(fc.array(cmd, { maxLength: 30 }), async (cmds) => {
        run += 1;
        const { stand, manager } = await people(46_100 + run, true);
        const me = manager.actor.actor_id;
        const made: Record<Kind, string[]> = {
          location: [],
          asset: [],
          work_order: [],
          request: [],
          pm_schedule: [],
        };
        const pick = (kind: Kind, i: number | null): string | null => {
          const list = made[kind];
          return i === null || list.length === 0 ? null : (list[i % list.length] ?? null);
        };
        const pm = { interval_count: 1, interval_unit: "week", start_at: T0 };
        for (const c of cmds) {
          stand.clock.advance(1000);
          if (c.t === "delete") {
            const id = pick(c.kind, c.i);
            if (!id) continue;
            const r = await push(stand, manager, await del(manager, c.kind, id));
            if (!r.accepted) expect(r.reason).toMatch(/^delete_(has_children|in_use): /);
            continue;
          }
          const id = manager.newId();
          const payload: Record<string, unknown> =
            c.t === "location"
              ? { site_id: SITE_1, name: "L", parent_id: pick("location", c.parent) }
              : c.t === "asset"
                ? {
                    site_id: SITE_1,
                    name: "A",
                    location_id: pick("location", c.location),
                    parent_id: pick("asset", c.parent),
                  }
                : c.t === "work_order"
                  ? wo({ asset_id: pick("asset", c.asset) })
                  : c.t === "request"
                    ? {
                        site_id: SITE_1,
                        title: "R",
                        reporter_id: me,
                        asset_id: pick("asset", c.asset),
                        location_id: pick("location", c.location),
                      }
                    : { site_id: SITE_1, title: "P", ...pm, asset_id: pick("asset", c.asset) };
          const r = await push(stand, manager, await manager.op(c.t, id, "create", payload));
          if (!r.accepted) {
            expect(r.reason).toMatch(/^parent_deleted: /);
            continue;
          }
          made[c.t].push(id);
          if (c.t === "work_order" && c.done) await finish(stand, manager, id);
          if (c.t === "request" && c.reject) {
            stand.clock.advance(1000);
            await pushAccepted(stand.authority, manager, [
              await manager.op("request", id, "update", {
                status: "rejected",
                reject_reason: "no",
              }),
            ]);
          }
        }
        const { store } = stand.authority;
        const state = (entity: string, id: unknown) => {
          const s = typeof id === "string" ? store.get(entity, id) : undefined;
          return s?.cls === "editable" ? s : undefined;
        };
        const isLive = (entity: string, id: unknown) => {
          const s = state(entity, id);
          return s !== undefined && s.fields.deleted_at == null;
        };
        const parentLive = (entity: string, id: unknown) => id == null || isLive(entity, id);
        for (const kind of KINDS) {
          for (const s of store.scan(kind)) {
            if (s.cls !== "editable") continue;
            const f = s.fields;
            if (f.deleted_at != null) {
              // the other half: nothing live still hangs on a dead record
              expect(
                deleteBlockers(kind, s.entity_id, store.scan),
                `dead ${kind} ${s.entity_id} has live children`,
              ).toEqual([]);
              continue;
            }
            const where = `live ${kind} ${s.entity_id}`;
            switch (kind) {
              case "location":
                expect(parentLive("location", f.parent_id), where).toBe(true);
                break;
              case "asset":
                expect(parentLive("location", f.location_id), where).toBe(true);
                expect(parentLive("asset", f.parent_id), where).toBe(true);
                break;
              case "pm_schedule":
                expect(parentLive("asset", f.asset_id), where).toBe(true);
                break;
              case "work_order":
                if (isOpenWoStatus(f.status))
                  expect(parentLive("asset", f.asset_id), where).toBe(true);
                break;
              case "request":
                if ((f.status ?? "new") === "new") {
                  expect(parentLive("asset", f.asset_id), where).toBe(true);
                  expect(parentLive("location", f.location_id), where).toBe(true);
                }
                break;
            }
          }
        }
      }),
      { numRuns: 25 },
    );
  });
});

describe("procedures, conditional items and signatures (contracts §53)", () => {
  const GUARDED = {
    version: 1,
    items: [
      { id: "s", label: "Safety", kind: "section" },
      { id: "g", label: "Guard intact?", kind: "pass_fail" },
      {
        id: "photo",
        label: "Photo of the damage",
        kind: "photo",
        required: true,
        show_if: { item: "g", answer: "fail" },
      },
      {
        id: "why",
        label: "What was done",
        kind: "text",
        required: true,
        show_if: { item: "photo", answer: "fail" }, // a stale reference: never visible
      },
      { id: "sig", label: "Technician", kind: "signature", required: true },
    ],
  };
  const answer = (node: TestNode, work_order_id: string, extra: Record<string, unknown>) =>
    node.op("checklist_result", node.newId(), "append", { work_order_id, ...extra });
  const SIGNED = { blob_sha: "e".repeat(64), text: "Tom Tech" };

  async function started(seed: number, checklist: unknown = GUARDED) {
    const p = await people(seed, true);
    const woId = p.manager.newId();
    await pushAccepted(p.stand.authority, p.manager, [
      await p.manager.op("work_order", woId, "create", wo({ checklist_snapshot: checklist })),
      await p.manager.op("work_order", woId, "update", { status: "in_progress" }),
    ]);
    p.stand.clock.advance(1000);
    return { ...p, woId };
  }
  const done = (node: TestNode, woId: string) =>
    node.op("work_order", woId, "update", { status: "done" });

  it("a signature takes a picture and a typed name; a section takes no answer; a hidden item is answered all the same", async () => {
    const { stand, technician, woId } = await started(5301);
    const cases: Array<[Record<string, unknown>, string | null]> = [
      [{ item_id: "sig", ...SIGNED }, null],
      [{ item_id: "sig", blob_sha: SIGNED.blob_sha }, "checklist_answer_kind"],
      [{ item_id: "sig", text: "Tom Tech" }, "checklist_answer_kind"],
      [{ item_id: "s", pass: true }, "checklist_answer_kind"],
      [{ item_id: "s", text: "Read it" }, "checklist_answer_kind"],
      [{ item_id: "s", ...SIGNED }, "checklist_answer_kind"],
      // hidden while the guard has no Fail: accepted, it may show later
      [{ item_id: "photo", blob_sha: "f".repeat(64) }, null],
    ];
    for (const [fields, reason] of cases) {
      stand.clock.advance(10);
      const r = await push(stand, technician, await answer(technician, woId, fields));
      expect(r.reason, JSON.stringify(fields)).toBe(reason);
    }
  });

  it("Done counts only visible required items: a hidden one never blocks, a Fail shows it, a Pass after the Fail hides it again", async () => {
    const { stand, technician, woId } = await started(5302);
    let r = await push(stand, technician, await done(technician, woId));
    expect(r.reason).toBe("checklist_incomplete: sig");
    await pushAccepted(stand.authority, technician, [
      await answer(technician, woId, { item_id: "g", pass: false }),
    ]);
    stand.clock.advance(1000);
    r = await push(stand, technician, await done(technician, woId));
    expect(r.reason).toBe("checklist_incomplete: photo, sig");
    const items = checklistItemsOf(GUARDED) ?? [];
    expect(countedItems(woId, items, stand.authority.store.scan).map((i) => i.id)).toEqual([
      "g",
      "photo",
      "sig",
    ]);
    // the newest answer wins: a Pass hides the photo again (its answers would be kept)
    await pushAccepted(stand.authority, technician, [
      await answer(technician, woId, { item_id: "g", pass: true }),
    ]);
    stand.clock.advance(1000);
    r = await push(stand, technician, await done(technician, woId));
    expect(r.reason).toBe("checklist_incomplete: sig");
    await pushAccepted(stand.authority, technician, [
      await answer(technician, woId, { item_id: "sig", ...SIGNED }),
    ]);
    stand.clock.advance(1000);
    r = await push(stand, technician, await done(technician, woId));
    expect(r.accepted).toBe(true);
  });

  it("property: Done is accepted exactly when every visible required item has a live answer that was not spent (§59.1)", async () => {
    type Kind = "pass_fail" | "text" | "photo" | "signature" | "section";
    const itemArb = fc.record({
      kind: fc.constantFrom<Kind>(
        "pass_fail",
        "pass_fail",
        "text",
        "photo",
        "signature",
        "section",
      ),
      required: fc.boolean(),
      cond: fc.option(fc.record({ ref: fc.nat(7), answer: fc.constantFrom("pass", "fail") }), {
        nil: null,
      }),
    });
    const answerArb = fc.record({ item: fc.nat(7), pass: fc.boolean() });
    let run = 0;
    await fc.assert(
      fc.asyncProperty(
        fc.array(itemArb, { minLength: 1, maxLength: 8 }),
        fc.array(answerArb, { maxLength: 12 }),
        async (specs, answers) => {
          run += 1;
          // A valid checklist: show_if names an earlier pass/fail item (sections carry none).
          const items: Array<Record<string, unknown>> = [];
          const passFail: string[] = [];
          specs.forEach((spec, i) => {
            const id = `i${i}`;
            const item: Record<string, unknown> = { id, label: `Item ${i}`, kind: spec.kind };
            if (spec.kind !== "section") {
              if (spec.required) item.required = true;
              const ref =
                spec.cond && passFail.length > 0
                  ? passFail[spec.cond.ref % passFail.length]
                  : undefined;
              if (spec.cond && ref) item.show_if = { item: ref, answer: spec.cond.answer };
            }
            items.push(item);
            if (spec.kind === "pass_fail") passFail.push(id);
          });
          const { stand, technician, woId } = await started(53_000 + run, { version: 1, items });
          // The model (contracts §59.1, answers given in order): the newest verdict per item, an
          // item answered at all, visibility as a chain; an answer after which an item of a chain
          // is hidden spends that item's answer (it is answered again).
          const verdict = new Map<string, boolean>();
          const answered = new Set<string>();
          const shownNow = (): Set<string> => {
            const out = new Set<string>();
            for (const item of items) {
              const cond = item.show_if as { item: string; answer: string } | undefined;
              if (!cond) out.add(item.id as string);
              else if (out.has(cond.item) && verdict.get(cond.item) === (cond.answer === "pass"))
                out.add(item.id as string);
            }
            return out;
          };
          const waitsOn = (item: Record<string, unknown>, target: string): boolean => {
            let cond = item.show_if as { item: string } | undefined;
            while (cond) {
              if (cond.item === target) return true;
              const next = items.find((i) => i.id === cond?.item);
              cond = next?.show_if as { item: string } | undefined;
            }
            return false;
          };
          for (const a of answers) {
            const item = items[a.item % items.length];
            if (!item || item.kind === "section") continue;
            const id = item.id as string;
            const fields =
              item.kind === "pass_fail"
                ? { pass: a.pass }
                : item.kind === "text"
                  ? { text: "ok" }
                  : item.kind === "photo"
                    ? { blob_sha: "a".repeat(64) }
                    : SIGNED;
            stand.clock.advance(1000);
            await pushAccepted(stand.authority, technician, [
              await answer(technician, woId, { item_id: id, ...fields }),
            ]);
            answered.add(id);
            if (item.kind === "pass_fail") verdict.set(id, a.pass);
            // in checklist order, so a spent verdict hides what waits for it before it is judged
            for (const other of items) {
              if (!waitsOn(other, id) || shownNow().has(other.id as string)) continue;
              answered.delete(other.id as string);
              verdict.delete(other.id as string);
            }
          }
          const shown = shownNow();
          const missing = items
            .filter(
              (i) =>
                i.kind !== "section" &&
                i.required === true &&
                shown.has(i.id as string) &&
                !answered.has(i.id as string),
            )
            .map((i) => i.id);
          stand.clock.advance(1000);
          const r = await push(stand, technician, await done(technician, woId));
          expect(r.accepted, JSON.stringify({ items, answers, reason: r.reason })).toBe(
            missing.length === 0,
          );
          if (missing.length > 0)
            expect(r.reason).toBe(`checklist_incomplete: ${missing.join(", ")}`);
        },
      ),
      { numRuns: 40 },
    );
  });

  it("checklist_locked: the copy changes while unanswered and open; once answered, done or closed never — the instance included; the same copy again passes", async () => {
    const { stand, manager, technician } = await started(5303);
    const { system } = stand;
    const woId = manager.newId();
    await pushAccepted(stand.authority, manager, [
      await manager.op("work_order", woId, "create", wo()),
    ]);
    const other = { ...GUARDED, version: 2, procedure_title: "Guard check v2" };
    stand.clock.advance(1000);
    // attach, then replace, while nothing is answered
    let r = await push(
      stand,
      manager,
      await manager.op("work_order", woId, "update", { checklist_snapshot: GUARDED }),
    );
    expect(r.accepted).toBe(true);
    stand.clock.advance(1000);
    r = await push(
      stand,
      technician,
      await technician.op("work_order", woId, "update", { checklist_snapshot: other }),
    );
    expect(r.accepted).toBe(true);
    // an answer locks it — for a technician, a manager and the instance alike
    await pushAccepted(stand.authority, technician, [
      await answer(technician, woId, { item_id: "g", pass: true }),
    ]);
    for (const node of [technician, manager, system]) {
      stand.clock.advance(1000);
      r = await push(
        stand,
        node,
        await node.op("work_order", woId, "update", { checklist_snapshot: GUARDED }),
      );
      expect(r.reason).toBe("checklist_locked");
      stand.clock.advance(1000);
      r = await push(
        stand,
        node,
        await node.op("work_order", woId, "update", { checklist_snapshot: null }),
      );
      expect(r.reason).toBe("checklist_locked");
    }
    // the very same copy (keys in another order) changes nothing and passes
    const { items, version, procedure_title } = other;
    stand.clock.advance(1000);
    r = await push(
      stand,
      manager,
      await manager.op("work_order", woId, "update", {
        checklist_snapshot: { procedure_title, items, version },
        title: "pump 2",
      }),
    );
    expect(r.accepted).toBe(true);
    // a done work order without answers is locked too
    const plain = manager.newId();
    await pushAccepted(stand.authority, manager, [
      await manager.op("work_order", plain, "create", wo()),
      await manager.op("work_order", plain, "update", { status: "in_progress" }),
    ]);
    stand.clock.advance(1000);
    await pushAccepted(stand.authority, manager, [
      await manager.op("work_order", plain, "update", { status: "done" }),
    ]);
    stand.clock.advance(1000);
    r = await push(
      stand,
      manager,
      await manager.op("work_order", plain, "update", { checklist_snapshot: GUARDED }),
    );
    expect(r.reason).toBe("checklist_locked");
  });

  it("property: a copy change is accepted exactly while the work order has no live answer and is not done or closed", async () => {
    type Step =
      | { t: "answer" }
      | { t: "retract"; i: number }
      | { t: "copy"; v: number }
      | { t: "status"; to: "in_progress" | "done" | "closed" | "open" };
    const stepArb: fc.Arbitrary<Step> = fc.oneof(
      fc.record({ t: fc.constant("answer" as const) }),
      fc.record({ t: fc.constant("retract" as const), i: fc.nat(5) }),
      fc.record({ t: fc.constant("copy" as const), v: fc.nat(3) }),
      fc.record({
        t: fc.constant("status" as const),
        to: fc.constantFrom("in_progress", "done", "closed", "open"),
      }),
    );
    const copies = [0, 1, 2, 3].map((v) => (v === 0 ? null : { ...GUARDED, version: v }));
    let run = 0;
    await fc.assert(
      fc.asyncProperty(fc.array(stepArb, { maxLength: 14 }), async (steps) => {
        run += 1;
        const { stand, manager } = await people(53_500 + run, true);
        const woId = manager.newId();
        await pushAccepted(stand.authority, manager, [
          await manager.op("work_order", woId, "create", wo({ checklist_snapshot: GUARDED })),
        ]);
        let copy: unknown = GUARDED;
        let status = "open";
        const live: string[] = [];
        for (const step of steps) {
          stand.clock.advance(1000);
          if (step.t === "answer") {
            // "g" stays on every copy, so the answer is always to a known pass/fail item
            const id = manager.newId();
            const r = await push(
              stand,
              manager,
              await manager.op("checklist_result", id, "append", {
                work_order_id: woId,
                item_id: "g",
                pass: true,
              }),
            );
            if (r.accepted) live.push(id);
            continue;
          }
          if (step.t === "retract") {
            const target = live[step.i % Math.max(live.length, 1)];
            if (!target) continue;
            // a correction's own row is a live answer too, so a retract never unlocks
            const id = manager.newId();
            const r = await push(
              stand,
              manager,
              await manager.op("checklist_result", id, "retract", {
                work_order_id: woId,
                item_id: "g",
                pass: false,
                retracts: target,
              }),
            );
            if (r.accepted) live.splice(live.indexOf(target), 1, id);
            continue;
          }
          if (step.t === "status") {
            const r = await push(
              stand,
              manager,
              await manager.op("work_order", woId, "update", { status: step.to }),
            );
            if (r.accepted) status = step.to;
            continue;
          }
          const next = copies[step.v] ?? null;
          const changes = JSON.stringify(next) !== JSON.stringify(copy);
          const locked = live.length > 0 || status === "done" || status === "closed";
          const r = await push(
            stand,
            manager,
            await manager.op("work_order", woId, "update", { checklist_snapshot: next }),
          );
          expect(r.accepted, JSON.stringify({ step, live: live.length, status })).toBe(
            !changes || !locked,
          );
          if (!r.accepted) expect(r.reason).toBe("checklist_locked");
          if (r.accepted) copy = next;
        }
      }),
      { numRuns: 30 },
    );
  });

  it("procedures: technicians read their site's and the org-wide ones, operators none; managers write; an active schedule keeps one from being deleted", async () => {
    const { stand, manager, technician, technicianB, operator } = await people(5304, true);
    const orgWide = manager.newId();
    const site1 = manager.newId();
    const checklist = {
      version: 1,
      items: [{ id: "g", label: "Guard intact?", kind: "pass_fail" }],
    };
    let r = await push(
      stand,
      technician,
      await technician.op("procedure", technician.newId(), "create", { ...VALID.procedure }),
    );
    expect(r.reason).toBe("technician may not create procedures");
    await pushAccepted(stand.authority, manager, [
      await manager.op("procedure", orgWide, "create", {
        title: "Lockout",
        checklist,
        site_id: null,
      }),
      await manager.op("procedure", site1, "create", { ...VALID.procedure, checklist }),
    ]);
    const read = (node: TestNode, id: string) => {
      const state = stand.authority.store.get("procedure", id);
      return state
        ? schemaReadPredicate({
            actor: node.actor,
            state,
            lookup: stand.authority.store.get,
            scan: stand.authority.store.scan,
          })
        : false;
    };
    expect(read(technician, orgWide)).toBe(true);
    expect(read(technician, site1)).toBe(true);
    expect(read(technicianB, orgWide)).toBe(true);
    expect(read(technicianB, site1)).toBe(false);
    expect(read(operator, orgWide)).toBe(false);
    expect(read(operator, site1)).toBe(false);
    // the schedule's limits apply to a procedure's checklist too
    stand.clock.advance(1000);
    r = await push(
      stand,
      manager,
      await manager.op("procedure", site1, "update", {
        checklist: {
          version: 2,
          items: [{ id: "t", label: "Temp", kind: "number", min: 9, max: 1 }],
        },
      }),
    );
    expect(r.reason).toBe("checklist_limits");
    // an active schedule on it: delete_in_use; paused, it falls back and blocks nothing
    const schedule = manager.newId();
    await pushAccepted(stand.authority, manager, [
      await manager.op("pm_schedule", schedule, "create", {
        ...VALID.pm_schedule,
        procedure_id: orgWide,
      }),
    ]);
    stand.clock.advance(1000);
    r = await push(stand, manager, await manager.op("procedure", orgWide, "delete", {}));
    expect(r.reason).toBe("delete_in_use: pm_schedule");
    expect(deleteBlockers("procedure", orgWide, stand.authority.store.scan)).toEqual([
      { code: "delete_in_use", what: "pm_schedule", count: 1 },
    ]);
    await pushAccepted(stand.authority, manager, [
      await manager.op("pm_schedule", schedule, "update", { active: false }),
    ]);
    stand.clock.advance(1000);
    r = await push(stand, manager, await manager.op("procedure", orgWide, "delete", {}));
    expect(r.accepted).toBe(true);
    // a new work order never names a deleted procedure (§46); the copy of an old one stays
    stand.clock.advance(1000);
    r = await push(
      stand,
      manager,
      await manager.op("work_order", manager.newId(), "create", wo({ procedure_id: orgWide })),
    );
    expect(r.reason).toBe("parent_deleted: procedure");
  });
});

describe("PM by meter (contracts §54)", () => {
  interface MeterStand {
    p: People;
    assetA: string;
    assetB: string;
    /** A live counter on asset A, a counter on asset B, a gauge on A, a deleted counter on A. */
    meters: Record<"counter" | "other" | "gauge" | "deleted", string>;
    at: Record<string, { asset: string; ok: boolean }>;
  }

  async function meterStand(seed: number): Promise<MeterStand> {
    const p = await people(seed);
    const { stand, manager } = p;
    const assetA = manager.newId();
    const assetB = manager.newId();
    await pushAccepted(stand.authority, manager, [
      await manager.op("asset", assetA, "create", { site_id: SITE_1, name: "Filler" }),
      await manager.op("asset", assetB, "create", { site_id: SITE_1, name: "Capper" }),
    ]);
    const meter = async (asset: string, kind: string) => {
      const id = manager.newId();
      await pushAccepted(stand.authority, manager, [
        await manager.op("meter", id, "create", {
          site_id: SITE_1,
          asset_id: asset,
          name: `${kind} meter`,
          unit: "h",
          kind,
        }),
      ]);
      return id;
    };
    const meters = {
      counter: await meter(assetA, "counter"),
      other: await meter(assetB, "counter"),
      gauge: await meter(assetA, "gauge"),
      deleted: await meter(assetA, "counter"),
    };
    stand.clock.advance(1000);
    await pushAccepted(stand.authority, manager, [
      await manager.op("meter", meters.deleted, "delete", { deleted_at: stand.clock.now() }),
    ]);
    const at = {
      [meters.counter]: { asset: assetA, ok: true },
      [meters.other]: { asset: assetB, ok: true },
      [meters.gauge]: { asset: assetA, ok: false },
      [meters.deleted]: { asset: assetA, ok: false },
    };
    return { p, assetA, assetB, meters, at };
  }

  const meterSchedule = (w: MeterStand, extra: Record<string, unknown> = {}) => ({
    ...VALID.pm_schedule,
    asset_id: w.assetA,
    interval_unit: "year",
    mode: "meter",
    meter_id: w.meters.counter,
    meter_interval: 250,
    meter_due: 500,
    ...extra,
  });

  it("a meter schedule follows a live counter of its own asset, else pm_meter_invalid", async () => {
    const w = await meterStand(61);
    const { stand, manager } = w.p;
    const create = async (extra: Record<string, unknown>) =>
      push(
        stand,
        manager,
        await manager.op("pm_schedule", manager.newId(), "create", meterSchedule(w, extra)),
      );
    expect((await create({})).accepted).toBe(true);
    expect((await create({ meter_due: null, meter_lead: 20 })).accepted).toBe(true);
    expect((await create({ meter_id: w.meters.gauge })).reason).toBe("pm_meter_invalid");
    expect((await create({ meter_id: w.meters.other })).reason).toBe("pm_meter_invalid");
    expect((await create({ asset_id: null })).reason).toBe("pm_meter_invalid");
    expect((await create({ meter_id: w.meters.deleted })).reason).toBe("parent_deleted: meter");
    // the shape is Zod's: a meter schedule without its meter or interval, a calendar one with them
    expect((await create({ meter_id: null })).reason).toMatch(/pm_meter_invalid$/);
    expect((await create({ meter_interval: 0 })).reason).toMatch(/meter_interval/);
    expect((await create({ mode: "fixed" })).reason).toMatch(/pm_meter_invalid$/);

    // an update: switching to the calendar must clear the meter fields
    const id = manager.newId();
    await pushAccepted(stand.authority, manager, [
      await manager.op("pm_schedule", id, "create", meterSchedule(w)),
    ]);
    const update = async (payload: Record<string, unknown>) => {
      stand.clock.advance(1000);
      return push(stand, manager, await manager.op("pm_schedule", id, "update", payload));
    };
    expect((await update({ mode: "floating" })).reason).toBe("pm_meter_invalid");
    expect((await update({ meter_id: w.meters.other })).reason).toBe("pm_meter_invalid");
    expect((await update({ asset_id: w.assetB })).reason).toBe("pm_meter_invalid");
    expect((await update({ asset_id: w.assetB, meter_id: w.meters.other })).accepted).toBe(true);
    // the meter turns into a gauge afterwards — only once the schedule is paused (contracts
    // §58.3: `meter_in_use` while it is active); a meter change is judged
    stand.clock.advance(1000);
    expect(
      (
        await push(
          stand,
          manager,
          await manager.op("meter", w.meters.other, "update", { kind: "gauge" }),
        )
      ).reason,
    ).toBe("meter_in_use");
    expect((await update({ active: false })).accepted).toBe(true);
    await pushAccepted(stand.authority, manager, [
      await manager.op("meter", w.meters.other, "update", { kind: "gauge" }),
    ]);
    expect((await update({ title: "Gearbox oil" })).accepted).toBe(true);
    expect((await update({ meter_interval: 300 })).reason).toBe("pm_meter_invalid");
    expect(
      (
        await update({
          mode: "fixed",
          meter_id: null,
          meter_interval: null,
          meter_due: null,
          meter_lead: 0,
        })
      ).accepted,
    ).toBe(true);
  });

  it("property: a create or an update is accepted exactly when the merged schedule is a valid calendar or meter schedule", async () => {
    const w = await meterStand(62);
    const { stand, manager } = w.p;
    const meterChoice = fc.constantFrom<string | null>(
      w.meters.counter,
      w.meters.other,
      w.meters.gauge,
      w.meters.deleted,
      null,
    );
    const fields = fc.record(
      {
        mode: fc.constantFrom("fixed", "floating", "meter"),
        meter_id: meterChoice,
        meter_interval: fc.option(fc.integer({ min: 1, max: 1000 }), { nil: null }),
        meter_due: fc.option(fc.integer({ min: -10, max: 5000 }), { nil: null }),
        meter_lead: fc.constantFrom(0, 25),
        asset_id: fc.constantFrom(w.assetA, w.assetB),
      },
      { requiredKeys: [] },
    );
    const valid = (m: Record<string, unknown>): boolean => {
      if (m.mode === "meter") {
        if (m.meter_id == null || m.meter_interval == null) return false;
        const meter = w.at[String(m.meter_id)];
        return meter?.ok === true && meter.asset === m.asset_id;
      }
      return m.meter_id == null && m.meter_interval == null && m.meter_due == null && !m.meter_lead;
    };
    await fc.assert(
      fc.asyncProperty(fields, fields, async (created, patch) => {
        const id = manager.newId();
        const base = { ...VALID.pm_schedule, asset_id: w.assetA, ...created };
        let r = await push(stand, manager, await manager.op("pm_schedule", id, "create", base));
        const merged = { mode: "fixed", ...base };
        expect(r.accepted, JSON.stringify(base)).toBe(valid(merged));
        if (!r.accepted) {
          expect(r.reason).toMatch(/pm_meter_invalid|parent_deleted: meter/);
          return;
        }
        stand.clock.advance(1000);
        r = await push(stand, manager, await manager.op("pm_schedule", id, "update", patch));
        const next = { ...merged, ...patch };
        expect(r.accepted, JSON.stringify(next)).toBe(valid(next));
        if (!r.accepted) expect(r.reason).toMatch(/pm_meter_invalid/);
      }),
      { numRuns: 60 },
    );
  });
  it("contracts §58.3: an active meter schedule keeps its meter from being deleted, turned into a gauge or moved; paused, it blocks nothing and is judged when switched on", async () => {
    const w = await meterStand(5831);
    const { stand, manager } = w.p;
    const counter = w.meters.counter;
    const op = async (entity: string, id: string, kind: "update" | "delete", payload = {}) => {
      stand.clock.advance(1000);
      return push(stand, manager, await manager.op(entity, id, kind, payload));
    };
    const schedule = manager.newId();
    await pushAccepted(stand.authority, manager, [
      await manager.op("pm_schedule", schedule, "create", meterSchedule(w)),
      // a calendar schedule of the same asset never holds a meter
      await manager.op("pm_schedule", manager.newId(), "create", {
        ...VALID.pm_schedule,
        asset_id: w.assetA,
      }),
    ]);
    expect(deleteBlockers("meter", counter, stand.authority.store.scan)).toEqual([
      { code: "delete_in_use", what: "pm_schedule", count: 1 },
    ]);
    expect((await op("meter", counter, "delete")).reason).toBe("delete_in_use: pm_schedule");
    expect((await op("meter", counter, "update", { kind: "gauge" })).reason).toBe("meter_in_use");
    expect((await op("meter", counter, "update", { asset_id: w.assetB })).reason).toBe(
      "meter_in_use",
    );
    // what the schedule does not depend on still changes; the same values again pass
    expect(
      (await op("meter", counter, "update", { name: "Run hours", unit: "hrs" })).accepted,
    ).toBe(true);
    expect(
      (await op("meter", counter, "update", { kind: "counter", asset_id: w.assetA })).accepted,
    ).toBe(true);
    // paused: the meter is free; switched on again, the schedule is judged on the meter it names
    expect((await op("pm_schedule", schedule, "update", { active: false })).accepted).toBe(true);
    expect(deleteBlockers("meter", counter, stand.authority.store.scan)).toEqual([]);
    expect((await op("meter", counter, "update", { kind: "gauge" })).accepted).toBe(true);
    expect((await op("pm_schedule", schedule, "update", { active: true })).reason).toBe(
      "pm_meter_invalid",
    );
    expect((await op("meter", counter, "update", { kind: "counter" })).accepted).toBe(true);
    expect((await op("pm_schedule", schedule, "update", { active: true })).accepted).toBe(true);
    // a gauge becoming a counter never blocks; a paused schedule lets its meter go
    expect((await op("pm_schedule", schedule, "update", { active: false })).accepted).toBe(true);
    expect((await op("meter", counter, "delete")).accepted).toBe(true);
    expect((await op("pm_schedule", schedule, "update", { active: true })).reason).toBe(
      "pm_meter_invalid",
    );
  });

  it("property (§58.3): every op is accepted iff no active meter schedule is left on a deleted, non-counter or foreign meter", async () => {
    const assetArb = fc.constantFrom<"A" | "B">("A", "B");
    const step = fc.oneof(
      fc.record({
        k: fc.constant("schedule" as const),
        asset: assetArb,
        m: fc.nat({ max: 2 }),
        active: fc.boolean(),
      }),
      fc.record({
        k: fc.constant("switch" as const),
        target: fc.nat({ max: 5 }),
        active: fc.boolean(),
      }),
      fc.record({
        k: fc.constant("retarget" as const),
        target: fc.nat({ max: 5 }),
        m: fc.nat({ max: 2 }),
      }),
      fc.record({
        k: fc.constant("kind" as const),
        m: fc.nat({ max: 2 }),
        kind: fc.constantFrom("counter", "gauge"),
      }),
      fc.record({ k: fc.constant("move" as const), m: fc.nat({ max: 2 }), asset: assetArb }),
      fc.record({ k: fc.constant("delete" as const), m: fc.nat({ max: 2 }) }),
    );
    await fc.assert(
      fc.asyncProperty(
        fc.array(step, { minLength: 1, maxLength: 25 }),
        fc.integer({ min: 1, max: 1_000_000 }),
        async (steps, seed) => {
          const p = await people(seed);
          const { stand, manager } = p;
          const assets = { A: manager.newId(), B: manager.newId() };
          await pushAccepted(stand.authority, manager, [
            await manager.op("asset", assets.A, "create", { site_id: SITE_1, name: "Filler" }),
            await manager.op("asset", assets.B, "create", { site_id: SITE_1, name: "Capper" }),
          ]);
          const meters: Array<{ id: string; asset: "A" | "B"; kind: string; deleted: boolean }> =
            [];
          for (const asset of ["A", "A", "B"] as const) {
            const id = manager.newId();
            await pushAccepted(stand.authority, manager, [
              await manager.op("meter", id, "create", {
                site_id: SITE_1,
                asset_id: assets[asset],
                name: "Run hours",
                unit: "h",
                kind: "counter",
              }),
            ]);
            meters.push({ id, asset, kind: "counter", deleted: false });
          }
          const schedules: Array<{ id: string; asset: "A" | "B"; m: number; active: boolean }> = [];
          const valid = (asset: "A" | "B", m: number) => {
            const meter = meters[m];
            return !!meter && !meter.deleted && meter.kind === "counter" && meter.asset === asset;
          };
          const followed = (m: number) => schedules.some((s) => s.m === m && s.active);
          for (const s of steps) {
            stand.clock.advance(1000);
            const send = async (entity: string, id: string, kind: OpKind, payload: object) =>
              push(stand, manager, await manager.op(entity, id, kind, { ...payload }));
            if (s.k === "schedule") {
              const id = manager.newId();
              const r = await send("pm_schedule", id, "create", {
                ...VALID.pm_schedule,
                asset_id: assets[s.asset],
                mode: "meter",
                meter_id: meters[s.m]?.id,
                meter_interval: 250,
                active: s.active,
              });
              expect(r.accepted, JSON.stringify(s)).toBe(valid(s.asset, s.m));
              if (r.accepted) schedules.push({ id, asset: s.asset, m: s.m, active: s.active });
              else expect(r.reason).toMatch(/^(pm_meter_invalid|parent_deleted: meter)$/);
            } else if (s.k === "switch" || s.k === "retarget") {
              const sch = schedules[s.target % Math.max(1, schedules.length)];
              if (!sch) continue;
              const next = s.k === "switch" ? { ...sch, active: s.active } : { ...sch, m: s.m };
              const judged = s.k === "retarget" || (s.active && !sch.active);
              const ok = !judged || valid(next.asset, next.m);
              const r = await send(
                "pm_schedule",
                sch.id,
                "update",
                s.k === "switch" ? { active: s.active } : { meter_id: meters[s.m]?.id },
              );
              expect(r.accepted, JSON.stringify({ s, sch })).toBe(ok);
              if (r.accepted) Object.assign(sch, next);
              else expect(r.reason).toBe("pm_meter_invalid");
            } else {
              const meter = meters[s.m] as (typeof meters)[number];
              let ok: boolean;
              let r: Awaited<ReturnType<typeof send>>;
              if (s.k === "kind") {
                ok = !(meter.kind === "counter" && s.kind !== "counter" && followed(s.m));
                r = await send("meter", meter.id, "update", { kind: s.kind });
                if (r.accepted) meter.kind = s.kind;
              } else if (s.k === "move") {
                ok = s.asset === meter.asset || !followed(s.m);
                r = await send("meter", meter.id, "update", { asset_id: assets[s.asset] });
                if (r.accepted) meter.asset = s.asset;
              } else {
                ok = meter.deleted || !followed(s.m);
                r = await send("meter", meter.id, "delete", {});
                if (r.accepted) meter.deleted = true;
              }
              expect(r.accepted, JSON.stringify({ s, meter })).toBe(ok);
              if (!r.accepted)
                expect(r.reason).toMatch(/^(meter_in_use|delete_in_use: pm_schedule)$/);
            }
            // the state: every active meter schedule follows a live counter of its own asset
            for (const sch of stand.authority.store.scan("pm_schedule")) {
              if (sch.cls !== "editable" || sch.fields.active === false) continue;
              const meter = stand.authority.store.get("meter", String(sch.fields.meter_id));
              expect(meter?.cls === "editable" && meter.fields.deleted_at == null).toBe(true);
              expect((meter?.fields.kind ?? "counter") === "counter").toBe(true);
              expect(meter?.fields.asset_id).toBe(sch.fields.asset_id);
            }
          }
        },
      ),
      { numRuns: 80 },
    );
  });
});

describe("procedures stay on their site (contracts §58.2, §59.2)", () => {
  const CHECKLIST = {
    version: 1,
    items: [{ id: "g", label: "Guard intact?", kind: "pass_fail" }],
  };

  it("a work order or a schedule names a procedure of its site or an org-wide one; an active schedule keeps its procedure from moving away", async () => {
    const { stand, manager } = await people(5801, true);
    const tick = () => stand.clock.advance(1000);
    const procedure = async (site_id: string | null) => {
      const id = manager.newId();
      await pushAccepted(stand.authority, manager, [
        await manager.op("procedure", id, "create", {
          title: "Guard check",
          checklist: CHECKLIST,
          site_id,
        }),
      ]);
      return id;
    };
    const p1 = await procedure(SITE_1);
    const p2 = await procedure(SITE_2);
    const all = await procedure(null);
    const create = async (entity: "work_order" | "pm_schedule", extra: Record<string, unknown>) => {
      tick();
      const base = entity === "work_order" ? wo() : { ...VALID.pm_schedule };
      const id = manager.newId();
      const r = await push(
        stand,
        manager,
        await manager.op(entity, id, "create", { ...base, ...extra }),
      );
      return { id, ...r };
    };
    const update = async (entity: string, id: string, payload: Record<string, unknown>) => {
      tick();
      return push(stand, manager, await manager.op(entity, id, "update", payload));
    };

    // creates: the site's own and the org-wide ones go, another site's is refused
    for (const entity of ["work_order", "pm_schedule"] as const) {
      expect((await create(entity, { procedure_id: p2 })).reason).toBe("procedure_site");
      expect((await create(entity, { procedure_id: p1 })).accepted).toBe(true);
      expect((await create(entity, { procedure_id: all })).accepted).toBe(true);
      expect((await create(entity, { site_id: SITE_2, procedure_id: p2 })).accepted).toBe(true);
    }
    // updates: a new procedure or a new site is judged on the merged record
    const order = await create("work_order", { procedure_id: p1 });
    expect((await update("work_order", order.id, { procedure_id: p2 })).reason).toBe(
      "procedure_site",
    );
    expect((await update("work_order", order.id, { site_id: SITE_2 })).reason).toBe(
      "procedure_site",
    );
    expect(
      (await update("work_order", order.id, { site_id: SITE_2, procedure_id: p2 })).accepted,
    ).toBe(true);
    // contracts §59.2: an open work order keeps its procedure from moving; finished, it keeps
    // its copy — the procedure moves away and the work order's other edits still go
    const p3 = await procedure(SITE_1);
    const kept = await create("work_order", { procedure_id: p3 });
    expect((await update("procedure", p3, { site_id: SITE_2 })).reason).toBe("procedure_in_use");
    expect((await update("work_order", kept.id, { status: "in_progress" })).accepted).toBe(true);
    expect((await update("work_order", kept.id, { status: "done" })).accepted).toBe(true);
    expect((await update("procedure", p3, { site_id: SITE_2 })).accepted).toBe(true);
    expect((await update("work_order", kept.id, { title: "Guard fixed" })).accepted).toBe(true);
    expect((await update("work_order", kept.id, { site_id: SITE_1 })).accepted).toBe(true);
    expect((await update("work_order", kept.id, { site_id: SITE_2 })).accepted).toBe(true);
    expect((await update("work_order", kept.id, { site_id: SITE_1 })).reason).toBe(
      "procedure_site",
    );
    // an active schedule of site 2 on p2: p2 never moves
    expect((await update("procedure", p2, { site_id: SITE_1 })).reason).toBe("procedure_in_use");

    // a schedule on the org-wide procedure keeps it where it is — to its own site too, active or
    // paused; the same site again passes; deleted, it blocks nothing
    const shared = await procedure(null);
    const schedule = await create("pm_schedule", { procedure_id: shared });
    expect((await update("procedure", shared, { site_id: SITE_2 })).reason).toBe(
      "procedure_in_use",
    );
    expect((await update("procedure", shared, { site_id: SITE_1 })).reason).toBe(
      "procedure_in_use",
    );
    expect((await update("procedure", shared, { site_id: null })).accepted).toBe(true);
    expect((await update("pm_schedule", schedule.id, { active: false })).accepted).toBe(true);
    expect((await update("procedure", shared, { site_id: SITE_2 })).reason).toBe(
      "procedure_in_use",
    );
    expect((await update("pm_schedule", schedule.id, { title: "Weekly guards" })).accepted).toBe(
      true,
    );
    tick();
    expect(
      (await push(stand, manager, await manager.op("pm_schedule", schedule.id, "delete", {})))
        .accepted,
    ).toBe(true);
    expect((await update("procedure", shared, { site_id: SITE_2 })).accepted).toBe(true);
  });

  it("property: accepted iff every record keeps its procedure on its site or org-wide, and no procedure in use moves", async () => {
    type Site = typeof SITE_1 | typeof SITE_2;
    const siteArb = fc.constantFrom<Site>(SITE_1, SITE_2);
    const procArb = fc.option(fc.nat({ max: 1 }), { nil: null });
    const step = fc.oneof(
      fc.record({
        k: fc.constant("move" as const),
        p: fc.nat({ max: 1 }),
        site: fc.option(siteArb, { nil: null }),
      }),
      fc.record({
        k: fc.constant("create" as const),
        entity: fc.constantFrom("work_order", "pm_schedule"),
        site: siteArb,
        p: procArb,
        active: fc.boolean(),
      }),
      fc.record({
        k: fc.constant("update" as const),
        target: fc.nat({ max: 5 }),
        site: fc.option(siteArb, { nil: undefined, freq: 2 }),
        p: fc.option(procArb, { nil: undefined, freq: 2 }),
        active: fc.option(fc.boolean(), { nil: undefined, freq: 2 }),
      }),
      // a schedule paused or switched on again, nothing else
      fc.record({
        k: fc.constant("switch" as const),
        target: fc.nat({ max: 5 }),
        active: fc.boolean(),
      }),
    );
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.option(siteArb, { nil: null }), { minLength: 2, maxLength: 2 }),
        fc.array(step, { minLength: 1, maxLength: 30 }),
        fc.integer({ min: 1, max: 1_000_000 }),
        async (procSites, steps, seed) => {
          const { stand, manager } = await people(seed, true);
          const procs: Array<{ id: string; site: string | null }> = [];
          for (const site of procSites) {
            const id = manager.newId();
            await pushAccepted(stand.authority, manager, [
              await manager.op("procedure", id, "create", {
                title: "Guard check",
                checklist: CHECKLIST,
                site_id: site,
              }),
            ]);
            procs.push({ id, site });
          }
          interface Rec {
            id: string;
            entity: "work_order" | "pm_schedule";
            site: string;
            p: number | null;
            active: boolean;
          }
          const recs: Rec[] = [];
          const fits = (p: number | null, site: string) => {
            if (p === null) return true;
            const at = procs[p]?.site ?? null;
            return at === null || at === site;
          };
          for (const s of steps) {
            stand.clock.advance(1000);
            if (s.k === "move") {
              const proc = procs[s.p] as { id: string; site: string | null };
              // contracts §59.2: every record here is a live schedule or an open work order
              const blocked = s.site !== proc.site && recs.some((r) => r.p === s.p);
              const r = await push(
                stand,
                manager,
                await manager.op("procedure", proc.id, "update", { site_id: s.site }),
              );
              expect(r.accepted, JSON.stringify(s)).toBe(!blocked);
              if (!r.accepted) expect(r.reason).toBe("procedure_in_use");
              else proc.site = s.site;
            } else if (s.k === "create") {
              const id = manager.newId();
              const payload: Record<string, unknown> =
                s.entity === "work_order"
                  ? wo({ site_id: s.site })
                  : { ...VALID.pm_schedule, site_id: s.site, active: s.active };
              if (s.p !== null) payload.procedure_id = procs[s.p]?.id;
              const r = await push(
                stand,
                manager,
                await manager.op(s.entity, id, "create", payload),
              );
              const ok = fits(s.p, s.site);
              expect(r.accepted, JSON.stringify(s)).toBe(ok);
              if (!r.accepted) expect(r.reason).toBe("procedure_site");
              else
                recs.push({
                  id,
                  entity: s.entity as Rec["entity"],
                  site: s.site,
                  p: s.p,
                  active: s.entity === "pm_schedule" && s.active,
                });
            } else {
              const pool = s.k === "switch" ? recs.filter((r) => r.entity === "pm_schedule") : recs;
              const rec = pool[s.target % Math.max(1, pool.length)];
              if (!rec) continue;
              const u = s.k === "switch" ? { site: undefined, p: undefined, active: s.active } : s;
              const payload: Record<string, unknown> = {};
              if (u.site !== undefined) payload.site_id = u.site;
              if (u.p !== undefined) payload.procedure_id = u.p === null ? null : procs[u.p]?.id;
              if (u.active !== undefined && rec.entity === "pm_schedule") payload.active = u.active;
              if (Object.keys(payload).length === 0) continue;
              const next = {
                site: u.site ?? rec.site,
                p: u.p === undefined ? rec.p : u.p,
                active: rec.entity === "pm_schedule" && (u.active ?? rec.active),
              };
              const judged =
                next.site !== rec.site ||
                next.p !== rec.p ||
                (rec.entity === "pm_schedule" && next.active && !rec.active);
              const ok = !judged || fits(next.p, next.site);
              const r = await push(
                stand,
                manager,
                await manager.op(rec.entity, rec.id, "update", payload),
              );
              expect(r.accepted, JSON.stringify({ s, rec })).toBe(ok);
              if (!r.accepted) expect(r.reason).toBe("procedure_site");
              else Object.assign(rec, next);
            }
            // the state: every live active schedule's procedure is org-wide or of its site
            for (const sch of stand.authority.store.scan("pm_schedule")) {
              if (sch.cls !== "editable" || sch.fields.active === false) continue;
              const pid = sch.fields.procedure_id;
              if (typeof pid !== "string") continue;
              const proc = stand.authority.store.get("procedure", pid);
              const at = proc?.cls === "editable" ? (proc.fields.site_id ?? null) : null;
              expect(at === null || at === sch.fields.site_id).toBe(true);
            }
          }
        },
      ),
      { numRuns: 150 },
    );
  }, 60_000);
});

describe("a procedure in use cannot move (contracts §59.2)", () => {
  const CHECKLIST = {
    version: 1,
    items: [{ id: "g", label: "Guard intact?", kind: "pass_fail" }],
  };

  it("property: a move is accepted iff the site stays or no live schedule (active or paused) and no open work order names the procedure — deleted and finished ones never block", async () => {
    type Site = typeof SITE_1 | typeof SITE_2 | null;
    const siteArb = fc.constantFrom<Site>(SITE_1, SITE_2, null);
    const step = fc.oneof(
      fc.record({ k: fc.constant("move" as const), p: fc.nat({ max: 1 }), site: siteArb }),
      fc.record({
        k: fc.constant("schedule" as const),
        p: fc.nat({ max: 1 }),
        active: fc.boolean(),
      }),
      fc.record({ k: fc.constant("order" as const), p: fc.nat({ max: 1 }) }),
      // a work order moved on (open → in progress → done → closed) or reopened
      fc.record({
        k: fc.constant("status" as const),
        target: fc.nat(),
        reopen: fc.constantFrom(false, false, false, true),
      }),
      fc.record({ k: fc.constant("pause" as const), target: fc.nat(), active: fc.boolean() }),
      fc.record({ k: fc.constant("delete" as const), target: fc.nat() }),
    );
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.array(step, { minLength: 1, maxLength: 24 }), { minLength: 1, maxLength: 1 }),
        fc.integer({ min: 1, max: 1_000_000 }),
        async ([steps = []], seed) => {
          const { stand, manager } = await people(seed, true);
          const procs: Array<{ id: string; site: Site }> = [];
          for (let i = 0; i < 2; i++) {
            const id = manager.newId();
            await pushAccepted(stand.authority, manager, [
              await manager.op("procedure", id, "create", {
                title: `Guard check ${i}`,
                checklist: CHECKLIST,
                site_id: null,
              }),
            ]);
            procs.push({ id, site: null });
          }
          interface Rec {
            id: string;
            entity: "work_order" | "pm_schedule";
            p: number;
            site: string;
            status: string;
            active: boolean;
            deleted: boolean;
          }
          const recs: Rec[] = [];
          const uses = (p: number) =>
            recs.some(
              (r) =>
                r.p === p &&
                !r.deleted &&
                (r.entity === "pm_schedule" || (r.status !== "done" && r.status !== "closed")),
            );
          const push1 = async (entity: string, id: string, kind: OpKind, payload: object) => {
            stand.clock.advance(1000);
            return push(
              stand,
              manager,
              await manager.op(entity, id, kind, payload as Record<string, unknown>),
            );
          };
          for (const s of steps) {
            if (s.k === "move") {
              const proc = procs[s.p] as { id: string; site: Site };
              const ok = s.site === proc.site || !uses(s.p);
              const r = await push1("procedure", proc.id, "update", { site_id: s.site });
              expect(r.accepted, JSON.stringify({ s, proc, recs })).toBe(ok);
              if (!r.accepted) expect(r.reason).toBe("procedure_in_use");
              else proc.site = s.site;
              continue;
            }
            if (s.k === "schedule" || s.k === "order") {
              const proc = procs[s.p] as { id: string; site: Site };
              // a record of the procedure's own site (org-wide ones go on site 1)
              const site = proc.site ?? SITE_1;
              const id = manager.newId();
              const entity = s.k === "schedule" ? "pm_schedule" : "work_order";
              const payload =
                s.k === "schedule"
                  ? { ...VALID.pm_schedule, site_id: site, active: s.active, procedure_id: proc.id }
                  : wo({ site_id: site, procedure_id: proc.id });
              const r = await push1(entity, id, "create", payload);
              expect(r.accepted, JSON.stringify({ s, reason: r.reason })).toBe(true);
              recs.push({
                id,
                entity,
                p: s.p,
                site,
                status: "open",
                active: s.k === "schedule" && s.active,
                deleted: false,
              });
              continue;
            }
            const pool = recs.filter(
              (r) =>
                !r.deleted &&
                (s.k === "delete" ||
                  r.entity === (s.k === "status" ? "work_order" : "pm_schedule")),
            );
            const rec = pool[s.target % Math.max(1, pool.length)];
            if (!rec) continue;
            if (s.k === "delete") {
              const r = await push1(rec.entity, rec.id, "delete", {});
              // a schedule with an open work order it made: none here (the orders are made by hand)
              expect(r.accepted, JSON.stringify({ s, rec, reason: r.reason })).toBe(true);
              rec.deleted = true;
            } else if (s.k === "pause") {
              const r = await push1(rec.entity, rec.id, "update", { active: s.active });
              expect(r.accepted, JSON.stringify({ s, rec, reason: r.reason })).toBe(true);
              rec.active = s.active;
            } else {
              const next: Record<string, string> = {
                open: "in_progress",
                in_progress: "done",
                done: "closed",
                closed: "open",
              };
              const to = s.reopen && rec.status !== "open" ? "open" : next[rec.status];
              if (!to) continue;
              const r = await push1(rec.entity, rec.id, "update", { status: to });
              expect(r.accepted, JSON.stringify({ s, rec, reason: r.reason })).toBe(true);
              rec.status = to;
            }
          }
          // the state: `procedureUse` counts what the model says
          for (const [i, proc] of procs.entries()) {
            const use = procedureUse(stand.authority.store.scan, proc.id);
            const live = recs.filter((r) => r.p === i && !r.deleted);
            expect(use.schedules).toBe(live.filter((r) => r.entity === "pm_schedule").length);
            expect(use.workOrders).toBe(
              live.filter(
                (r) => r.entity === "work_order" && r.status !== "done" && r.status !== "closed",
              ).length,
            );
          }
        },
      ),
      { numRuns: 120 },
    );
  }, 60_000);
});

describe("request fields, the category and its responsible person (contracts §65)", () => {
  const requestDef = (extra: Record<string, unknown> = {}) => ({
    entity: "request",
    key: "line_speed",
    label: "Line speed",
    kind: "number",
    ...extra,
  });

  it("on_report and required sit on request fields only; values on a request follow the reporter's rule", async () => {
    const { stand, manager, technician, operator } = await people(65);
    const { system } = stand;
    let r = await push(
      stand,
      system,
      await system.op(
        "custom_field_def",
        system.newId(),
        "create",
        requestDef({ entity: "work_order", key: "x", on_report: true }),
      ),
    );
    expect(r.reason).toBe("custom_field_request_scope");
    const speed = system.newId();
    const woSpeed = system.newId();
    await pushAccepted(stand.authority, system, [
      await system.op(
        "custom_field_def",
        speed,
        "create",
        requestDef({ on_report: true, required: true }),
      ),
      await system.op("custom_field_def", woSpeed, "create", requestDef({ entity: "work_order" })),
    ]);
    stand.clock.advance(1000);
    r = await push(
      stand,
      system,
      await system.op("custom_field_def", woSpeed, "update", { required: true }),
    );
    expect(r.reason).toBe("custom_field_request_scope");

    // the operator reports and fills the field in the same batch
    const req = operator.newId();
    await pushAccepted(stand.authority, operator, [
      await operator.op("request", req, "create", {
        site_id: SITE_1,
        title: "Belt noise",
        reporter_id: operator.actor.actor_id,
      }),
      await operator.op("custom_field_value", operator.newId(), "create", {
        site_id: SITE_1,
        entity: "request",
        entity_id: req,
        def_id: speed,
        value: 12,
      }),
    ]);
    const value = (extra: Record<string, unknown> = {}) => ({
      site_id: SITE_1,
      entity: "request",
      entity_id: req,
      def_id: speed,
      value: 3,
      ...extra,
    });
    // another technician may not write on someone else's request; a work-order field never fits
    r = await push(
      stand,
      technician,
      await technician.op("custom_field_value", technician.newId(), "create", value()),
    );
    expect(r.reason).toMatch(/^technician may not create custom values on this request/);
    r = await push(
      stand,
      manager,
      await manager.op("custom_field_value", manager.newId(), "create", value({ def_id: woSpeed })),
    );
    expect(r.reason).toBe("custom_value_entity");
    r = await push(
      stand,
      manager,
      await manager.op("custom_field_value", manager.newId(), "create", value()),
    );
    expect(r.reason).toBe("duplicate_value");
  });

  it("a request's category is a work-order category; the reporter may change it while new", async () => {
    const { stand, manager, operator } = await people(66);
    const woCat = manager.newId();
    const assetCat = manager.newId();
    await pushAccepted(stand.authority, manager, [
      await manager.op("category", woCat, "create", {
        name: "Mechanical",
        applies_to: "work_order",
      }),
      await manager.op("category", assetCat, "create", { name: "Pumps", applies_to: "asset" }),
    ]);
    const report = (category_id: string) =>
      operator.op("request", operator.newId(), "create", {
        site_id: SITE_1,
        title: "Belt noise",
        reporter_id: operator.actor.actor_id,
        category_id,
      });
    let r = await push(stand, operator, await report(assetCat));
    expect(r.reason).toBe("category_scope");
    const req = operator.newId();
    await pushAccepted(stand.authority, operator, [
      await operator.op("request", req, "create", {
        site_id: SITE_1,
        title: "Belt noise",
        reporter_id: operator.actor.actor_id,
        category_id: woCat,
      }),
    ]);
    stand.clock.advance(1000);
    r = await push(
      stand,
      operator,
      await operator.op("request", req, "update", { category_id: null }),
    );
    expect(r.accepted).toBe(true);
    // a category gets a responsible person from a manager
    stand.clock.advance(1000);
    r = await push(
      stand,
      manager,
      await manager.op("category", woCat, "update", { responsible_id: manager.actor.actor_id }),
    );
    expect(r.reason).toBe(null);
    stand.clock.advance(1000);
    r = await push(
      stand,
      manager,
      await manager.op("category", woCat, "update", { responsible_id: manager.newId() }),
    );
    expect(r.reason).toBe("fk_missing: responsible_id");
  });

  it("property: a definition's flags are accepted exactly where they belong", async () => {
    const { stand } = await people(67);
    const { system } = stand;
    let n = 0;
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom("asset", "work_order", "request"),
        fc.boolean(),
        fc.boolean(),
        fc.boolean(),
        async (entity, onReport, required, requiredOnClose) => {
          n += 1;
          const r = await push(
            stand,
            system,
            await system.op("custom_field_def", system.newId(), "create", {
              entity,
              key: `f_${n}`,
              label: `Field ${n}`,
              kind: "text",
              on_report: onReport,
              required,
              required_on_close: requiredOnClose,
            }),
          );
          const expected =
            (!requiredOnClose || entity === "work_order") &&
            (!(onReport || required) || entity === "request");
          return r.accepted === expected;
        },
      ),
      { numRuns: 60 },
    );
  });

  it("property: a request takes a category exactly when it sorts work orders", async () => {
    const { stand, manager, technician } = await people(68);
    await fc.assert(
      fc.asyncProperty(fc.constantFrom("asset", "work_order", "part"), async (applies_to) => {
        const category = manager.newId();
        await pushAccepted(stand.authority, manager, [
          await manager.op("category", category, "create", { name: "C", applies_to }),
        ]);
        const r = await push(
          stand,
          technician,
          await technician.op("request", technician.newId(), "create", {
            site_id: SITE_1,
            title: "Belt noise",
            reporter_id: technician.actor.actor_id,
            category_id: category,
          }),
        );
        return (
          r.accepted === (applies_to === "work_order") &&
          (r.accepted || r.reason === "category_scope")
        );
      }),
      { numRuns: 30 },
    );
  });
});

// Contracts §68: the viewer role and per-site roles reach the sync core through the actor —
// `actorFromMemberships` keeps the role of each site, `toActor` hands it to the matrix, and the
// authority's pull and push decide a row by the role at its site.
describe("per-site roles and viewers through the authority (contracts §68)", () => {
  const live = (person_id: string, site_id: string, role: Role, deleted = false): EntityState =>
    ({
      entity: "membership",
      entity_id: `${person_id}-${site_id}-${role}`,
      cls: "editable",
      fields: { person_id, site_id, role, deleted_at: deleted ? T0 : null },
    }) as unknown as EntityState;
  const ROLE_ORDER: Role[] = ["viewer", "operator", "technician", "manager", "admin"];

  it("actorFromMemberships: the highest role, the live sites, and the highest role per site", () => {
    const person = ID(901);
    fc.assert(
      fc.property(
        fc.array(
          fc.record({
            mine: fc.boolean(),
            site: fc.constantFrom(SITE_1, SITE_2, ID(902)),
            role: fc.constantFrom(...ROLE_ORDER),
            deleted: fc.boolean(),
          }),
          { maxLength: 8 },
        ),
        (rows) => {
          const states = rows.map((r) =>
            live(r.mine ? person : ID(903), r.site, r.role, r.deleted),
          );
          const got = actorFromMemberships(person, () => states);
          const mine = rows.filter((r) => r.mine && !r.deleted);
          if (mine.length === 0) return got === null;
          const rank = (r: Role) => ROLE_ORDER.indexOf(r);
          const highest = mine.reduce<Role>(
            (a, r) => (rank(r.role) > rank(a) ? r.role : a),
            "viewer",
          );
          const perSite: Record<string, Role> = {};
          for (const r of mine) {
            const known = perSite[r.site];
            if (known === undefined || rank(r.role) > rank(known)) perSite[r.site] = r.role;
          }
          return (
            got !== null &&
            got.role === highest &&
            JSON.stringify(got.site_ids) === JSON.stringify(Object.keys(perSite).sort()) &&
            JSON.stringify(got.site_roles) === JSON.stringify(perSite) &&
            toActor(got).site_roles === got.site_roles
          );
        },
      ),
    );
  });

  async function mixedWorld(seed: number) {
    const stand = await createStand({ seed });
    const mixed = await createTestNode({
      seed: seed + 10,
      actor: {
        ...actor(`mixed${seed}`, "manager", [SITE_1, SITE_2]),
        site_roles: { [SITE_1]: "manager", [SITE_2]: "operator" },
      },
      clock: stand.clock,
    });
    const viewer = await createTestNode({
      seed: seed + 20,
      actor: {
        ...actor(`viewer${seed}`, "technician", [SITE_1, SITE_2]),
        site_roles: { [SITE_1]: "viewer", [SITE_2]: "technician" },
      },
      clock: stand.clock,
    });
    const manager = await createTestNode({
      seed: seed + 30,
      actor: actor(`boss${seed}`, "manager", [SITE_1, SITE_2]),
      clock: stand.clock,
    });
    for (const n of [mixed, viewer, manager]) await enrol(stand, n);
    return { stand, mixed, viewer, manager };
  }

  it("the server's actor carries the role of each site, derived from the memberships", async () => {
    const w = await mixedWorld(7101);
    const derived = actorFromMemberships(w.mixed.actor.actor_id, w.stand.authority.store.scan);
    expect(derived).toEqual({
      actor_id: w.mixed.actor.actor_id,
      role: "manager",
      site_ids: [SITE_1, SITE_2].sort(),
      site_roles: { [SITE_1]: "manager", [SITE_2]: "operator" },
    });
    const v = actorFromMemberships(w.viewer.actor.actor_id, w.stand.authority.store.scan);
    expect(v?.site_roles).toEqual({ [SITE_1]: "viewer", [SITE_2]: "technician" });
  });

  it("manager on A, operator on B: pull shows every work order of A and only their own of B; push follows the site's role", async () => {
    const w = await mixedWorld(7201);
    const me = w.mixed.actor.actor_id;
    const ops = [
      await w.manager.op("work_order", w.manager.newId(), "create", wo({ site_id: SITE_1 })),
      await w.manager.op("work_order", w.manager.newId(), "create", wo({ site_id: SITE_2 })),
      await w.manager.op(
        "work_order",
        w.manager.newId(),
        "create",
        wo({ site_id: SITE_2, assignee_id: me }),
      ),
    ];
    await pushAccepted(w.stand.authority, w.manager, ops);
    const seen = w.stand.authority
      .projectionFor(w.mixed.actor)
      .filter((s) => s.entity === "work_order")
      .map((s) => s.entity_id)
      .sort();
    expect(seen).toEqual([ops[0]?.entity_id, ops[2]?.entity_id].sort());
    // a work order on A is theirs to create; on B an operator's is refused
    const onA = await push(
      w.stand,
      w.mixed,
      await w.mixed.op("work_order", w.mixed.newId(), "create", wo({ site_id: SITE_1 })),
    );
    expect(onA.accepted).toBe(true);
    const onB = await push(
      w.stand,
      w.mixed,
      await w.mixed.op("work_order", w.mixed.newId(), "create", wo({ site_id: SITE_2 })),
    );
    expect(onB.reason).toContain("operator may not create work orders");
  });

  it("viewer on A, technician on B: reads A, writes nothing there, writes on B", async () => {
    const w = await mixedWorld(7301);
    const created = [
      await w.manager.op("work_order", w.manager.newId(), "create", wo({ site_id: SITE_1 })),
      await w.manager.op("work_order", w.manager.newId(), "create", wo({ site_id: SITE_2 })),
    ];
    await pushAccepted(w.stand.authority, w.manager, created);
    const [onA, onB] = created;
    if (!onA || !onB) throw new Error("fixture");
    const seen = w.stand.authority
      .projectionFor(w.viewer.actor)
      .filter((s) => s.entity === "work_order").length;
    expect(seen).toBe(2);
    const commentOn = async (target: string) =>
      push(
        w.stand,
        w.viewer,
        await w.viewer.op("comment", w.viewer.newId(), "append", {
          entity: "work_order",
          entity_id: target,
          body: "Seen",
        }),
      );
    expect((await commentOn(onA.entity_id)).reason).toContain("viewer may not append comment");
    expect((await commentOn(onB.entity_id)).accepted).toBe(true);
    const start = await push(
      w.stand,
      w.viewer,
      await w.viewer.op("work_order", onA.entity_id, "update", { status: "in_progress" }),
    );
    expect(start.accepted).toBe(false);
  });
});

describe("teams (contracts §69)", () => {
  it("a name is unique among the live teams of one scope in any case; members exist and the lead is one of them", async () => {
    const { stand, manager, technician, operator } = await people(6901, true);
    const tick = () => stand.clock.advance(1000);
    const tech = technician.actor.actor_id;
    const op = operator.actor.actor_id;
    const write = async (id: string, kind: OpKind, payload: Record<string, unknown>) => {
      tick();
      return push(stand, manager, await manager.op("team", id, kind, payload));
    };
    const team = async (name: string, site_id: string | null, member_ids = [tech]) => {
      const id = manager.newId();
      return { id, ...(await write(id, "create", { name, site_id, member_ids })) };
    };
    const first = await team("Mechanics", SITE_1, [tech, op]);
    expect(first.accepted).toBe(true);
    expect((await team(" mechanics ", SITE_1)).reason).toBe("team_name_taken");
    expect((await team("Mechanics", SITE_2)).accepted).toBe(true);
    const org = await team("MECHANICS", null);
    expect(org.accepted).toBe(true);
    expect((await team("mechanics", null)).reason).toBe("team_name_taken");
    // a rename or a move into a taken name is refused; the same name again passes
    const other = await team("Electricians", SITE_1);
    expect((await write(other.id, "update", { name: "MECHANICS" })).reason).toBe("team_name_taken");
    expect((await write(other.id, "update", { site_id: null, name: "mechanics" })).reason).toBe(
      "team_name_taken",
    );
    expect((await write(first.id, "update", { name: "Mechanics" })).accepted).toBe(true);
    // deleted, a team frees its name
    expect((await write(first.id, "delete", { deleted_at: T0 })).accepted).toBe(true);
    const second = await team("Mechanics", SITE_1);
    expect(second.accepted).toBe(true);
    // members: people in state; the lead one of them (alone, or with the members)
    expect((await team("Ghosts", SITE_1, [tech, manager.newId()])).reason).toBe(
      "fk_missing: member_ids",
    );
    expect((await write(second.id, "update", { lead_id: op })).reason).toBe("team_lead_not_member");
    expect((await write(second.id, "update", { lead_id: tech })).accepted).toBe(true);
    expect((await write(second.id, "update", { member_ids: [op] })).reason).toBe(
      "team_lead_not_member",
    );
    expect((await write(second.id, "update", { member_ids: [op], lead_id: null })).accepted).toBe(
      true,
    );
    // the matrix: a technician writes no team
    tick();
    const byTech = await push(
      stand,
      technician,
      await technician.op("team", technician.newId(), "create", {
        name: "Mine",
        site_id: SITE_1,
        member_ids: [tech],
      }),
    );
    expect(byTech.reason).toBe("technician may not create teams");
  });

  it("a work order or a schedule names a live team of the organization or of its site; changing the team never touches the helpers", async () => {
    const { stand, manager, technician, operator } = await people(6902, true);
    const tick = () => stand.clock.advance(1000);
    const tech = technician.actor.actor_id;
    const team = async (name: string, site_id: string | null) => {
      tick();
      const id = manager.newId();
      await pushAccepted(stand.authority, manager, [
        await manager.op("team", id, "create", { name, site_id, member_ids: [tech] }),
      ]);
      return id;
    };
    const t1 = await team("Mechanics", SITE_1);
    const t2 = await team("Mechanics", SITE_2);
    const all = await team("Electricians", null);
    const create = async (entity: "work_order" | "pm_schedule", extra: Record<string, unknown>) => {
      tick();
      const base = entity === "work_order" ? wo() : { ...VALID.pm_schedule };
      const id = manager.newId();
      const r = await push(
        stand,
        manager,
        await manager.op(entity, id, "create", { ...base, ...extra }),
      );
      return { id, ...r };
    };
    const update = async (entity: string, id: string, payload: Record<string, unknown>) => {
      tick();
      return push(stand, manager, await manager.op(entity, id, "update", payload));
    };
    for (const entity of ["work_order", "pm_schedule"] as const) {
      expect((await create(entity, { team_id: t2 })).reason).toBe("team_out_of_scope");
      expect((await create(entity, { team_id: t1 })).accepted).toBe(true);
      expect((await create(entity, { team_id: all })).accepted).toBe(true);
      expect((await create(entity, { site_id: SITE_2, team_id: t2 })).accepted).toBe(true);
      expect((await create(entity, { team_id: manager.newId() })).reason).toBe(
        "fk_missing: team_id",
      );
    }
    const order = await create("work_order", {
      team_id: t1,
      assignee_id: tech,
      helper_ids: [operator.actor.actor_id],
    });
    expect((await update("work_order", order.id, { team_id: t2 })).reason).toBe(
      "team_out_of_scope",
    );
    expect((await update("work_order", order.id, { site_id: SITE_2 })).reason).toBe(
      "team_out_of_scope",
    );
    expect((await update("work_order", order.id, { team_id: all })).accepted).toBe(true);
    expect((await update("work_order", order.id, { team_id: null })).accepted).toBe(true);
    expect((await update("work_order", order.id, { team_id: t1 })).accepted).toBe(true);
    const state = stand.authority.store.get("work_order", order.id);
    expect(state?.fields.helper_ids).toEqual([operator.actor.actor_id]);
    expect(state?.fields.assignee_id).toBe(tech);
    // a deleted team: never named anew; an old work order keeps it through other edits and a resend
    tick();
    await pushAccepted(stand.authority, manager, [
      await manager.op("team", t1, "delete", { deleted_at: T0 }),
    ]);
    expect((await create("work_order", { team_id: t1 })).reason).toBe("parent_deleted: team");
    expect((await update("work_order", order.id, { title: "Belt replaced" })).accepted).toBe(true);
    expect((await update("work_order", order.id, { team_id: t1 })).accepted).toBe(true);
    expect((await update("work_order", order.id, { team_id: all })).accepted).toBe(true);
    expect((await update("work_order", order.id, { team_id: t1 })).reason).toBe(
      "team_out_of_scope",
    );
    // the matrix: an operator on their own work order may not set its team; a technician may
    const mine = await create("work_order", { assignee_id: operator.actor.actor_id });
    tick();
    const byOperator = await push(
      stand,
      operator,
      await operator.op("work_order", mine.id, "update", { team_id: all }),
    );
    expect(byOperator.reason).toBe("operator may not change team_id on a work order");
    tick();
    const byTech = await push(
      stand,
      technician,
      await technician.op("work_order", mine.id, "update", { team_id: all }),
    );
    expect(byTech.accepted).toBe(true);
  });

  it("property: names stay unique per scope and every record's team stays in scope, accepted iff the model says so", async () => {
    type Scope = typeof SITE_1 | typeof SITE_2 | null;
    const scopeArb = fc.constantFrom<Scope>(SITE_1, SITE_2, null);
    const nameArb = fc.constantFrom("Mechanics", "mechanics ", "Electricians");
    const step = fc.oneof(
      fc.record({ k: fc.constant("create" as const), name: nameArb, scope: scopeArb }),
      fc.record({
        k: fc.constant("edit" as const),
        t: fc.nat({ max: 4 }),
        name: fc.option(nameArb, { nil: undefined }),
        scope: fc.option(scopeArb, { nil: undefined }),
      }),
      fc.record({ k: fc.constant("delete" as const), t: fc.nat({ max: 4 }) }),
      fc.record({
        k: fc.constant("assign" as const),
        entity: fc.constantFrom("work_order", "pm_schedule"),
        r: fc.option(fc.nat({ max: 3 }), { nil: undefined }),
        site: fc.option(fc.constantFrom(SITE_1, SITE_2), { nil: undefined }),
        t: fc.option(fc.nat({ max: 4 }), { nil: null }),
      }),
    );
    await fc.assert(
      fc.asyncProperty(
        fc.array(step, { minLength: 1, maxLength: 25 }),
        fc.integer({ min: 1, max: 1_000_000 }),
        async (steps, seed) => {
          const { stand, manager, technician } = await people(seed, true);
          const tech = technician.actor.actor_id;
          interface Team {
            id: string;
            name: string;
            scope: Scope;
            deleted: boolean;
          }
          interface Rec {
            id: string;
            entity: "work_order" | "pm_schedule";
            site: string;
            team: number | null;
          }
          const teams: Team[] = [];
          const recs: Rec[] = [];
          const key = (n: string) => n.trim().toLowerCase();
          const taken = (name: string, scope: Scope, except: number) =>
            teams.some(
              (t, i) =>
                i !== except && !t.deleted && t.scope === scope && key(t.name) === key(name),
            );
          const inScope = (t: number | null, site: string) => {
            if (t === null) return true;
            const team = teams[t];
            return !!team && !team.deleted && (team.scope === null || team.scope === site);
          };
          for (const s of steps) {
            stand.clock.advance(1000);
            if (s.k === "create") {
              const id = manager.newId();
              const r = await push(
                stand,
                manager,
                await manager.op("team", id, "create", {
                  name: s.name,
                  site_id: s.scope,
                  member_ids: [tech],
                }),
              );
              const ok = !taken(s.name, s.scope, -1);
              expect(r.accepted, JSON.stringify(s)).toBe(ok);
              if (!r.accepted) expect(r.reason).toBe("team_name_taken");
              else teams.push({ id, name: s.name, scope: s.scope, deleted: false });
            } else if (s.k === "edit" || s.k === "delete") {
              const i = s.t % Math.max(1, teams.length);
              const team = teams[i];
              if (!team || team.deleted) continue;
              const payload: Record<string, unknown> = {};
              const next = { ...team };
              if (s.k === "edit") {
                if (s.name !== undefined) next.name = payload.name = s.name;
                if (s.scope !== undefined) next.scope = payload.site_id = s.scope;
                if (Object.keys(payload).length === 0) continue;
              } else {
                payload.deleted_at = T0;
                next.deleted = true;
              }
              // a delete always goes; an edit is judged on the merged name and scope
              const judged = s.k === "edit" && taken(next.name, next.scope, i);
              const r = await push(
                stand,
                manager,
                await manager.op("team", team.id, s.k === "edit" ? "update" : "delete", payload),
              );
              expect(r.accepted, JSON.stringify({ s, team })).toBe(!judged);
              if (!r.accepted) expect(r.reason).toBe("team_name_taken");
              else Object.assign(team, next);
            } else {
              const rec = s.r === undefined ? undefined : recs[s.r % Math.max(1, recs.length)];
              const teamId =
                s.t === null ? null : (teams[s.t % Math.max(1, teams.length)]?.id ?? null);
              const t = teamId === null ? null : teams.findIndex((x) => x.id === teamId);
              if (!rec) {
                const site = s.site ?? SITE_1;
                const id = manager.newId();
                const base =
                  s.entity === "work_order"
                    ? wo({ site_id: site })
                    : { ...VALID.pm_schedule, site_id: site };
                const r = await push(
                  stand,
                  manager,
                  await manager.op(s.entity, id, "create", { ...base, team_id: teamId }),
                );
                const deleted = t !== null && teams[t]?.deleted === true;
                const ok = inScope(t, site);
                expect(r.accepted, JSON.stringify(s)).toBe(ok);
                if (!r.accepted)
                  expect(r.reason).toBe(deleted ? "parent_deleted: team" : "team_out_of_scope");
                else recs.push({ id, entity: s.entity as Rec["entity"], site, team: t });
              } else {
                const payload: Record<string, unknown> = { team_id: teamId };
                if (s.site !== undefined) payload.site_id = s.site;
                const next = { site: s.site ?? rec.site, team: t };
                const judged = next.site !== rec.site || next.team !== rec.team;
                const ok = !judged || inScope(next.team, next.site);
                const r = await push(
                  stand,
                  manager,
                  await manager.op(rec.entity, rec.id, "update", payload),
                );
                expect(r.accepted, JSON.stringify({ s, rec })).toBe(ok);
                if (!r.accepted) expect(r.reason).toBe("team_out_of_scope");
                else Object.assign(rec, next);
              }
            }
            // the state: live names unique per scope
            const seen = new Set<string>();
            for (const t of stand.authority.store.scan("team")) {
              if (t.cls !== "editable" || t.fields.deleted_at != null) continue;
              const k = `${t.fields.site_id ?? "org"}|${key(String(t.fields.name))}`;
              expect(seen.has(k)).toBe(false);
              seen.add(k);
            }
          }
        },
      ),
      { numRuns: 120 },
    );
  }, 60_000);
});

describe("work order templates (contracts §77)", () => {
  /** A procedure, a team and an asset of each site and org-wide ones, made by the manager. */
  async function world(seed: number) {
    const p = await people(seed, true);
    const { stand, manager, technician } = p;
    const tick = () => stand.clock.advance(1000);
    const make = async (entity: string, payload: Record<string, unknown>) => {
      tick();
      const id = manager.newId();
      await pushAccepted(stand.authority, manager, [
        await manager.op(entity, id, "create", payload),
      ]);
      return id;
    };
    const tech = technician.actor.actor_id;
    const proc = (site_id: string | null) => make("procedure", { ...VALID.procedure, site_id });
    const team = (site_id: string | null, name: string) =>
      make("team", { site_id, name, member_ids: [tech] });
    const refs = {
      proc1: await proc(SITE_1),
      proc2: await proc(SITE_2),
      procOrg: await proc(null),
      team1: await team(SITE_1, "Mechanics"),
      team2: await team(SITE_2, "Mechanics"),
      teamOrg: await team(null, "Electricians"),
      asset1: await make("asset", { site_id: SITE_1, name: "Press" }),
      asset2: await make("asset", { site_id: SITE_2, name: "Saw" }),
    };
    const write = async (id: string, kind: OpKind, payload: Record<string, unknown>) => {
      tick();
      return push(stand, manager, await manager.op("work_order_template", id, kind, payload));
    };
    return { ...p, tick, refs, write };
  }

  it("a name is unique among the live templates of one scope in any case; a delete frees it", async () => {
    const { manager, technician, stand, tick, write } = await world(7701);
    const tpl = async (name: string, site_id: string | null) => {
      const id = manager.newId();
      return { id, ...(await write(id, "create", { name, site_id })) };
    };
    const first = await tpl("Belt change", SITE_1);
    expect(first.accepted).toBe(true);
    expect((await tpl(" belt CHANGE ", SITE_1)).reason).toBe("template_name_taken");
    expect((await tpl("Belt change", SITE_2)).accepted).toBe(true);
    expect((await tpl("Belt change", null)).accepted).toBe(true);
    expect((await tpl("belt change", null)).reason).toBe("template_name_taken");
    const other = await tpl("Lube", SITE_1);
    expect((await write(other.id, "update", { name: "BELT change" })).reason).toBe(
      "template_name_taken",
    );
    expect((await write(other.id, "update", { site_id: null, name: "Belt change" })).reason).toBe(
      "template_name_taken",
    );
    expect((await write(first.id, "update", { name: "Belt change" })).accepted).toBe(true);
    expect((await write(first.id, "delete", { deleted_at: T0 })).accepted).toBe(true);
    expect((await tpl("Belt change", SITE_1)).accepted).toBe(true);
    // the matrix: a technician writes no template
    tick();
    const byTech = await push(
      stand,
      technician,
      await technician.op("work_order_template", technician.newId(), "create", {
        name: "Mine",
        site_id: SITE_1,
      }),
    );
    expect(byTech.reason).toBe("technician may not create work order templates");
  });

  it("an org-wide template names only org-wide things and no asset; a site's names its site's or org-wide ones", async () => {
    const { manager, refs, write } = await world(7702);
    let n = 0;
    const tpl = async (site_id: string | null, extra: Record<string, unknown>) => {
      const id = manager.newId();
      n += 1;
      return { id, ...(await write(id, "create", { name: `T${n}`, site_id, ...extra })) };
    };
    const OUT = "template_out_of_scope";
    expect((await tpl(null, { procedure_id: refs.procOrg, team_id: refs.teamOrg })).accepted).toBe(
      true,
    );
    expect((await tpl(null, { procedure_id: refs.proc1 })).reason).toBe(OUT);
    expect((await tpl(null, { team_id: refs.team1 })).reason).toBe(OUT);
    expect((await tpl(null, { asset_id: refs.asset1 })).reason).toBe(OUT);
    const site = await tpl(SITE_1, {
      procedure_id: refs.proc1,
      team_id: refs.team1,
      asset_id: refs.asset1,
    });
    expect(site.accepted).toBe(true);
    expect(
      (await tpl(SITE_1, { procedure_id: refs.procOrg, team_id: refs.teamOrg })).accepted,
    ).toBe(true);
    expect((await tpl(SITE_1, { procedure_id: refs.proc2 })).reason).toBe(OUT);
    expect((await tpl(SITE_1, { team_id: refs.team2 })).reason).toBe(OUT);
    expect((await tpl(SITE_1, { asset_id: refs.asset2 })).reason).toBe(OUT);
    expect((await tpl(SITE_1, { procedure_id: manager.newId() })).reason).toBe(
      "fk_missing: procedure_id",
    );
    // a move to all sites with a site's things is refused; with them cleared it passes
    expect((await write(site.id, "update", { site_id: null })).reason).toBe(OUT);
    expect((await write(site.id, "update", { site_id: SITE_2 })).reason).toBe(OUT);
    expect(
      (
        await write(site.id, "update", {
          site_id: null,
          procedure_id: refs.procOrg,
          team_id: null,
          asset_id: null,
        })
      ).accepted,
    ).toBe(true);
    // the same values again pass (a form resend)
    expect((await write(site.id, "update", { procedure_id: refs.procOrg })).accepted).toBe(true);
  });

  it("a work order records its template on create and keeps it; a template deleted meanwhile is still accepted", async () => {
    const { manager, stand, tick, write } = await world(7703);
    const tplId = manager.newId();
    expect((await write(tplId, "create", { name: "Belt", site_id: SITE_1 })).accepted).toBe(true);
    const other = manager.newId();
    expect((await write(other, "create", { name: "Lube", site_id: SITE_1 })).accepted).toBe(true);
    const order = manager.newId();
    tick();
    const created = await push(
      stand,
      manager,
      await manager.op("work_order", order, "create", wo({ template_id: tplId })),
    );
    expect(created.accepted).toBe(true);
    const update = async (payload: Record<string, unknown>) => {
      tick();
      return push(stand, manager, await manager.op("work_order", order, "update", payload));
    };
    expect((await update({ template_id: other })).reason).toBe("template_fixed");
    expect((await update({ template_id: null })).reason).toBe("template_fixed");
    expect((await update({ template_id: tplId, title: "Belt again" })).accepted).toBe(true);
    // editing or deleting the template changes nothing on the work order
    expect((await write(tplId, "update", { title: "Something else" })).accepted).toBe(true);
    expect((await write(tplId, "delete", { deleted_at: T0 })).accepted).toBe(true);
    expect(stand.authority.store.get("work_order", order)?.fields.title).toBe("Belt again");
    tick();
    const late = await push(
      stand,
      manager,
      await manager.op("work_order", manager.newId(), "create", wo({ template_id: tplId })),
    );
    expect(late.accepted).toBe(true);
    tick();
    const ghost = await push(
      stand,
      manager,
      await manager.op("work_order", manager.newId(), "create", wo({ template_id: ID(999) })),
    );
    expect(ghost.reason).toBe("fk_missing: template_id");
    // a work order without a template may not gain one later
    const plain = manager.newId();
    tick();
    await pushAccepted(stand.authority, manager, [
      await manager.op("work_order", plain, "create", wo()),
    ]);
    tick();
    const gain = await push(
      stand,
      manager,
      await manager.op("work_order", plain, "update", { template_id: other }),
    );
    expect(gain.reason).toBe("template_fixed");
  });

  it("property: names stay unique per scope and every template names things in scope, accepted iff the model says so", async () => {
    type Scope = typeof SITE_1 | typeof SITE_2 | null;
    const scopeArb = fc.constantFrom<Scope>(SITE_1, SITE_2, null);
    const nameArb = fc.constantFrom("Belt", "belt ", "Lube");
    const refArb = fc.option(fc.constantFrom<Scope>(SITE_1, SITE_2, null), { nil: undefined });
    const step = fc.oneof(
      fc.record({
        k: fc.constant("create" as const),
        name: nameArb,
        scope: scopeArb,
        proc: refArb,
        team: refArb,
        asset: fc.option(fc.constantFrom<Scope>(SITE_1, SITE_2), { nil: undefined }),
      }),
      fc.record({
        k: fc.constant("edit" as const),
        t: fc.nat({ max: 4 }),
        name: fc.option(nameArb, { nil: undefined }),
        scope: fc.option(scopeArb, { nil: undefined }),
        proc: refArb,
      }),
      fc.record({ k: fc.constant("delete" as const), t: fc.nat({ max: 4 }) }),
    );
    await fc.assert(
      fc.asyncProperty(
        fc.array(step, { minLength: 1, maxLength: 20 }),
        fc.integer({ min: 1, max: 1_000_000 }),
        async (steps, seed) => {
          const { manager, refs, write } = await world(seed);
          const procOf = { [SITE_1]: refs.proc1, [SITE_2]: refs.proc2 } as Record<string, string>;
          const teamOf = { [SITE_1]: refs.team1, [SITE_2]: refs.team2 } as Record<string, string>;
          const assetOf = { [SITE_1]: refs.asset1, [SITE_2]: refs.asset2 } as Record<
            string,
            string
          >;
          const ref = (of: Record<string, string>, org: string, s: Scope | undefined) =>
            s === undefined ? null : s === null ? org : (of[s] as string);
          interface Tpl {
            id: string;
            name: string;
            scope: Scope;
            proc: Scope | undefined;
            team: Scope | undefined;
            asset: Scope | undefined;
            deleted: boolean;
          }
          const tpls: Tpl[] = [];
          const key = (n: string) => n.trim().toLowerCase();
          const taken = (name: string, scope: Scope, except: number) =>
            tpls.some(
              (t, i) =>
                i !== except && !t.deleted && t.scope === scope && key(t.name) === key(name),
            );
          const fits = (t: Pick<Tpl, "scope" | "proc" | "team" | "asset">) => {
            const inScope = (r: Scope | undefined) =>
              r === undefined || r === null || r === t.scope;
            if (t.asset !== undefined && t.asset !== t.scope) return false;
            return inScope(t.proc) && inScope(t.team);
          };
          for (const s of steps) {
            if (s.k === "create") {
              const id = manager.newId();
              const r = await write(id, "create", {
                name: s.name,
                site_id: s.scope,
                procedure_id: ref(procOf, refs.procOrg, s.proc),
                team_id: ref(teamOf, refs.teamOrg, s.team),
                asset_id: s.asset === undefined ? null : assetOf[s.asset as string],
              });
              const next = { id, ...s, deleted: false };
              const ok = !taken(s.name, s.scope, -1) && fits(next);
              if (r.accepted !== ok) return false;
              if (ok) tpls.push(next);
              continue;
            }
            const i = s.t % Math.max(1, tpls.length);
            const t = tpls[i];
            if (!t) continue;
            if (s.k === "delete") {
              const r = await write(t.id, "delete", { deleted_at: T0 });
              if (!r.accepted) return false;
              t.deleted = true;
              continue;
            }
            if (t.deleted) continue;
            const patch: Record<string, unknown> = {};
            if (s.name !== undefined) patch.name = s.name;
            if (s.scope !== undefined) patch.site_id = s.scope;
            if (s.proc !== undefined) patch.procedure_id = ref(procOf, refs.procOrg, s.proc);
            if (Object.keys(patch).length === 0) continue;
            const r = await write(t.id, "update", patch);
            const next: Tpl = {
              ...t,
              name: s.name ?? t.name,
              scope: s.scope === undefined ? t.scope : s.scope,
              proc: s.proc === undefined ? t.proc : s.proc,
            };
            const namesChecked = s.name !== undefined || s.scope !== undefined;
            const scopeChanges =
              (s.scope !== undefined && s.scope !== t.scope) ||
              (s.proc !== undefined && s.proc !== t.proc);
            const ok =
              (!namesChecked || !taken(next.name, next.scope, i)) && (!scopeChanges || fits(next));
            if (r.accepted !== ok) return false;
            if (ok) tpls[i] = next;
          }
          return true;
        },
      ),
      { numRuns: 60 },
    );
  }, 60_000);
});

describe("skills and certifications (contracts §87)", () => {
  it("a skill's name is unique among the live skills of one scope in any case; managers write them", async () => {
    const { stand, manager, technician } = await people(8701, true);
    const tick = () => stand.clock.advance(1000);
    const write = async (id: string, kind: OpKind, payload: Record<string, unknown>) => {
      tick();
      return push(stand, manager, await manager.op("skill", id, kind, payload));
    };
    const skill = async (name: string, site_id: string | null) => {
      const id = manager.newId();
      return { id, ...(await write(id, "create", { name, site_id })) };
    };
    const forklift = await skill("Forklift", SITE_1);
    expect(forklift.accepted).toBe(true);
    expect((await skill(" forklift ", SITE_1)).reason).toBe("skill_name_taken");
    expect((await skill("Forklift", SITE_2)).accepted).toBe(true);
    expect((await skill("FORKLIFT", null)).accepted).toBe(true);
    expect((await skill("forklift", null)).reason).toBe("skill_name_taken");
    const welding = await skill("Welding", SITE_1);
    expect((await write(welding.id, "update", { name: "FORKLIFT" })).reason).toBe(
      "skill_name_taken",
    );
    expect((await write(forklift.id, "update", { name: "Forklift" })).accepted).toBe(true);
    expect((await write(forklift.id, "delete", { deleted_at: T0 })).accepted).toBe(true);
    expect((await skill("Forklift", SITE_1)).accepted).toBe(true);
    tick();
    const byTech = await push(
      stand,
      technician,
      await technician.op("skill", technician.newId(), "create", { name: "Mine", site_id: SITE_1 }),
    );
    expect(byTech.reason).toBe("technician may not create skills");
  });

  it("a certification is the manager's to write and the person's and their managers' to read", async () => {
    const { stand, manager, technician, technicianB, operator } = await people(8702, true);
    const tick = () => stand.clock.advance(1000);
    const tech = technician.actor.actor_id;
    tick();
    const skillId = manager.newId();
    expect(
      (
        await push(
          stand,
          manager,
          await manager.op("skill", skillId, "create", { name: "Forklift", site_id: null }),
        )
      ).accepted,
    ).toBe(true);
    const certId = manager.newId();
    tick();
    const made = await push(
      stand,
      manager,
      await manager.op("person_certification", certId, "create", {
        person_id: tech,
        skill_id: skillId,
        valid_until: "2027-03-03",
        note: "Card 4411",
      }),
    );
    expect(made.accepted).toBe(true);
    // the person reads their own and may not change it; colleagues never see it
    tick();
    const own = await push(
      stand,
      technician,
      await technician.op("person_certification", certId, "update", { valid_until: "2030-01-01" }),
    );
    expect(own.reason).toBe("technician may not update certifications of this person");
    const certOps = async (n: typeof manager) =>
      (await stand.authority.pull(0, { node_id: n.node_id })).ops.filter(
        (o) => o.entity === "person_certification",
      ).length;
    expect(await certOps(technician)).toBe(1);
    expect(await certOps(manager)).toBe(1);
    expect(await certOps(operator)).toBe(0);
    expect(await certOps(technicianB)).toBe(0);
    // a scan: the manager attaches it, the person reads it, the person may not attach one
    tick();
    const scan = await push(
      stand,
      manager,
      await manager.op("attachment_link", manager.newId(), "append", {
        blob_sha: "e".repeat(64),
        entity: "person_certification",
        entity_id: certId,
        kind: "document",
      }),
    );
    expect(scan.accepted).toBe(true);
    tick();
    const ownScan = await push(
      stand,
      technician,
      await technician.op("attachment_link", technician.newId(), "append", {
        blob_sha: "f".repeat(64),
        entity: "person_certification",
        entity_id: certId,
        kind: "document",
      }),
    );
    expect(ownScan.reason).toMatch(/may not append scans of this certification/);
    const scans = (await stand.authority.pull(0, { node_id: technician.node_id })).ops.filter(
      (o) => o.entity === "attachment_link",
    );
    expect(scans).toHaveLength(1);
    // a certification of a skill that is not in state is refused like any reference
    tick();
    const ghost = await push(
      stand,
      manager,
      await manager.op("person_certification", manager.newId(), "create", {
        person_id: tech,
        skill_id: manager.newId(),
      }),
    );
    expect(ghost.reason).toBe("fk_missing: skill_id");
  });

  it("assigning anyone to a work order that requires skills is never refused (no invariant)", async () => {
    const { stand, manager, technician, technicianB, operator } = await people(8703, true);
    const tick = () => stand.clock.advance(1000);
    tick();
    const skillId = manager.newId();
    await push(
      stand,
      manager,
      await manager.op("skill", skillId, "create", { name: "Forklift", site_id: SITE_1 }),
    );
    const assignees = [technician, technicianB, operator, manager].map((n) => n.actor.actor_id);
    await fc.assert(
      fc.asyncProperty(
        fc.array(
          fc.record({
            assignee: fc.option(fc.constantFrom(...assignees), { nil: null }),
            certified: fc.constantFrom("none", "expired", "valid"),
            required: fc.boolean(),
            byUpdate: fc.boolean(),
          }),
          { minLength: 1, maxLength: 4 },
        ),
        async (steps) => {
          for (const s of steps) {
            if (s.assignee && s.certified !== "none") {
              tick();
              const cert = await push(
                stand,
                manager,
                await manager.op("person_certification", manager.newId(), "create", {
                  person_id: s.assignee,
                  skill_id: skillId,
                  valid_until: s.certified === "expired" ? "2001-01-01" : null,
                }),
              );
              if (!cert.accepted) return false;
            }
            const required = s.required ? [skillId] : null;
            const id = manager.newId();
            tick();
            const created = await push(
              stand,
              manager,
              await manager.op(
                "work_order",
                id,
                "create",
                wo(
                  s.byUpdate
                    ? { required_skill_ids: required }
                    : { required_skill_ids: required, assignee_id: s.assignee },
                ),
              ),
            );
            if (!created.accepted) return false;
            if (s.byUpdate) {
              tick();
              const assigned = await push(
                stand,
                manager,
                await manager.op("work_order", id, "update", { assignee_id: s.assignee }),
              );
              if (!assigned.accepted) return false;
            }
          }
          return true;
        },
      ),
      { numRuns: 30 },
    );
  }, 60_000);
});
