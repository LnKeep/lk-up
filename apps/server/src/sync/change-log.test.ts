// The pure part of the change log (contracts §117.2–117.4): the line an accepted op leaves, per
// kind, and the root of every row. Ops go through a real authority over the matrix, so the lines
// are those of a live server (`change-log-testkit.ts`).

import { SYSTEM_ACTOR_ID, ulid } from "@lkup/schema";
import { testkit } from "@lkup/sync";
import { afterEach, describe, expect, it } from "vitest";
import { readMeta } from "../db/open.ts";
import { ruleRow } from "./automation-testkit.ts";
import { insertRuleRow } from "./automation-world.ts";
import {
  CHANGE_LOG_SINCE_KEY,
  CHANGE_LOG_SKIP,
  CHANGE_VALUE_MAX,
  type ChangeLogRow,
  type ChangeRow,
  changeRowOf,
  HISTORY_ROOTS,
  isHistoryRoot,
  rootsOf,
  SKIP_FIELDS,
} from "./change-log.ts";
import { type LiveWorld, liveWorld, pushAll } from "./change-log-testkit.ts";
import { DAY_MS } from "./retention.ts";
import {
  createTestServer,
  FIRST_INVITE,
  inviteFor,
  mainSiteId,
  pairClient,
  type TestClient,
  type TestServer,
  woPayload,
} from "./testkit.ts";

const { SITE_1 } = testkit;

function fieldsOf(row: ChangeRow | undefined): Record<string, [unknown, unknown]> | null {
  return row?.fields ? (JSON.parse(row.fields) as Record<string, [unknown, unknown]>) : null;
}

/** The lines the world wrote since `from`, for one record. */
function linesOf(w: LiveWorld, entity: string, id: string, from = 0): ChangeRow[] {
  return w.live.slice(from).filter((r) => r.entity === entity && r.entity_id === id);
}

async function newWorkOrder(w: LiveWorld, extra: Record<string, unknown> = {}): Promise<string> {
  const id = w.manager.newId();
  const op = await w.manager.op("work_order", id, "create", {
    title: "Pump leaking",
    status: "open",
    priority: "medium",
    site_id: SITE_1,
    ...extra,
  });
  expect(await pushAll(w, w.manager, [op])).toEqual(["accepted"]);
  w.clock.advance(1000);
  return id;
}

async function update(
  w: LiveWorld,
  id: string,
  payload: Record<string, unknown>,
  by = w.manager,
): Promise<string> {
  const op = await by.op("work_order", id, "update", payload);
  const [verdict] = await pushAll(w, by, [op]);
  w.clock.advance(1000);
  return verdict ?? "none";
}

