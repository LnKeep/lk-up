// Custom fields as pure functions (contracts §41): definitions and values from the replica,
// drafts ↔ values per kind, the op an edit writes, and the Done sheet's mirror of the server's
// close check.

import type { EntityState } from "@lkup/sync";
import { describe, expect, it } from "vitest";
import {
  type CustomFieldDef,
  type CustomValueRow,
  copyToWorkOrder,
  dateDraft,
  dateFromDraft,
  defsOf,
  draftOf,
  draftsOf,
  draftWrites,
  liveDefs,
  missingOnDone,
  missingRequired,
  requiredCloseBuiltins,
  requiredCloseDefs,
  requiredCloseNames,
  toggleCloseName,
  valueFromDraft,
  valuesOf,
  valueWrite,
} from "./custom-fields.ts";

const ID = (n: number) => `01ARZ3NDEKTSV4RRFFQ69G5F${String(n).padStart(2, "0")}`;
const SITE = ID(1);
const ASSET = ID(2);
const WO = ID(3);

function editable(entity: string, id: string, fields: Record<string, unknown>): EntityState {
  return {
    cls: "editable",
    entity,
    entity_id: id,
    fields: { deleted_at: null, ...fields },
    _clocks: {},
  } as unknown as EntityState;
}

function def(id: string, extra: Partial<CustomFieldDef> = {}): CustomFieldDef {
  return {
    id,
    entity: "asset",
    key: "voltage",
    label: "Voltage",
    kind: "select",
    options: ["120 V", "480 V"],
    required_on_close: false,
    position: 0,
    deleted: false,
    on_report: false,
    required: false,
    ...extra,
  };
}

const VOLTAGE = def(ID(10));
const PERMIT = def(ID(11), {
  entity: "work_order",
  key: "safety_permit",
  label: "Safety permit",
  kind: "boolean",
  options: [],
  required_on_close: true,
});
const NOTE = def(ID(12), {
  entity: "work_order",
  key: "note",
  label: "Note",
  kind: "text",
  options: [],
});
const HOURS = def(ID(13), {
  key: "hours",
  label: "Hours",
  kind: "number",
  options: [],
  position: 2,
});
const DAY = def(ID(14), {
  key: "commissioned",
  label: "Commissioned",
  kind: "date",
  options: [],
  position: 1,
});

describe("definitions and values from the replica", () => {
  it("reads definitions, keeps deleted ones apart, orders live ones by position then label", () => {
    const states = [
      editable("custom_field_def", ID(13), { ...HOURS, id: undefined, deleted: undefined }),
      editable("custom_field_def", ID(10), { ...VOLTAGE, id: undefined, deleted: undefined }),
      editable("custom_field_def", ID(14), { ...DAY, id: undefined, deleted: undefined }),
      editable("custom_field_def", ID(11), { ...PERMIT, id: undefined, deleted: undefined }),
      editable("custom_field_def", ID(15), { ...VOLTAGE, key: "old", deleted_at: 5 }),
      editable("custom_field_def", ID(16), { entity: "part", key: "x", label: "x", kind: "text" }),
    ];
    const defs = defsOf(states);
    expect(defs.map((d) => [d.key, d.deleted])).toEqual([
      ["hours", false],
      ["voltage", false],
      ["commissioned", false],
      ["safety_permit", false],
      ["old", true],
    ]);
    expect(liveDefs(defs, "asset").map((d) => d.key)).toEqual(["voltage", "commissioned", "hours"]);
    expect(liveDefs(defs, "work_order").map((d) => d.key)).toEqual(["safety_permit"]);
    expect(defs.find((d) => d.key === "voltage")?.options).toEqual(["120 V", "480 V"]);
  });

  it("indexes the live values of one record by definition", () => {
    const row = (id: string, fields: Record<string, unknown>) =>
      editable("custom_field_value", id, {
        site_id: SITE,
        entity: "asset",
        entity_id: ASSET,
        def_id: ID(10),
        value: "480 V",
        ...fields,
      });
    const values = valuesOf(
      [
        row(ID(20), {}),
        row(ID(21), { def_id: ID(14), value: 1_790_000_000_000 }),
        row(ID(22), { entity_id: WO, entity: "work_order", def_id: ID(11), value: true }),
        row(ID(23), { def_id: ID(13), deleted_at: 9 }),
      ],
      "asset",
      ASSET,
    );
    expect([...values.keys()].sort()).toEqual([ID(10), ID(14)]);
    expect(values.get(ID(10))).toMatchObject({ id: ID(20), value: "480 V", site_id: SITE });
  });
});

