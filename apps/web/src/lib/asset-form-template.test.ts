// From template… on the new asset form (contracts §85.2): §77's fill rule for assets — the fields
// nobody typed take the template's value (or the form's start when it has none, so a second pick
// leaves nothing of the first), typed ones stay, a category that is not live here and a custom
// value that does not fit its field are left out with a note, and so is a vendor of another site
// (§96.2). A property: a typed field never
// changes, whatever the template.

import type { AssetKind, Criticality } from "@lkup/schema";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  ASSET_TEMPLATE_FIELDS,
  type AssetTemplateFillable,
  fillAssetFromTemplate,
} from "./asset-form-template.ts";
import type { AssetTemplateRow } from "./asset-templates.ts";
import type { CustomFieldDef } from "./custom-fields.ts";

interface Form extends AssetTemplateFillable {
  name: string;
  code: string;
}

const START: Form = {
  name: "",
  code: "",
  kind: "machine",
  category_id: "",
  manufacturer: "",
  model: "",
  criticality: "",
  vendor_id: "",
};

const DEFS: CustomFieldDef[] = [
  { id: "d1", entity: "asset", key: "shift", label: "Shift", kind: "text", options: [] },
  { id: "d2", entity: "asset", key: "line", label: "Line", kind: "select", options: ["A", "B"] },
] as CustomFieldDef[];

function tpl(extra: Partial<AssetTemplateRow>): AssetTemplateRow {
  return {
    id: "t1",
    site_id: null,
    name: "Filler",
    kind: "sub_assembly",
    category_id: "cat-live",
    manufacturer: "Krones",
    model: "Modulfill",
    criticality: "high",
    vendor_id: "v-here",
    custom_values: { shift: "B", line: "A" },
    pm: [],
    bom: [],
    deleted: false,
    ...extra,
  };
}

const CTX = {
  defs: DEFS,
  categoryFits: (id: string) => id === "cat-live",
  vendorFits: (id: string) => id === "v-here",
};

function fill(t: AssetTemplateRow, values: Form, typed: string[] = [], customTyped: string[] = []) {
  return fillAssetFromTemplate(
    t,
    {
      values,
      initial: START,
      typed: new Set(typed),
      custom: { d1: "", d2: "" },
      customInitial: { d1: "", d2: "" },
      customTyped: new Set(customTyped),
    },
    CTX,
  );
}

describe("fillAssetFromTemplate (contracts §85.2)", () => {
  it("fills what nobody typed, keeps what was typed, and never touches the name or code", () => {
    const now = { ...START, name: "Filler 3", code: "F-3", manufacturer: "Sidel" };
    const out = fill(tpl({}), now, ["manufacturer", "name", "code"]);
    expect(out.values).toEqual({
      ...now,
      kind: "sub_assembly",
      category_id: "cat-live",
      model: "Modulfill",
      criticality: "high",
      vendor_id: "v-here",
    });
    expect(out.custom).toEqual({ d1: "B", d2: "A" });
    expect(out.dropped).toEqual([]);
  });

  it("a second template leaves nothing of the first; what does not fit here is named", () => {
    const first = fill(tpl({}), START).values;
    const second = fill(
      tpl({
        kind: null,
        category_id: "cat-gone",
        manufacturer: null,
        model: "Capper",
        criticality: null,
        vendor_id: "v-other-site",
        custom_values: { line: "Z" },
      }),
      first,
    );
    expect(second.values).toEqual({ ...START, model: "Capper" });
    expect(second.custom).toEqual({ d1: "", d2: "" });
    expect(second.dropped).toEqual([
      { kind: "category" },
      { kind: "vendor" },
      { kind: "custom", label: "Line" },
    ]);
  });

  it("property: a typed field or custom value never changes; untyped ones are the template's or the start", () => {
    const kinds: AssetKind[] = ["machine", "sub_assembly", "position"];
    const crits: Array<Criticality | ""> = ["", "low", "medium", "high"];
    const formArb = fc.record({
      name: fc.string(),
      code: fc.string(),
      kind: fc.constantFrom(...kinds),
      category_id: fc.constantFrom("", "cat-live", "cat-gone"),
      manufacturer: fc.string({ maxLength: 5 }),
      model: fc.string({ maxLength: 5 }),
      criticality: fc.constantFrom(...crits),
      vendor_id: fc.constantFrom("", "v-here", "v-other-site"),
    });
    const tplArb = fc.record({
      kind: fc.constantFrom<AssetKind | null>(null, ...kinds),
      category_id: fc.constantFrom<string | null>(null, "cat-live", "cat-gone"),
      manufacturer: fc.constantFrom<string | null>(null, "Krones"),
      model: fc.constantFrom<string | null>(null, "M1"),
      criticality: fc.constantFrom<Criticality | null>(null, "low", "high"),
      vendor_id: fc.constantFrom<string | null>(null, "v-here", "v-other-site"),
    });
    fc.assert(
      fc.property(
        formArb,
        tplArb,
        fc.subarray([...ASSET_TEMPLATE_FIELDS]),
        fc.subarray(["d1", "d2"]),
        (values, t, typed, customTyped) => {
          const out = fillAssetFromTemplate(
            tpl(t),
            {
              values,
              initial: START,
              typed: new Set(typed),
              custom: { d1: "mine", d2: "B" },
              customInitial: { d1: "", d2: "" },
              customTyped: new Set(customTyped),
            },
            CTX,
          );
          if (out.values.name !== values.name || out.values.code !== values.code) return false;
          for (const field of ASSET_TEMPLATE_FIELDS) {
            const got = out.values[field];
            if (typed.includes(field)) {
              if (got !== values[field]) return false;
              continue;
            }
            const want = t[field];
            const fits =
              want === null ||
              (field === "category_id"
                ? want === "cat-live"
                : field === "vendor_id"
                  ? want === "v-here"
                  : true);
            if (got !== (want !== null && fits ? want : START[field])) return false;
          }
          return customTyped.every((id) => out.custom[id] === (id === "d1" ? "mine" : "B"));
        },
      ),
      { numRuns: 500 },
    );
  });
});