describe("changeRowOf (contracts §117.3)", () => {
  it("a create lists every non-null field but the line's own who and when, as [null, value]", async () => {
    const w = await liveWorld(1);
    const before = w.live.length;
    const id = await newWorkOrder(w, {
      description: null,
      assignee_id: w.technician.actor.actor_id,
    });
    const [row] = linesOf(w, "work_order", id, before);
    expect(row).toMatchObject({
      kind: "create",
      entity: "work_order",
      entity_id: id,
      root_entity: "work_order",
      root_id: id,
      root2_entity: null,
      root2_id: null,
      site_id: SITE_1,
      actor_id: w.manager.actor.actor_id,
      node_id: w.manager.node_id,
      node_kind: w.nodeKind({ node_id: w.manager.node_id } as never),
      reason: null,
    });
    const fields = fieldsOf(row);
    expect(fields).toMatchObject({
      title: [null, "Pump leaking"],
      status: [null, "open"],
      priority: [null, "medium"],
      site_id: [null, SITE_1],
      assignee_id: [null, w.technician.actor.actor_id],
    });
    // The number the authority assigned is a field too; null fields and SKIP_FIELDS are not.
    expect(fields?.number?.[0]).toBeNull();
    expect(String(fields?.number?.[1])).toMatch(/^WO-/);
    for (const key of ["description", ...SKIP_FIELDS]) expect(fields).not.toHaveProperty(key);
    // Keys sorted, so two writers of the same line agree byte for byte.
    expect(Object.keys(fields ?? {})).toEqual(Object.keys(fields ?? {}).sort());
    expect(row?.at).toBe(w.live[w.live.length - 1]?.at);
  });

  it("an update keeps the fields that changed and no line comes from one that changed nothing", async () => {
    const w = await liveWorld(2);
    const id = await newWorkOrder(w);
    const before = w.live.length;
    expect(await update(w, id, { priority: "high", title: "Pump leaking" })).toBe("accepted");
    const rows = linesOf(w, "work_order", id, before);
    expect(rows).toHaveLength(1);
    // `title` was written with the value it had, `updated_at` is the line's own: only priority.
    expect(rows[0]?.kind).toBe("update");
    expect(fieldsOf(rows[0])).toEqual({ priority: ["medium", "high"] });
    // The same value again: accepted, and nothing to say.
    expect(await update(w, id, { priority: "high" })).toBe("accepted");
    expect(linesOf(w, "work_order", id, before)).toHaveLength(1);
  });

  it("an update that lost per-field LWW is accepted and leaves no line; the field it won stays", async () => {
    const w = await liveWorld(3);
    const id = await newWorkOrder(w);
    // Two writes signed in one order and pushed in the other: the earlier-signed one loses.
    const older = await w.manager.op("work_order", id, "update", { priority: "low" });
    w.clock.advance(5);
    const newer = await w.manager.op("work_order", id, "update", {
      priority: "critical",
      title: "Pump leaking badly",
    });
    const before = w.live.length;
    expect(await pushAll(w, w.manager, [newer, older])).toEqual(["accepted", "accepted"]);
    const rows = linesOf(w, "work_order", id, before);
    expect(rows).toHaveLength(1);
    expect(fieldsOf(rows[0])).toEqual({
      priority: ["medium", "critical"],
      title: ["Pump leaking", "Pump leaking badly"],
    });
    // The loser alone, against a record that already holds the newer values.
    const loser = await w.manager.op("work_order", id, "update", { priority: "high" });
    const winner = await w.manager.op("work_order", id, "update", { priority: "low" });
    const mark = w.live.length;
    await pushAll(w, w.manager, [winner, loser]);
    expect(linesOf(w, "work_order", id, mark).map((r) => fieldsOf(r))).toEqual([
      { priority: ["critical", "low"] },
    ]);
  });

  it("a delete is a line with no fields; a restore is one too; deleting a deleted record leaves none", async () => {
    const w = await liveWorld(4);
    const asset = w.manager.newId();
    const doc = w.manager.newId();
    const link = w.manager.newId();
    const setup = [
      await w.manager.op("asset", asset, "create", { site_id: SITE_1, name: "Press 4" }),
      await w.manager.op("document", doc, "create", {
        site_id: SITE_1,
        title: "Press manual",
        kind: "manual",
      }),
      await w.manager.op("document_link", link, "create", {
        site_id: SITE_1,
        document_id: doc,
        entity: "asset",
        entity_id: asset,
        pinned: false,
      }),
    ];
    expect(await pushAll(w, w.manager, setup)).toEqual(["accepted", "accepted", "accepted"]);
    w.clock.advance(1000);
    const before = w.live.length;
    const del = await w.manager.op("document_link", link, "delete", {});
    expect(await pushAll(w, w.manager, [del])).toEqual(["accepted"]);
    w.clock.advance(1000);
    const again = await w.manager.op("document_link", link, "delete", {});
    expect(await pushAll(w, w.manager, [again])).toEqual(["accepted"]);
    w.clock.advance(1000);
    // An undelete is an update that sets deleted_at back to null (lib/documents.tsx), here with a
    // real edit in the same op.
    const restore = await w.manager.op("document_link", link, "update", {
      deleted_at: null,
      deleted_by: null,
      pinned: true,
    });
    expect(await pushAll(w, w.manager, [restore])).toEqual(["accepted"]);
    const rows = linesOf(w, "document_link", link, before);
    expect(rows.map((r) => r.kind)).toEqual(["delete", "restore"]);
    expect(rows[0]?.fields).toBeNull();
    expect(fieldsOf(rows[1])).toEqual({ pinned: [false, true] });
    // The link is in the asset's history, not the document's.
    expect(rows[0]).toMatchObject({ root_entity: "asset", root_id: asset, site_id: SITE_1 });
    // A work order delete is the same: a line, no fields.
    const wo = await newWorkOrder(w);
    const mark = w.live.length;
    await pushAll(w, w.manager, [await w.manager.op("work_order", wo, "delete", {})]);
    expect(linesOf(w, "work_order", wo, mark).map((r) => [r.kind, r.fields])).toEqual([
      ["delete", null],
    ]);
  });

  it("an append lists its fields; a retract lists the cancelled row and what it changed", async () => {
    const w = await liveWorld(5);
    const wo = await newWorkOrder(w);
    const entry = w.manager.newId();
    const mark = w.live.length;
    const append = await w.manager.op("labor_entry", entry, "append", {
      site_id: SITE_1,
      work_order_id: wo,
      person_id: w.technician.actor.actor_id,
      minutes: 90,
      rate_at: 30,
      worked_on: testkit.T0,
    });
    expect(await pushAll(w, w.manager, [append])).toEqual(["accepted"]);
    w.clock.advance(1000);
    // A tombstone: the row's copy plus `retracts` shows no field of its own.
    const tombstone = await w.manager.op("labor_entry", w.manager.newId(), "retract", {
      site_id: SITE_1,
      work_order_id: wo,
      person_id: w.technician.actor.actor_id,
      minutes: 90,
      rate_at: 30,
      worked_on: testkit.T0,
      retracts: entry,
    });
    expect(await pushAll(w, w.manager, [tombstone])).toEqual(["accepted"]);
    // A second row, corrected by a retract that carries other minutes.
    const second = w.manager.newId();
    const secondOp = await w.manager.op("labor_entry", second, "append", {
      site_id: SITE_1,
      work_order_id: wo,
      person_id: w.technician.actor.actor_id,
      minutes: 30,
      rate_at: 30,
      worked_on: testkit.T0,
    });
    const correction = await w.manager.op("labor_entry", w.manager.newId(), "retract", {
      site_id: SITE_1,
      work_order_id: wo,
      person_id: w.technician.actor.actor_id,
      minutes: 45,
      rate_at: 30,
      worked_on: testkit.T0,
      retracts: second,
    });
    expect(await pushAll(w, w.manager, [secondOp, correction])).toEqual(["accepted", "accepted"]);
    const rows = w.live.slice(mark).filter((r) => r.entity === "labor_entry");
    expect(rows.map((r) => r.kind)).toEqual(["append", "retract", "append", "retract"]);
    for (const row of rows) {
      expect(row).toMatchObject({ root_entity: "work_order", root_id: wo, site_id: SITE_1 });
    }
    expect(fieldsOf(rows[0])).toEqual({
      minutes: [null, 90],
      person_id: [null, w.technician.actor.actor_id],
      rate_at: [null, 30],
      site_id: [null, SITE_1],
      work_order_id: [null, wo],
      worked_on: [null, testkit.T0],
    });
    expect(fieldsOf(rows[1])).toEqual({ retracts: [null, entry] });
    expect(fieldsOf(rows[3])).toEqual({ minutes: [30, 45], retracts: [null, second] });
  });

  it("a value over 256 characters is a length marker, compared in full first", async () => {
    const w = await liveWorld(6);
    const text = (n: number, c = "a") => c.repeat(n);
    // `canonicalJson` counts the quotes: 254 characters make exactly CHANGE_VALUE_MAX.
    const id = await newWorkOrder(w, { description: text(CHANGE_VALUE_MAX - 2) });
    let mark = w.live.length;
    expect(await update(w, id, { description: text(CHANGE_VALUE_MAX - 3, "b") })).toBe("accepted");
    expect(fieldsOf(linesOf(w, "work_order", id, mark)[0])).toEqual({
      description: [text(CHANGE_VALUE_MAX - 2), text(CHANGE_VALUE_MAX - 3, "b")],
    });
    mark = w.live.length;
    // One more character: both sides turn into the length of their JSON.
    expect(await update(w, id, { description: text(CHANGE_VALUE_MAX - 1, "c") })).toBe("accepted");
    expect(fieldsOf(linesOf(w, "work_order", id, mark)[0])).toEqual({
      description: [text(CHANGE_VALUE_MAX - 3, "b"), { $long: CHANGE_VALUE_MAX + 1 }],
    });
    // A one-letter edit of a long text is still a line (the sides are compared in full).
    mark = w.live.length;
    const long = text(400);
    expect(await update(w, id, { description: long })).toBe("accepted");
    expect(await update(w, id, { description: `${long.slice(0, 399)}b` })).toBe("accepted");
    const rows = linesOf(w, "work_order", id, mark);
    expect(rows).toHaveLength(2);
    expect(fieldsOf(rows[1])).toEqual({ description: [{ $long: 402 }, { $long: 402 }] });
    // The same long text again: nothing changed, no line.
    expect(await update(w, id, { description: `${long.slice(0, 399)}b` })).toBe("accepted");
    expect(linesOf(w, "work_order", id, mark)).toHaveLength(2);
  });

  it("SKIP_FIELDS never appear, and an update that only moves updated_at leaves no line", async () => {
    const w = await liveWorld(7);
    const id = await newWorkOrder(w);
    const mark = w.live.length;
    expect(await update(w, id, { updated_at: testkit.T0 + 99_000 })).toBe("accepted");
    expect(linesOf(w, "work_order", id, mark)).toEqual([]);
    for (const row of w.live) {
      for (const key of Object.keys(fieldsOf(row) ?? {})) expect(SKIP_FIELDS.has(key)).toBe(false);
    }
  });

  it("a refused op and an entity in CHANGE_LOG_SKIP leave nothing; the reason of a change is on the line", async () => {
    const w = await liveWorld(8);
    const id = await newWorkOrder(w);
    const mark = w.live.length;
    // An operator may not edit someone else's work order: refused, no line.
    const refused = await w.operator.op("work_order", id, "update", { priority: "low" });
    expect((await pushAll(w, w.operator, [refused]))[0]).toMatch(/^rejected/);
    expect(w.live.length).toBe(mark);
    // A notification (written for a person by the system) is nobody's record.
    expect([...CHANGE_LOG_SKIP].sort()).toEqual(["meter_reading", "notification", "saved_view"]);
    const note = await w.system.op("notification", w.system.newId(), "create", {
      person_id: w.technician.actor.actor_id,
      kind: "wo_assigned",
      entity: "work_order",
      entity_id: id,
      title: "x",
      body: "y",
    });
    await pushAll(w, w.system, [note]);
    expect(w.live.length).toBe(mark);
    // `_reason` travels as op metadata and lands on the line, trimmed; an empty one is no reason.
    const op = await w.manager.op("work_order", id, "update", {
      priority: "high",
      _reason: "  moved by the shift lead  ",
    });
    await pushAll(w, w.manager, [op]);
    expect(w.live[w.live.length - 1]?.reason).toBe("moved by the shift lead");
    w.clock.advance(1000);
    const blank = await w.manager.op("work_order", id, "update", {
      priority: "low",
      _reason: "  ",
    });
    await pushAll(w, w.manager, [blank]);
    expect(w.live[w.live.length - 1]?.reason).toBeNull();
  });

  it("the server's own ops are lines like any other, by the system actor", async () => {
    const w = await liveWorld(9);
    const id = w.manager.newId();
    const op = await w.system.op("work_order", id, "create", {
      title: "Generated",
      status: "open",
      priority: "low",
      site_id: SITE_1,
    });
    await pushAll(w, w.system, [op]);
    const row = w.live[w.live.length - 1];
    expect(row?.entity_id).toBe(id);
    // The test stand's system node signs as the first admin; the instance actor has its own id.
    expect([w.system.actor.actor_id, SYSTEM_ACTOR_ID]).toContain(row?.actor_id);
  });
});