describe("drafts ↔ values", () => {
  it("shows a value as an input's text per kind, and reads it back", () => {
    expect(draftOf(VOLTAGE, "480 V")).toBe("480 V");
    expect(draftOf(VOLTAGE, null)).toBe("");
    expect(draftOf(PERMIT, true)).toBe("true");
    expect(draftOf(PERMIT, false)).toBe("");
    expect(draftOf(HOURS, 12.5)).toBe("12.5");
    const noon = dateFromDraft("2026-09-15");
    expect(noon).not.toBeNull();
    expect(draftOf(DAY, noon)).toBe("2026-09-15");
    expect(dateDraft(noon as number)).toBe("2026-09-15");
    expect(dateFromDraft("2026-02-30")).toBeNull();
    expect(dateFromDraft("nope")).toBeNull();

    expect(valueFromDraft(VOLTAGE, "480 V")).toEqual({ ok: true, value: "480 V" });
    expect(valueFromDraft(VOLTAGE, "")).toEqual({ ok: true, value: null });
    expect(valueFromDraft(VOLTAGE, "240 V")).toEqual({ ok: false, problem: "option" });
    expect(valueFromDraft(PERMIT, "true")).toEqual({ ok: true, value: true });
    expect(valueFromDraft(PERMIT, "")).toEqual({ ok: true, value: false });
    expect(valueFromDraft(HOURS, " 12,5 ")).toEqual({ ok: true, value: 12.5 });
    expect(valueFromDraft(HOURS, "x")).toEqual({ ok: false, problem: "number" });
    expect(valueFromDraft(HOURS, "")).toEqual({ ok: true, value: null });
    expect(valueFromDraft(DAY, "2026-09-15")).toEqual({ ok: true, value: noon });
    expect(valueFromDraft(DAY, "15/09/2026")).toEqual({ ok: false, problem: "date" });
    expect(valueFromDraft(NOTE, "  Worn belt ")).toEqual({ ok: true, value: "Worn belt" });
    expect(valueFromDraft(NOTE, "   ")).toEqual({ ok: true, value: null });
  });

  it("writes a create for the first value, a patch of value afterwards, nothing for no change", () => {
    const record = { entity: "asset" as const, id: ASSET, site_id: SITE };
    expect(valueWrite(record, VOLTAGE, undefined, "480 V")).toEqual({
      entity: "custom_field_value",
      kind: "create",
      payload: { site_id: SITE, entity: "asset", entity_id: ASSET, def_id: ID(10), value: "480 V" },
    });
    expect(valueWrite(record, VOLTAGE, undefined, null)).toBeNull();
    // an unticked box on a record without a row records nothing; over a `true` it is a patch
    expect(valueWrite(record, PERMIT, undefined, false)).toBeNull();
    expect(
      valueWrite(
        record,
        PERMIT,
        {
          id: ID(21),
          site_id: SITE,
          entity: "asset",
          entity_id: ASSET,
          def_id: ID(11),
          value: true,
        },
        false,
      ),
    ).toEqual({
      entity: "custom_field_value",
      entity_id: ID(21),
      kind: "update",
      payload: { value: false },
    });
    const current: CustomValueRow = {
      id: ID(20),
      site_id: SITE,
      entity: "asset",
      entity_id: ASSET,
      def_id: ID(10),
      value: "480 V",
    };
    expect(valueWrite(record, VOLTAGE, current, "480 V")).toBeNull();
    expect(valueWrite(record, VOLTAGE, current, "120 V")).toEqual({
      entity: "custom_field_value",
      entity_id: ID(20),
      kind: "update",
      payload: { value: "120 V" },
    });
    expect(valueWrite(record, VOLTAGE, current, null)).toEqual({
      entity: "custom_field_value",
      entity_id: ID(20),
      kind: "update",
      payload: { value: null },
    });
    // a form: the changed drafts only, in the definitions' order, problems per field
    const defs = [VOLTAGE, DAY, HOURS];
    const drafts = {
      ...draftsOf(defs, new Map([[ID(10), current]])),
      [ID(13)]: "abc",
      [ID(14)]: "2026-09-15",
    };
    expect(drafts[ID(10)]).toBe("480 V");
    const { writes, problems } = draftWrites(record, defs, new Map([[ID(10), current]]), drafts);
    expect(problems).toEqual({ [ID(13)]: "number" });
    expect(writes.map((w) => [w.kind, (w.payload as { def_id?: string }).def_id])).toEqual([
      ["create", ID(14)],
    ]);
  });
});

