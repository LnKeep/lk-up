// The demo plant's custom fields (contracts §41): the content is consistent, the choices are pure
// functions of the record's key, and the definitions carry what the schema needs.

import { CustomFieldDefInsertSchema, customFieldKey } from "@lkup/schema";
import { describe, expect, it } from "vitest";
import { DEMO_ASSET_CATEGORIES, DEMO_WO_CATEGORIES } from "./content.ts";
import {
  causeCodeOf,
  DEMO_CAUSE_CODES,
  DEMO_CUSTOM_FIELDS,
  DEMO_REQUIRED_CLOSE_FIELD,
  DEMO_VOLTAGES,
  hashOf,
  voltageOf,
} from "./custom-fields.ts";

describe("demo custom fields (contracts §41)", () => {
  it("two asset fields and two work-order fields, keys from their labels, a permit required on close", () => {
    expect(DEMO_CUSTOM_FIELDS.map((f) => [f.entity, f.key, f.kind])).toEqual([
      ["asset", "voltage", "select"],
      ["asset", "commissioned", "date"],
      ["work_order", "safety_permit", "boolean"],
      ["work_order", "downtime_cause_code", "select"],
    ]);
    for (const f of DEMO_CUSTOM_FIELDS) {
      expect(f.key).toBe(customFieldKey(f.label));
      const parsed = CustomFieldDefInsertSchema.safeParse({
        id: "01ARZ3NDEKTSV4RRFFQ69G5FAV",
        created_at: 1,
        updated_at: 1,
        entity: f.entity,
        key: f.key,
        label: f.label,
        kind: f.kind,
        options: f.options ? [...f.options] : undefined,
        required_on_close: f.required_on_close ?? false,
        position: f.position,
      });
      expect(parsed.success, f.key).toBe(true);
    }
    const required = DEMO_CUSTOM_FIELDS.filter((f) => f.required_on_close);
    expect(required.map((f) => f.key)).toEqual([DEMO_REQUIRED_CLOSE_FIELD]);
    expect(required[0]?.entity).toBe("work_order");
  });

  it("every category maps to a voltage or none, and to a cause code of the list", () => {
    for (const c of DEMO_ASSET_CATEGORIES) {
      const v = voltageOf(c.key);
      expect(v === null || (DEMO_VOLTAGES as readonly string[]).includes(v), c.key).toBe(true);
    }
    expect(voltageOf("packaging")).toBe("480 V");
    expect(voltageOf("tools")).toBeNull();
    for (const c of DEMO_WO_CATEGORIES) {
      expect((DEMO_CAUSE_CODES as readonly string[]).includes(causeCodeOf(c.key)), c.key).toBe(
        true,
      );
    }
    expect(causeCodeOf("pneumatic")).toBe("PNEU");
  });

  it("hashOf is stable and spreads", () => {
    expect(hashOf("rcf100")).toBe(hashOf("rcf100"));
    expect(hashOf("a")).not.toBe(hashOf("b"));
    const buckets = new Set(Array.from({ length: 50 }, (_, i) => hashOf(`wo${i}`) % 7));
    expect(buckets.size).toBeGreaterThan(3);
  });
});