describe("the rule behind a line (contracts §119.16, §119.17 d)", () => {
  const RULE = { id: "01K00000000000000000000RK1" };
  const store = (fields: Record<string, unknown>) => ({
    cls: "editable" as const,
    entity: "work_order",
    entity_id: "01K00000000000000000000W01",
    fields: { site_id: SITE_1, title: "x", status: "open", priority: "high", ...fields },
    _clocks: {},
  });
  const op = (actor: string, payload: Record<string, unknown>) =>
    ({
      op_id: ulid(),
      hlc: "1790000000000-0000-01K00000000000000000000N01",
      node_id: "01K00000000000000000000N01",
      actor_id: actor,
      entity: "work_order",
      entity_id: "01K00000000000000000000W01",
      kind: "update",
      payload,
      schema_v: 1,
      sig: "",
      epoch_id: "01K00000000000000000000E01",
      server_seq: 7,
      content_hash: "h",
      result: { status: "accepted" },
    }) as never;
  const line = (actor: string, payload: Record<string, unknown>) =>
    changeRowOf(
      op(actor, payload),
      { before: store({ priority: "low" }), target: undefined },
      store({}),
      { receivedAt: 1, nodeKind: "server" },
    );

  it("the system actor's op with a marker leaves the rule's id on its line — the name is the writer's, not the marker's — and the marker is no field", () => {
    const row = line(SYSTEM_ACTOR_ID, { priority: "high", updated_at: 5, _rule: RULE });
    expect(row).toMatchObject({
      rule_id: RULE.id,
      rule_name: null,
      actor_id: SYSTEM_ACTOR_ID,
    });
    expect(fieldsOf(row ?? undefined)).toEqual({ priority: ["low", "high"] });
  });

  it("a device's or a person's op with the same marker leaves no rule; neither does the system's op without one or with a broken one", () => {
    const person = "01K00000000000000000000P01";
    expect(line(person, { priority: "high", _rule: RULE })).toMatchObject({
      rule_id: null,
      rule_name: null,
    });
    expect(line(SYSTEM_ACTOR_ID, { priority: "high" })).toMatchObject({
      rule_id: null,
      rule_name: null,
    });
    for (const broken of [
      { id: RULE.id, name: "Route requests" }, // a name beside the id is not the marker
      { id: RULE.id, extra: 1 },
      {},
      { id: "nope" },
      RULE.id,
      null,
    ]) {
      expect(
        line(SYSTEM_ACTOR_ID, { priority: "high", _rule: broken }),
        JSON.stringify(broken),
      ).toMatchObject({
        rule_id: null,
        rule_name: null,
      });
    }
  });

  it("the system actor's op with an _lk marker leaves the device link's id on its line — the name is the writer's — and the marker is no field (contracts §147.5)", () => {
    const LINK = "01K00000000000000000000DV1";
    const row = line(SYSTEM_ACTOR_ID, { priority: "high", updated_at: 5, _lk: { link: LINK } });
    expect(row).toMatchObject({
      device_link_id: LINK,
      device_name: null,
      rule_id: null,
      actor_id: SYSTEM_ACTOR_ID,
    });
    expect(fieldsOf(row ?? undefined)).toEqual({ priority: ["low", "high"] });
    // a person's op with the marker, and a broken marker, leave no device
    const person = "01K00000000000000000000P01";
    expect(line(person, { priority: "high", _lk: { link: LINK } })).toMatchObject({
      device_link_id: null,
      device_name: null,
    });
    for (const broken of [
      { link: "not a ulid" },
      { link: LINK, name: "Press" }, // a name beside the id is not the marker
      {},
      [LINK],
      LINK,
      null,
    ]) {
      expect(
        line(SYSTEM_ACTOR_ID, { priority: "high", _lk: broken }),
        JSON.stringify(broken),
      ).toMatchObject({ device_link_id: null, device_name: null });
    }
  });
});

