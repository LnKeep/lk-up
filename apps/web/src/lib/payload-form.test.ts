// Retry with fields (contracts §20): the input of each field comes from the payload schema, the
// values convert both ways, untouched values travel unchanged, the payload is validated with the
// same schema as the authority's, and the refusal reason names its field.

import { transitionError } from "@lkup/schema";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  buildPayload,
  carriedPayload,
  type FieldSpec,
  fieldSpecs,
  fromInput,
  fromLocalDateTime,
  parseReason,
  reasonFields,
  shownFields,
  toInput,
  toLocalDateTime,
  validateRetry,
} from "./payload-form.ts";

function spec(entity: string, kind: "create" | "update" | "append", name: string): FieldSpec {
  const found = fieldSpecs(entity, kind)?.find((s) => s.name === name);
  if (!found) throw new Error(`no field ${entity}.${name} for ${kind}`);
  return found;
}

const WO = "01J0000000000000000000W001";
const PERSON = "01J000000000000000000000P1";

describe("inputs from the payload schema", () => {
  it("a work order update: enum → select, *_at → date-time, *_id with a key → pick, long text → textarea", () => {
    const specs = fieldSpecs("work_order", "update");
    expect(specs).not.toBeNull();
    const byName = new Map((specs ?? []).map((s) => [s.name, s]));
    expect(byName.get("status")?.input).toEqual({
      kind: "enum",
      options: ["open", "in_progress", "on_hold", "done", "closed"],
    });
    expect(byName.get("status")?.defaultValue).toBe("open");
    expect(byName.get("priority")?.defaultValue).toBe("medium");
    expect(byName.get("hold_reason")).toMatchObject({ input: { kind: "enum" }, nullable: true });
    expect(byName.get("hold_reason")?.defaultValue).toBeUndefined();
    expect(byName.get("priority")?.input.kind).toBe("enum");
    expect(byName.get("closed_at")?.input).toEqual({ kind: "datetime" });
    expect(byName.get("due_at")).toMatchObject({ input: { kind: "datetime" }, nullable: true });
    expect(byName.get("assignee_id")?.input).toEqual({ kind: "ref", target: "person" });
    expect(byName.get("asset_id")?.input).toEqual({ kind: "ref", target: "asset" });
    expect(byName.get("site_id")?.input).toEqual({ kind: "ref", target: "site" });
    expect(byName.get("title")?.input).toEqual({ kind: "text", maxLength: 200 });
    expect(byName.get("description")?.input).toEqual({ kind: "textarea", maxLength: 20_000 });
    expect(byName.get("checklist_snapshot")?.input).toEqual({ kind: "json" });
    // a list of ids (contracts §40): JSON, an array expected
    expect(byName.get("helper_ids")).toMatchObject({
      input: { kind: "json", list: true },
      nullable: true,
    });
    // `closed_by` has no foreign key: plain text, not a pick
    expect(byName.get("closed_by")?.input.kind).toBe("text");
    // the stamps and the op metadata are never inputs
    for (const hidden of ["id", "updated_at", "created_at", "_extra", "_base"]) {
      expect(byName.has(hidden)).toBe(false);
    }
  });

  it("other entities: numbers, a price named *_at, the transition's parent, an unknown entity", () => {
    expect(spec("person", "update", "hourly_rate").input).toEqual({
      kind: "number",
      integer: false,
    });
    expect(spec("asset", "update", "completeness").input.kind).toBe("number");
    expect(spec("inventory_movement", "append", "unit_cost_at").input.kind).toBe("number");
    expect(spec("wo_status_transition", "append", "work_order_id").input).toEqual({
      kind: "ref",
      target: "work_order",
    });
    expect(spec("comment", "append", "body").input.kind).toBe("textarea");
    expect(fieldSpecs("comment", "append")?.some((s) => s.name === "retracts")).toBe(false);
    expect(fieldSpecs("nope", "update")).toBeNull();
    expect(fieldSpecs("comment", "update")).toBeNull();
    expect(fieldSpecs("session", "create")).toBeNull();
  });
});