describe("the required close fields", () => {
  const settings = { required_close_fields: ["action", "cause", `cf:${ID(11)}`, `cf:${ID(10)}`] };

  it("reads the names, the built-ins in the fixed order, the work-order definitions among them", () => {
    const names = requiredCloseNames(settings);
    expect(names).toEqual(["action", "cause", `cf:${ID(11)}`, `cf:${ID(10)}`]);
    expect(requiredCloseBuiltins(names)).toEqual(["cause", "action"]);
    // the asset field is named but is not a work-order field: not required on Done
    expect(requiredCloseDefs(names, [VOLTAGE, PERMIT, NOTE]).map((d) => d.key)).toEqual([
      "safety_permit",
    ]);
    expect(requiredCloseNames(null)).toEqual([]);
    expect(toggleCloseName(["cause"], "action", true)).toEqual(["cause", "action"]);
    expect(toggleCloseName(["cause", "action"], "cause", false)).toEqual(["action"]);
    expect(toggleCloseName(["cause"], "cause", true)).toEqual(["cause"]);
  });

  it("mirrors the server: what the sheet still lacks, from the patch and the drafts", () => {
    const names = requiredCloseNames(settings);
    const defs = [VOLTAGE, PERMIT];
    const record = { cause: "Worn belt", action: null };
    expect(missingOnDone(names, record, defs, new Map(), {})).toEqual(["action", `cf:${ID(11)}`]);
    // an unchecked required box is missing; a checked draft counts
    expect(
      missingOnDone(names, { ...record, action: "Replaced" }, defs, new Map(), { [ID(11)]: "" }),
    ).toEqual([`cf:${ID(11)}`]);
    expect(
      missingOnDone(names, { ...record, action: "Replaced" }, defs, new Map(), {
        [ID(11)]: "true",
      }),
    ).toEqual([]);
    // no draft: the stored value decides
    const stored = new Map<string, CustomValueRow>([
      [
        ID(11),
        {
          id: ID(30),
          site_id: SITE,
          entity: "work_order",
          entity_id: WO,
          def_id: ID(11),
          value: true,
        },
      ],
    ]);
    expect(missingOnDone(names, { ...record, action: "Replaced" }, defs, stored, {})).toEqual([]);
  });
});

describe("request fields (contracts §65.2)", () => {
  const SPEED = def(ID(40), {
    entity: "request",
    key: "line_speed",
    label: "Line speed",
    kind: "number",
    options: [],
    required: true,
    on_report: true,
  });
  const SHIFT = def(ID(41), {
    entity: "request",
    key: "shift",
    label: "Shift",
    options: ["Day", "Night"],
  });
  const STOPPED = def(ID(42), {
    entity: "request",
    key: "stopped_line",
    label: "Line stopped",
    kind: "boolean",
    options: [],
    required: true,
  });

  it("a required field waits for a value; an unticked box and blank text count as empty", () => {
    const defs = [SPEED, SHIFT, STOPPED];
    expect(missingRequired(defs, {}).map((d) => d.key)).toEqual(["line_speed", "stopped_line"]);
    expect(missingRequired(defs, { [SPEED.id]: " ", [STOPPED.id]: "" }).length).toBe(2);
    expect(missingRequired(defs, { [SPEED.id]: "abc", [STOPPED.id]: "true" })).toEqual([SPEED]);
    expect(missingRequired(defs, { [SPEED.id]: "7,5", [STOPPED.id]: "true" })).toEqual([]);
  });

  it("Accept copies a value into the work-order field with the same key and kind, when it fits", () => {
    const woSpeed = def(ID(50), {
      entity: "work_order",
      key: "line_speed",
      kind: "number",
      options: [],
    });
    const woShift = def(ID(51), { entity: "work_order", key: "shift", options: ["Day"] });
    const woStopped = def(ID(52), {
      entity: "work_order",
      key: "stopped_line",
      kind: "text",
      options: [],
    });
    const gone = def(ID(53), { entity: "work_order", key: "line_speed", deleted: true });
    const row = (def_id: string, value: CustomValueRow["value"], n: number): CustomValueRow => ({
      id: ID(60 + n),
      site_id: SITE,
      entity: "request",
      entity_id: ID(70),
      def_id,
      value,
    });
    const values = new Map<string, CustomValueRow>([
      [SPEED.id, row(SPEED.id, 12.5, 0)],
      // "Night" is not an option of the work-order field: not copied
      [SHIFT.id, row(SHIFT.id, "Night", 1)],
      // same key, another kind: not copied
      [STOPPED.id, row(STOPPED.id, true, 2)],
    ]);
    const writes = copyToWorkOrder(
      [SPEED, SHIFT, STOPPED, woSpeed, woShift, woStopped, gone],
      values,
      { id: WO, site_id: SITE },
    );
    expect(writes).toEqual([
      {
        entity: "custom_field_value",
        kind: "create",
        payload: {
          site_id: SITE,
          entity: "work_order",
          entity_id: WO,
          def_id: woSpeed.id,
          value: 12.5,
        },
      },
    ]);
    expect(copyToWorkOrder([SPEED], values, { id: WO, site_id: SITE })).toEqual([]);
  });
});