describe("the rule's columns in the table (contracts §119.16)", () => {
  let s: TestServer | null = null;
  afterEach(() => {
    s?.destroy();
    s = null;
  });

  it("the line a rule's op writes keeps the rule's id and the name it had then (the op carries the id only), a rule deleted later changes nothing, and an emptied table is backfilled to the same lines", async () => {
    s = await createTestServer();
    const rt = s.runtime;
    const site = mainSiteId(s);
    const id = ulid(s.clock.now());
    const person = [...rt.authority.store.scan("person")][0]?.entity_id ?? "";
    const RULE = { id: "01K00000000000000000000RK1", name: "Escalate" };
    insertRuleRow(
      rt.db,
      ruleRow("event", "work_order.created", {
        id: RULE.id,
        name: RULE.name,
        site_id: site,
        owner_id: person,
        created_by: person,
      }),
    );
    const res = await rt.instanceOps([
      {
        entity: "work_order",
        entity_id: id,
        kind: "create",
        payload: woPayload(site, s.clock.now(), { title: "Late" }),
      },
    ]);
    expect(res.rejected).toEqual([]);
    s.clock.advance(1000);
    const made = await rt.instanceOps([
      {
        entity: "work_order",
        entity_id: id,
        kind: "update",
        payload: { priority: "critical", updated_at: s.clock.now(), _rule: { id: RULE.id } },
      },
    ]);
    expect(made.rejected).toEqual([]);
    const rows = () =>
      rt.db.all<ChangeLogRow>("SELECT * FROM change_log WHERE entity_id = $id ORDER BY id", { id });
    expect(rows().map((r) => [r.kind, r.rule_id, r.rule_name])).toEqual([
      ["create", null, null],
      ["update", RULE.id, RULE.name],
    ]);
    // the logged op itself has no name in it
    const logged = rt.authority.log.findLast((e) => e.op.entity_id === id)?.op;
    expect(JSON.stringify(logged?.payload)).not.toContain(RULE.name);

    const before = rt.db.all("SELECT * FROM change_log ORDER BY id");
    rt.db.exec("DELETE FROM change_log");
    rt.db.run("DELETE FROM meta WHERE key = $key", { key: CHANGE_LOG_SINCE_KEY });
    s = await s.reopen();
    // the backfill builds the same lines through the same function, the rule columns included
    const after = s.runtime.db.all("SELECT * FROM change_log ORDER BY id");
    expect(after.map((r) => ({ ...r, id: 0 }))).toEqual(
      before.map((r) => ({ ...(r as object), id: 0 })),
    );

    // the rule is deleted: the line keeps the name it was written with…
    s.runtime.db.run("DELETE FROM automation_rule WHERE id = $id", { id: RULE.id });
    expect(
      s.runtime.db.all<ChangeLogRow>("SELECT * FROM change_log WHERE rule_id IS NOT NULL"),
    ).toMatchObject([{ rule_id: RULE.id, rule_name: RULE.name }]);
    // …and a line whose rule is already gone when it is written has an id and no name
    s.clock.advance(1000);
    await s.runtime.instanceOps([
      {
        entity: "work_order",
        entity_id: id,
        kind: "update",
        payload: { priority: "high", updated_at: s.clock.now(), _rule: { id: RULE.id } },
      },
    ]);
    const lines = s.runtime.db.all<ChangeLogRow>(
      "SELECT * FROM change_log WHERE entity_id = $id AND kind = 'update' ORDER BY id",
      { id },
    );
    expect(lines.map((r) => [r.rule_id, r.rule_name])).toEqual([
      [RULE.id, RULE.name],
      [RULE.id, null],
    ]);
  });
});

