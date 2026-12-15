// Settings → Asset templates, the form (contracts §85.2): inputs → the template's fields (empty
// defaults null, the PM lines by calendar or counter, the BOM quantities by the part's unit), the
// problems before the schema, a template back into the form and an edit's patch with only the
// changed fields. A property: the form of a template, checked, gives the template's own payload.

import { AssetTemplateInsertSchema, type AssetTemplatePmLine, parsePayload } from "@lkup/schema";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  assetTemplatePatch,
  assetTemplatePayloadOf,
  checkAssetTemplateForm,
  emptyAssetTemplateForm,
  formFromAssetTemplate,
  newPmLineDraft,
} from "./asset-template-form.ts";
import type { AssetTemplateRow } from "./asset-templates.ts";

const id = (n: number) => `01H${String(n).padStart(23, "0")}`;
const S1 = id(1);
const PART_PC = id(2);
const PART_M = id(3);
const unit = (p: string) => (p === PART_M ? "m" : "pc");
const CTX = { defs: [], templates: [], self: null, partUnit: unit };

describe("checkAssetTemplateForm (contracts §85.2)", () => {
  it("an empty form is refused for its name; a full one gives every default and its lines", () => {
    const empty = checkAssetTemplateForm(emptyAssetTemplateForm(S1, []), CTX);
    expect(empty.payload).toBeNull();
    expect(empty.problems).toEqual({ name: "empty" });
    const values = {
      ...emptyAssetTemplateForm(S1, []),
      name: "  Filler  line ",
      kind: "machine" as const,
      model: " Modulfill ",
      pm: [
        {
          ...newPmLineDraft("a"),
          title: "Lubricate",
          interval_count: "2",
          interval_unit: "week" as const,
        },
        {
          ...newPmLineDraft("b"),
          title: "Overhaul",
          rule: "meter" as const,
          meter_name: "Run hours",
          meter_unit: "h",
          meter_interval: "500",
          estimate: "1:30",
        },
      ],
      bom: [
        { part_id: PART_PC, qty: "2" },
        { part_id: PART_M, qty: "2,5" },
      ],
    };
    const ok = checkAssetTemplateForm(values, CTX);
    expect(ok.payload).toEqual({
      name: "Filler line",
      site_id: S1,
      kind: "machine",
      category_id: null,
      manufacturer: null,
      model: "Modulfill",
      criticality: null,
      vendor_id: null,
      // Contracts §102.1: no life typed.
      expected_life_months: null,
      custom_values: null,
      pm: [
        {
          title: "Lubricate",
          mode: "fixed",
          interval_count: 2,
          interval_unit: "week",
          lead_days: 3,
        },
        {
          title: "Overhaul",
          mode: "meter",
          meter_name: "Run hours",
          meter_unit: "h",
          meter_interval: 500,
          estimate_min: 90,
        },
      ],
      bom: [
        { part_id: PART_PC, qty: 2 },
        { part_id: PART_M, qty: 2.5 },
      ],
    });
    expect(
      parsePayload("asset_template", "create", {
        id: id(9),
        created_at: 1,
        updated_at: 1,
        ...ok.payload,
      }).ok,
    ).toBe(true);
  });

  it("names each line's problem: a missing title, a bad interval, a counter without a unit, a fraction of pieces", () => {
    const values = {
      ...emptyAssetTemplateForm(S1, []),
      name: "Filler",
      pm: [
        { ...newPmLineDraft("a"), title: "" },
        { ...newPmLineDraft("b"), title: "X", interval_count: "0" },
        {
          ...newPmLineDraft("c"),
          title: "Y",
          rule: "meter" as const,
          meter_name: "Hours",
          meter_interval: "5",
        },
        { ...newPmLineDraft("d"), title: "Z", lead_days: "61" },
      ],
      bom: [
        { part_id: PART_PC, qty: "1.5" },
        { part_id: PART_M, qty: "0" },
      ],
    };
    const out = checkAssetTemplateForm(values, CTX);
    expect(out.payload).toBeNull();
    expect(out.pm).toEqual({
      a: "title_required",
      b: "interval_invalid",
      c: "meter_unit_invalid",
      d: "lead_invalid",
    });
    expect(out.bom).toEqual({ [PART_PC]: "not_whole", [PART_M]: "not_positive" });
  });

  it("a taken name in the same scope, any case; another scope is free", () => {
    const other: AssetTemplateRow = {
      id: id(7),
      site_id: S1,
      name: "Filler",
      kind: null,
      category_id: null,
      manufacturer: null,
      model: null,
      criticality: null,
      vendor_id: null,
      custom_values: {},
      pm: [],
      bom: [],
      deleted: false,
    };
    const values = { ...emptyAssetTemplateForm(S1, []), name: "FILLER " };
    expect(checkAssetTemplateForm(values, { ...CTX, templates: [other] }).problems.name).toBe(
      "taken",
    );
    expect(
      checkAssetTemplateForm({ ...values, site_id: null }, { ...CTX, templates: [other] }).payload,
    ).not.toBeNull();
  });

  it("property: a template's form, checked unchanged, is the template again and its patch is empty", () => {
    const calendar: fc.Arbitrary<AssetTemplatePmLine> = fc.record({
      title: fc.constantFrom("Grease", "Inspect"),
      mode: fc.constantFrom("fixed" as const, "floating" as const),
      interval_count: fc.integer({ min: 1, max: 365 }),
      interval_unit: fc.constantFrom(
        "day" as const,
        "week" as const,
        "month" as const,
        "year" as const,
      ),
      lead_days: fc.integer({ min: 0, max: 60 }),
    });
    const meter: fc.Arbitrary<AssetTemplatePmLine> = fc.record({
      title: fc.constant("Overhaul"),
      mode: fc.constant("meter" as const),
      meter_name: fc.constantFrom("Run hours", "Cycles"),
      meter_unit: fc.constantFrom("h", "cycles"),
      meter_interval: fc.constantFrom(1, 250, 0.5),
      meter_lead: fc.constantFrom(5, 12.5),
    });
    fc.assert(
      fc.property(
        fc.array(fc.oneof(calendar, meter), { maxLength: 5 }),
        fc.subarray([
          { part_id: PART_PC, qty: 2 },
          { part_id: PART_M, qty: 2.5 },
        ]),
        fc.constantFrom<"machine" | null>("machine", null),
        fc.constantFrom<string | null>(null, id(40)),
        (pm, bom, kind, vendor) => {
          const row: AssetTemplateRow = {
            id: id(8),
            site_id: S1,
            name: "Filler",
            kind,
            category_id: null,
            manufacturer: "Krones",
            model: null,
            criticality: "low",
            vendor_id: vendor,
            custom_values: {},
            pm,
            bom,
            deleted: false,
          };
          const out = checkAssetTemplateForm(formFromAssetTemplate(row, []), {
            ...CTX,
            self: row.id,
          });
          if (!out.payload) return false;
          if (
            !AssetTemplateInsertSchema.safeParse({
              id: row.id,
              created_at: 1,
              updated_at: 1,
              ...out.payload,
            }).success
          ) {
            return false;
          }
          return (
            Object.keys(assetTemplatePatch(assetTemplatePayloadOf(row), out.payload)).length === 0
          );
        },
      ),
      { numRuns: 300 },
    );
  });

  it("an edit sends only what changed", () => {
    const row: AssetTemplateRow = {
      id: id(8),
      site_id: S1,
      name: "Filler",
      kind: "machine",
      category_id: null,
      manufacturer: "Krones",
      model: null,
      criticality: null,
      vendor_id: null,
      custom_values: {},
      pm: [],
      bom: [{ part_id: PART_PC, qty: 2 }],
      deleted: false,
    };
    const form = formFromAssetTemplate(row, []);
    form.model = "Modulfill";
    form.bom = [{ part_id: PART_PC, qty: "3" }];
    form.vendor_id = id(40);
    const out = checkAssetTemplateForm(form, { ...CTX, self: row.id });
    expect(assetTemplatePatch(assetTemplatePayloadOf(row), out.payload ?? {})).toEqual({
      model: "Modulfill",
      vendor_id: id(40),
      bom: [{ part_id: PART_PC, qty: 3 }],
    });
  });
});