describe("values ↔ inputs", () => {
  it("a local date-time round-trips to the minute", () => {
    fc.assert(
      fc.property(fc.integer({ min: 0, max: 4_102_444_800_000 }), (ms) => {
        const minute = Math.floor(ms / 60_000) * 60_000;
        const back = fromLocalDateTime(toLocalDateTime(minute));
        expect(back).not.toBeNull();
        expect(toLocalDateTime(back as number)).toBe(toLocalDateTime(minute));
        // The same wall time names two instants only in the hour a clock change repeats (Los
        // Angeles, 2084-11-05 01:00); the input cannot tell them apart and reads the earlier one.
        if (back !== minute) expect(back as number).toBeLessThan(minute);
      }),
    );
    expect(fromLocalDateTime("2026-09-26")).toBeNull();
    expect(fromLocalDateTime("2026-09-26T08:30:15")).toBe(
      new Date(2026, 8, 26, 8, 30, 15).getTime(),
    );
  });

  it("each input kind converts back to the value it shows", () => {
    const status = spec("work_order", "update", "status");
    expect(fromInput(status, toInput(status, "done"))).toEqual({ ok: true, value: "done" });
    const hold = spec("work_order", "update", "hold_reason");
    expect(toInput(hold, null)).toBe("");
    expect(fromInput(hold, "")).toEqual({ ok: true, value: null });
    const title = spec("work_order", "update", "title");
    // not nullable: an empty title stays empty, the schema refuses it with its own message
    expect(fromInput(title, "")).toEqual({ ok: true, value: "" });
    const rate = spec("person", "update", "hourly_rate");
    expect(fromInput(rate, "42.5")).toEqual({ ok: true, value: 42.5 });
    expect(fromInput(rate, "abc")).toEqual({ ok: false, problem: "number" });
    expect(fromInput(rate, "")).toEqual({ ok: true, value: null });
    // contracts §67.1: a unit price keeps up to four places as typed; a fifth is refused
    const unitCost = spec("part", "update", "unit_cost");
    expect(fromInput(unitCost, "0.0351")).toEqual({ ok: true, value: 0.0351 });
    expect(fromInput(unitCost, "0.03512")).toEqual({ ok: false, problem: "decimals" });
    const costAt = spec("inventory_movement", "append", "unit_cost_at");
    expect(fromInput(costAt, "0.035")).toEqual({ ok: true, value: 0.035 });
    expect(fromInput(costAt, "1.23456")).toEqual({ ok: false, problem: "decimals" });
    // a rate is money, not a unit price: no such limit here
    expect(fromInput(rate, "42.12345")).toEqual({ ok: true, value: 42.12345 });
    const due = spec("work_order", "update", "due_at");
    expect(fromInput(due, "yesterday")).toEqual({ ok: false, problem: "datetime" });
    const checklist = spec("work_order", "update", "checklist_snapshot");
    expect(fromInput(checklist, '{"a":1}')).toEqual({ ok: true, value: { a: 1 } });
    expect(fromInput(checklist, "[1]")).toEqual({ ok: false, problem: "json" });
    const helpers = spec("work_order", "update", "helper_ids");
    expect(fromInput(helpers, '["01JCCCCCCCCCCCCCCCCCCCCCCC"]')).toEqual({
      ok: true,
      value: ["01JCCCCCCCCCCCCCCCCCCCCCCC"],
    });
    expect(fromInput(helpers, '{"a":1}')).toEqual({ ok: false, problem: "json" });
    expect(fromInput(helpers, "")).toEqual({ ok: true, value: null });
    expect(fromInput(checklist, toInput(checklist, { steps: [1, 2] }))).toEqual({
      ok: true,
      value: { steps: [1, 2] },
    });
    // a custom field's value (contracts §41): a scalar of any kind, typed as text
    const value = spec("custom_field_value", "update", "value");
    expect(value.input.kind).toBe("scalar");
    expect(toInput(value, true)).toBe("true");
    expect(toInput(value, 12.5)).toBe("12.5");
    expect(toInput(value, "480 V")).toBe("480 V");
    expect(fromInput(value, "true")).toEqual({ ok: true, value: true });
    expect(fromInput(value, "false")).toEqual({ ok: true, value: false });
    expect(fromInput(value, "12.5")).toEqual({ ok: true, value: 12.5 });
    expect(fromInput(value, "480 V")).toEqual({ ok: true, value: "480 V" });
    expect(fromInput(value, "")).toEqual({ ok: true, value: null });
  });

  it("text round-trips for any string", () => {
    const description = spec("work_order", "update", "description");
    fc.assert(
      fc.property(
        fc.string().filter((s) => s.trim() !== ""),
        (text) => {
          expect(fromInput(description, toInput(description, text))).toEqual({
            ok: true,
            value: text,
          });
        },
      ),
    );
  });
});

