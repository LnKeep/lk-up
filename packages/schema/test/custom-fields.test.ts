// Custom fields as pure functions (contracts §41): the key a label becomes, whether a value fits
// a definition's kind, the names of `required_close_fields` and the close check.

import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  closeFieldsMissingReason,
  closeValueEmpty,
  customCloseRef,
  customFieldKey,
  isCloseFieldName,
  isCustomFieldKey,
  missingCloseFields,
  parseCloseFieldsMissing,
  parseCloseRef,
  requiredCloseFieldsOf,
  valueFitsKind,
} from "../src/custom-fields.ts";
import { CUSTOM_FIELD_KINDS } from "../src/tables/custom-fields.ts";
import { IDS } from "./helpers.ts";

describe("customFieldKey (the slug)", () => {
  it("folds a label to lower-case letters, digits and underscores", () => {
    expect(customFieldKey("Voltage")).toBe("voltage");
    expect(customFieldKey("Voltage (nominal)")).toBe("voltage_nominal");
    expect(customFieldKey("  Safety permit  ")).toBe("safety_permit");
    expect(customFieldKey("Código de causa")).toBe("codigo_de_causa");
    expect(customFieldKey("Größe/Länge")).toBe("gro_e_lange");
    expect(customFieldKey("2nd inspection date")).toBe("2nd_inspection_date");
    expect(customFieldKey("___")).toBe("field");
    expect(customFieldKey("")).toBe("field");
    expect(customFieldKey("日本語")).toBe("field");
  });

  it("is at most 40 characters and never ends in an underscore", () => {
    const long = customFieldKey("a very long label that goes on and on and on forever");
    expect(long.length).toBeLessThanOrEqual(40);
    expect(long.endsWith("_")).toBe(false);
    expect(customFieldKey(`${"x".repeat(39)} y`)).toBe("x".repeat(39));
  });

  it("always yields a valid key, for any label", () => {
    fc.assert(fc.property(fc.string(), (label) => isCustomFieldKey(customFieldKey(label))));
    fc.assert(
      fc.property(fc.stringMatching(/^[a-z0-9_]{1,40}$/), (key) => {
        fc.pre(!key.startsWith("_") && !key.endsWith("_") && !key.includes("__"));
        return customFieldKey(key) === key;
      }),
    );
  });
});

describe("valueFitsKind (the kind check)", () => {
  it("accepts what each kind holds and refuses the rest; null fits every kind", () => {
    const options = ["120 V", "480 V"];
    const cases: Array<[string, unknown, boolean]> = [
      ["text", "hello", true],
      ["text", "", true],
      ["text", "x".repeat(2001), false],
      ["text", 5, false],
      ["number", 12.5, true],
      ["number", -3, true],
      ["number", Number.NaN, false],
      ["number", "12", false],
      ["date", 1_790_000_000_000, true],
      ["date", 0, true],
      ["date", -1, false],
      ["date", 1.5, false],
      ["boolean", true, true],
      ["boolean", false, true],
      ["boolean", "true", false],
      ["select", "480 V", true],
      ["select", "240 V", false],
      ["select", 480, false],
      ["colour", "red", false],
    ];
    for (const [kind, value, expected] of cases) {
      expect(valueFitsKind(kind, options, value), `${kind} ${JSON.stringify(value)}`).toBe(
        expected,
      );
    }
    for (const kind of CUSTOM_FIELD_KINDS) expect(valueFitsKind(kind, options, null)).toBe(true);
    expect(valueFitsKind("select", null, "x")).toBe(false);
  });

  it("a select value fits exactly when it is one of the options", () => {
    fc.assert(
      fc.property(
        fc.uniqueArray(fc.string(), { minLength: 1 }),
        fc.string(),
        (options, value) => valueFitsKind("select", options, value) === options.includes(value),
      ),
    );
  });
});

describe("the close check", () => {
  it("empty means nothing, a blank text, an unchecked box", () => {
    expect(closeValueEmpty("text", null)).toBe(true);
    expect(closeValueEmpty("text", undefined)).toBe(true);
    expect(closeValueEmpty("text", "  ")).toBe(true);
    expect(closeValueEmpty("text", "Worn belt")).toBe(false);
    expect(closeValueEmpty("boolean", false)).toBe(true);
    expect(closeValueEmpty("boolean", true)).toBe(false);
    expect(closeValueEmpty("number", 0)).toBe(false);
    expect(closeValueEmpty("number", Number.NaN)).toBe(true);
    expect(closeValueEmpty("date", 1_790_000_000_000)).toBe(false);
    expect(closeValueEmpty("select", "")).toBe(true);
    expect(closeValueEmpty("select", "MECH")).toBe(false);
  });

  it("names: the five built-ins and cf:<ulid>, nothing else; settings read defensively", () => {
    expect(parseCloseRef("cause")).toEqual({ kind: "builtin", field: "cause" });
    expect(parseCloseRef(customCloseRef(IDS.defPermit))).toEqual({
      kind: "custom",
      def_id: IDS.defPermit,
    });
    for (const bad of ["title", "cf:", "cf:nope", "CAUSE", 5, null]) {
      expect(parseCloseRef(bad), String(bad)).toBeNull();
      expect(isCloseFieldName(bad)).toBe(false);
    }
    expect(requiredCloseFieldsOf(null)).toEqual([]);
    expect(requiredCloseFieldsOf({})).toEqual([]);
    expect(requiredCloseFieldsOf({ required_close_fields: "cause" })).toEqual([]);
    expect(
      requiredCloseFieldsOf({
        required_close_fields: ["action", "title", "cause", "action", `cf:${IDS.defPermit}`],
      }),
    ).toEqual(["action", "cause", `cf:${IDS.defPermit}`]);
  });

  it("lists the required names without a value; unknown, deleted and asset definitions block nothing", () => {
    const defs = new Map([
      [IDS.defPermit, { id: IDS.defPermit, entity: "work_order", kind: "boolean", deleted: false }],
      [IDS.defVoltage, { id: IDS.defVoltage, entity: "asset", kind: "select", deleted: false }],
      [IDS.defRetired, { id: IDS.defRetired, entity: "work_order", kind: "text", deleted: true }],
    ]);
    const values = new Map<string, unknown>([[IDS.defPermit, false]]);
    const required = [
      "cause",
      "action",
      "assignee_id",
      customCloseRef(IDS.defPermit),
      customCloseRef(IDS.defVoltage),
      customCloseRef(IDS.defRetired),
      customCloseRef(IDS.woMine), // no such definition
    ];
    const record = { cause: "Worn belt", action: " ", assignee_id: null };
    const missing = missingCloseFields(
      required,
      record,
      (id) => defs.get(id),
      (id) => values.get(id),
    );
    expect(missing).toEqual(["action", "assignee_id", customCloseRef(IDS.defPermit)]);
    values.set(IDS.defPermit, true);
    expect(
      missingCloseFields(
        required,
        { ...record, action: "Replaced", assignee_id: IDS.technician },
        (id) => defs.get(id),
        (id) => values.get(id),
      ),
    ).toEqual([]);
    const reason = closeFieldsMissingReason(missing);
    expect(reason).toBe(`close_fields_missing: action, assignee_id, cf:${IDS.defPermit}`);
    expect(parseCloseFieldsMissing(reason)).toEqual(missing);
    expect(parseCloseFieldsMissing("checklist_incomplete: p")).toBeNull();
  });
});