describe("rootsOf (contracts §117.4)", () => {
  const ID = (n: number) => `01HZZZZZZZZZZZZZZZZZZZZZ${String(n).padStart(2, "0")}`;
  const own = (entity: string, id: string) => ({
    root_entity: entity,
    root_id: id,
    root2_entity: null,
    root2_id: null,
  });

  it("the ten roots and every entity not listed are their own root", () => {
    expect([...HISTORY_ROOTS]).toEqual([
      "work_order",
      "request",
      "asset",
      "part",
      "pm_schedule",
      "procedure",
      "vendor",
      "purchase_order",
      // contracts §147.6
      "downtime_event",
      // contracts §164.4
      "component_instance",
    ]);
    for (const root of HISTORY_ROOTS) {
      expect(isHistoryRoot(root)).toBe(true);
      // Even a root with a column that looks like a parent.
      expect(rootsOf(root, { work_order_id: ID(1), part_id: ID(2) }, ID(3))).toEqual(
        own(root, ID(3)),
      );
    }
    // a unit's installation record is its own root, shown in the unit page's own list of positions
    expect(rootsOf("installation_record", { instance_id: ID(1) }, ID(3))).toEqual(
      own("installation_record", ID(3)),
    );
    for (const entity of ["location", "meter", "person", "team", "tool", "storeroom", "site"]) {
      expect(isHistoryRoot(entity)).toBe(false);
      expect(rootsOf(entity, { work_order_id: ID(1) }, ID(3))).toEqual(own(entity, ID(3)));
    }
  });

  it("the children of a work order gather under it", () => {
    for (const entity of [
      "wo_status_transition",
      "checklist_result",
      "signature_proof",
      "labor_entry",
      "additional_cost",
      "approval",
      "scan_confirmation",
      "work_order_asset",
      "work_timer",
      "part_reservation",
    ]) {
      expect(rootsOf(entity, { work_order_id: ID(1) }, ID(9)), entity).toEqual(
        own("work_order", ID(1)),
      );
    }
    // A stock movement belongs to a work order only when it names one: a part's history does not
    // gather its stock ledger.
    expect(rootsOf("inventory_movement", { work_order_id: ID(1), part_id: ID(2) }, ID(9))).toEqual(
      own("work_order", ID(1)),
    );
    expect(rootsOf("inventory_movement", { work_order_id: null, part_id: ID(2) }, ID(9))).toEqual(
      own("inventory_movement", ID(9)),
    );
    expect(rootsOf("labor_entry", {}, ID(9))).toEqual(own("labor_entry", ID(9)));
  });

  it("a comment, attachment, custom value and document link go under the root they name", () => {
    for (const entity of ["comment", "attachment_link", "custom_field_value", "document_link"]) {
      expect(rootsOf(entity, { entity: "asset", entity_id: ID(1) }, ID(9)), entity).toEqual(
        own("asset", ID(1)),
      );
      // A parent that is not a root (a location, a team) leaves the row on its own.
      expect(rootsOf(entity, { entity: "location", entity_id: ID(1) }, ID(9)), entity).toEqual(
        own(entity, ID(9)),
      );
    }
  });

  it("a work order link is in both work orders' histories; the other children follow their parents", () => {
    expect(rootsOf("wo_link", { from_id: ID(1), to_id: ID(2) }, ID(9))).toEqual({
      root_entity: "work_order",
      root_id: ID(1),
      root2_entity: "work_order",
      root2_id: ID(2),
    });
    for (const entity of ["purchase_order_line", "po_approval"]) {
      expect(rootsOf(entity, { purchase_order_id: ID(1) }, ID(9)), entity).toEqual(
        own("purchase_order", ID(1)),
      );
    }
    expect(rootsOf("vendor_part", { part_id: ID(1), vendor_id: ID(2) }, ID(9))).toEqual({
      root_entity: "part",
      root_id: ID(1),
      root2_entity: "vendor",
      root2_id: ID(2),
    });
    expect(rootsOf("vendor_document", { vendor_id: ID(2) }, ID(9))).toEqual(own("vendor", ID(2)));
    for (const entity of ["part_compatibility", "part_site_limits", "part_storeroom_limits"]) {
      expect(rootsOf(entity, { part_id: ID(1) }, ID(9)), entity).toEqual(own("part", ID(1)));
    }
    expect(rootsOf("request_feedback", { request_id: ID(1) }, ID(9))).toEqual(
      own("request", ID(1)),
    );
  });

  it("the root of a retract is its target's: the lines of a cancelled hour stay in the work order", async () => {
    const w = await liveWorld(10);
    const wo = await newWorkOrder(w);
    const entry = w.manager.newId();
    const payload = {
      site_id: SITE_1,
      work_order_id: wo,
      person_id: w.technician.actor.actor_id,
      minutes: 10,
      rate_at: 20,
      worked_on: testkit.T0,
    };
    await pushAll(w, w.manager, [await w.manager.op("labor_entry", entry, "append", payload)]);
    const target = w.authority.store.get("labor_entry", entry);
    expect(target).toBeDefined();
    // A retract row that does not repeat the work order (a replica's older shape) still goes where
    // its target is: the function reads the roots off the target.
    const bare = {
      ...(await w.manager.op("labor_entry", w.manager.newId(), "retract", {
        site_id: SITE_1,
        retracts: entry,
      })),
      epoch_id: w.authority.epoch,
      server_seq: 99,
      content_hash: "h",
      result: { status: "accepted" as const },
    };
    const after = {
      cls: "row" as const,
      entity: "labor_entry",
      entity_id: bare.entity_id,
      op_id: bare.op_id,
      hlc: bare.hlc,
      actor_id: bare.actor_id,
      fields: { site_id: SITE_1, retracts: entry },
      retracted_by: null,
    };
    const row = changeRowOf(bare, { before: undefined, target }, after, {
      receivedAt: 5,
      nodeKind: "phone",
    });
    expect(row).toMatchObject({
      kind: "retract",
      root_entity: "work_order",
      root_id: wo,
      site_id: SITE_1,
      received_at: 5,
      node_kind: "phone",
    });
    // Without the target the row is its own root.
    expect(
      changeRowOf(bare, { before: undefined, target: undefined }, after, {
        receivedAt: 5,
        nodeKind: "phone",
      }),
    ).toMatchObject({ root_entity: "labor_entry", root_id: bare.entity_id });
  });
});