describe("the payload the retry sends", () => {
  const refused = {
    status: "in_progress",
    closed_at: 1_758_000_000_123,
    updated_at: 1_758_000_000_000,
    _base: { status: null },
  };
  const specs = fieldSpecs("work_order", "update") ?? [];

  it("carries neither the stamps a resend gets afresh nor the op metadata", () => {
    expect(carriedPayload(refused)).toEqual({});
    expect(carriedPayload({ by: PERSON, at: 5, body: "x", _extra: { a: 1 }, _counter: 1 })).toEqual(
      {
        by: PERSON,
        _extra: { a: 1 },
      },
    );
    expect(shownFields(specs, refused)).toEqual(["status", "closed_at"]);
  });

  it("untouched values travel exactly; edited ones are converted; problems per field", () => {
    const shown = ["status", "closed_at"];
    const inputs = {
      status: "done",
      closed_at: toInput(spec("work_order", "update", "closed_at"), refused.closed_at),
    };
    // only status touched: closed_at keeps its milliseconds
    const out = buildPayload(specs, refused, shown, inputs, new Set(["status"]));
    expect(out).toEqual({
      payload: { status: "done", closed_at: 1_758_000_000_123 },
      problems: {},
    });
    // a field added to the form (hold_reason) goes out from its input
    const added = buildPayload(
      specs,
      refused,
      [...shown, "hold_reason"],
      { ...inputs, status: "on_hold", hold_reason: "waiting_parts" },
      new Set(["status", "hold_reason"]),
    );
    expect(added.payload).toEqual({
      status: "on_hold",
      closed_at: 1_758_000_000_123,
      hold_reason: "waiting_parts",
    });
    // a field left out is not sent
    expect(buildPayload(specs, refused, ["status"], inputs, new Set()).payload).toEqual({
      status: "in_progress",
    });
    const bad = buildPayload(
      specs,
      refused,
      ["closed_at"],
      { closed_at: "soon" },
      new Set(["closed_at"]),
    );
    expect(bad.problems).toEqual({ closed_at: "datetime" });
  });

  it("validates with the authority's schema: a hold needs a reason, a create needs its fields", () => {
    expect(validateRetry("work_order", "update", WO, { status: "done" }, PERSON, 1)).toEqual([]);
    expect(validateRetry("work_order", "update", WO, { status: "on_hold" }, PERSON, 1)).toEqual([
      expect.objectContaining({ field: "hold_reason", code: "custom" }),
    ]);
    expect(
      validateRetry("work_order", "update", WO, { priority: "urgent" }, PERSON, 1)[0],
    ).toMatchObject({ field: "priority", code: "invalid_value" });
    expect(
      validateRetry("work_order", "create", WO, { title: "", site_id: "x" }, PERSON, 1).map(
        (i) => i.field,
      ),
    ).toEqual(expect.arrayContaining(["title", "site_id"]));
    expect(
      validateRetry(
        "comment",
        "append",
        WO,
        { entity: "work_order", entity_id: WO, body: "ok" },
        PERSON,
        1,
      ),
    ).toEqual([]);
  });
});

describe("the refusal reason", () => {
  it("names the field it is about", () => {
    const cases: Array<[string, string, string[]]> = [
      ["stale_write: status", "stale_write", ["status"]],
      [transitionError("in_progress", "in_progress") ?? "", "transition", ["status"]],
      ["hold_reason is required for on_hold", "hold_reason_required", ["hold_reason"]],
      ["fk_missing: asset_id", "fk_missing", ["asset_id"]],
      ["field_not_allowed: number", "field_not_allowed", ["number"]],
      [
        "invalid update payload for work_order at priority: Invalid option",
        "invalid_payload",
        ["priority"],
      ],
      ["invalid create payload for work_order: bad", "invalid_payload", []],
      [
        "operator may not change title, priority on a work order",
        "permission",
        ["title", "priority"],
      ],
      ["a person may not change own email", "permission", ["email"]],
      ["cannot move a row to a site outside the actor's sites", "permission", ["site_id"]],
      ["work_order row is outside the actor's sites", "permission", []],
      ["technician may not delete work orders", "permission", []],
      // contracts §118.6: a custom role took it away — before the permission patterns, which the
      // sentence would match too; the status moves flag the status field
      [
        "role_switch_off: use_parts: this role may not use, return or reserve parts",
        "role_switch_off",
        [],
      ],
      [
        "role_switch_off: close_work_orders: this role may not close work orders",
        "role_switch_off",
        ["status"],
      ],
      [
        "role_switch_off: reopen_work_orders: this role may not reopen done or closed work orders",
        "role_switch_off",
        ["status"],
      ],
      // …wrapped by a nested rule («the parent must allow it»)
      [
        "manager may not append files of this purchase order: role_switch_off: write_purchase_orders: this role may not create or edit purchase orders",
        "role_switch_off",
        [],
      ],
      // an unknown key is a plain permission refusal (a newer server than this app)
      ["role_switch_off: fly: this role may not fly", "permission", []],
      ["not_found", "not_found", []],
      ["create_status_must_be_open", "create_status", ["status"]],
      // work order import (contracts §82)
      ["import_status_needs_ref", "import_status_needs_ref", ["status", "external_ref"]],
      ["external_ref_taken", "external_ref_taken", ["external_ref"]],
      // components (contracts §37)
      ["duplicate_serial", "duplicate_serial", ["serial"]],
      ["position_occupied", "position_occupied", ["position_id"]],
      ["position_invalid", "position_invalid", ["position_id"]],
      // custom fields (contracts §41)
      ["duplicate_key", "duplicate_key", ["key"]],
      ["duplicate_value", "duplicate_value", ["def_id"]],
      ["custom_value_kind", "custom_value_kind", ["value"]],
      ["custom_value_entity", "custom_value_entity", ["def_id"]],
      ["custom_value_site_mismatch", "custom_value_site_mismatch", ["site_id"]],
      ["custom_field_options", "custom_field_options", ["options"]],
      ["custom_field_required_scope", "custom_field_required_scope", ["required_on_close"]],
      ["custom_field_request_scope", "custom_field_request_scope", ["on_report", "required"]],
      ["category_scope", "category_scope", ["category_id"]],
      [
        "close_fields_missing: cause, cf:01ARZ3NDEKTSV4RRFFQ69G5FAV",
        "close_fields_missing",
        ["cause"],
      ],
      // deleting (contracts §46)
      ["delete_has_children: asset", "delete_has_children", []],
      ["delete_in_use: work_order", "delete_in_use", []],
      ["parent_deleted: location", "parent_deleted", []],
      // procedures on their site (contracts §58.2)
      ["procedure_site", "procedure_site", ["procedure_id", "site_id"]],
      ["procedure_in_use", "procedure_in_use", ["site_id"]],
      // a meter an active schedule follows (contracts §58.3)
      ["meter_in_use", "meter_in_use", ["kind", "asset_id"]],
      ["pm_meter_invalid", "pm_meter_invalid", ["meter_id"]],
      ["delete_in_use: pm_schedule", "delete_in_use", []],
      ["something new", "other", []],
    ];
    for (const [reason, kind, fields] of cases) {
      const info = parseReason(reason);
      expect(info.kind, reason).toBe(kind);
      expect(reasonFields(info), reason).toEqual(fields);
    }
    expect(parseReason("transition open -> done is not allowed")).toEqual({
      kind: "transition",
      from: "open",
      to: "done",
    });
    expect(parseReason("delete_has_children: component_instance")).toEqual({
      kind: "delete_has_children",
      what: "component_instance",
    });
    expect(parseReason("delete_in_use: request")).toEqual({
      kind: "delete_in_use",
      what: "request",
    });
    expect(parseReason("parent_deleted: asset")).toEqual({
      kind: "parent_deleted",
      entity: "asset",
    });
  });
});

describe("the timer's refusals (contracts §64)", () => {
  it("are read as their own kinds, about the start", () => {
    for (const kind of [
      "timer_running",
      "timer_duplicate",
      "timer_in_future",
      "timer_not_running",
    ] as const) {
      expect(parseReason(kind)).toEqual({ kind });
    }
    expect(reasonFields(parseReason("timer_running"))).toEqual(["started_at"]);
    expect(reasonFields(parseReason("timer_duplicate"))).toEqual([]);
  });
});

describe("the people rules' refusals (contracts §127.6, §127.8, review2 N6)", () => {
  it("are read as their own kind, with the reasons the authority gives and the code alone", () => {
    const reasons = {
      membership_exists: "membership_exists: this person is already on that site",
      membership_fixed:
        "membership_fixed: a membership keeps its person and its site; remove it and add a new one",
      self_membership:
        "self_membership: you cannot take your own last site or lower your own role; another administrator can",
      self_remove: "self_remove: you cannot remove yourself; another administrator can",
    } as const;
    for (const [code, reason] of Object.entries(reasons)) {
      expect(parseReason(reason), code).toEqual({ kind: "people_rule", code });
      expect(parseReason(code), code).toEqual({ kind: "people_rule", code });
      expect(reasonFields(parseReason(reason)), code).toEqual([]);
    }
    expect(parseReason("self_something_else").kind).toBe("other");
  });
});