describe("node kind and the table (contracts §117.6, 117.8)", () => {
  const servers: TestServer[] = [];
  afterEach(() => {
    for (const s of servers.splice(0)) s.destroy();
  });

  async function server(): Promise<TestServer> {
    const s = await createTestServer();
    servers.push(s);
    return s;
  }

  const lines = (s: TestServer): ChangeLogRow[] =>
    s.runtime.db.all<ChangeLogRow>("SELECT * FROM change_log ORDER BY id");

  async function woBy(s: TestServer, c: TestClient, title: string): Promise<string> {
    const op = await c.node.localWrite({
      entity: "work_order",
      kind: "create",
      payload: woPayload(mainSiteId(s), s.clock.now(), { title }),
    });
    const out = await c.sync();
    expect(out.push?.rejected).toEqual([]);
    return op.entity_id;
  }

  it("the line of an op carries the kind of the node that sent it, as it stood at the time", async () => {
    const s = await server();
    const admin = await pairClient(s, FIRST_INVITE, "browser");
    const phone = await pairClient(s, (await inviteFor(admin, "Tom", "manager")).code, "phone");
    const own = await woBy(s, admin, "From the browser");
    const other = await woBy(s, phone, "From the phone");
    const kindOf = (id: string) =>
      lines(s).find((r) => r.entity === "work_order" && r.entity_id === id && r.kind === "create")
        ?.node_kind;
    expect(kindOf(own)).toBe("browser");
    expect(kindOf(other)).toBe("phone");
    // The server's own ops (the site's storeroom, the first admin's rows) are `server` lines by
    // the system actor.
    const system = lines(s).filter((r) => r.actor_id === SYSTEM_ACTOR_ID);
    expect(system.length).toBeGreaterThan(0);
    expect(new Set(system.map((r) => r.node_kind))).toEqual(new Set(["server"]));
    // A device that becomes a shared station is a station from then on; the old lines keep the
    // kind they were written with (the station may stop being one).
    s.runtime.db.run(
      "INSERT INTO station (node_id, site_id, created_by, created_at) VALUES ($node, $site, NULL, 1)",
      { node: phone.node.node_id, site: mainSiteId(s) },
    );
    const asStation = await woBy(s, phone, "At the station");
    expect(kindOf(asStation)).toBe("station");
    expect(kindOf(other)).toBe("phone");
    s.runtime.db.run("DELETE FROM station WHERE node_id = $node", { node: phone.node.node_id });
    expect(s.runtime.changeLog.nodeKind({ node_id: phone.node.node_id, actor_id: "x" })).toBe(
      "phone",
    );
    // Any other kind string is stored as is (an API token node, once §115 lands).
    s.runtime.db.run("UPDATE node SET kind = 'api_token' WHERE id = $node", {
      node: phone.node.node_id,
    });
    expect(s.runtime.changeLog.nodeKind({ node_id: phone.node.node_id, actor_id: "x" })).toBe(
      "api_token",
    );
    // No node row, no kind.
    expect(s.runtime.changeLog.nodeKind({ node_id: "gone", actor_id: "x" })).toBe("unknown");
  });

  it("the signer is a contractor link for a contractor's person, Telegram for any other person and a survey link for an id that is no person", async () => {
    const s = await server();
    const admin = await pairClient(s, FIRST_INVITE);
    const contractor = ulid();
    const res = await s.runtime.instanceOps([
      {
        entity: "person",
        entity_id: contractor,
        kind: "create",
        payload: {
          name: "Acme Repair",
          kind: "contractor",
          contractor_site_id: mainSiteId(s),
          created_at: s.clock.now(),
          updated_at: s.clock.now(),
        },
      },
    ]);
    expect(res.rejected).toEqual([]);
    const signer = s.runtime.signerNodeId;
    expect(signer).not.toBeNull();
    const kind = (actor: string) =>
      s.runtime.changeLog.nodeKind({ node_id: signer as string, actor_id: actor });
    expect(kind(contractor)).toBe("contractor_link");
    expect(kind(admin.person_id)).toBe("telegram");
    expect(kind(ulid())).toBe("survey_link");
  });

  it("the first start after the migration fills the table from the log and says from when it is complete", async () => {
    const s = await server();
    const admin = await pairClient(s, FIRST_INVITE);
    await woBy(s, admin, "Pump");
    expect(s.logs).toContain("change log: 0 lines backfilled");
    expect(s.runtime.changeLog.since()).toBeNull();
    const rows = lines(s);
    expect(rows.length).toBeGreaterThan(3);
    // A database from before the migration has the ops and an empty table.
    s.runtime.db.run("DELETE FROM change_log");
    s.runtime.db.run("DELETE FROM meta WHERE key = 'change_log_since'");
    const r = await s.reopen();
    servers.push(r);
    expect(r.logs).toContain(`change log: ${rows.length} lines backfilled`);
    expect(lines(r)).toEqual(rows.map((row, i) => ({ ...row, id: i + 1 })));
    expect(readMeta(r.runtime.db, CHANGE_LOG_SINCE_KEY)).toBe("0");
    // With the marker present, a start does not touch it.
    r.runtime.db.run("DELETE FROM change_log WHERE id = 1");
    const again = await r.reopen();
    servers.push(again);
    expect(lines(again)).toHaveLength(rows.length - 1);
  });

  it("retention never prunes the table", async () => {
    const s = await server();
    const admin = await pairClient(s, FIRST_INVITE);
    await woBy(s, admin, "Pump");
    const rows = lines(s);
    s.runtime.journal.exportNow();
    s.clock.advance(181 * DAY_MS);
    expect(s.runtime.retention.runNow().ops_pruned).toBeGreaterThan(0);
    expect(lines(s)).toEqual(rows);
  });
});
