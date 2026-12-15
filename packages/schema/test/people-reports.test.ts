// Contracts §156.2: the People reports module. The stored switch (a boolean) always decides; with
// no `modules` object at all the plant is on (an organization of before §95, or a server seeded
// `all`); otherwise the plant follows its labour — on with at least one live labour entry, off
// without — and the labour is looked up only then. The key is a module of Settings → Modules, a
// new plant writes it off, and the strict settings schema takes it.

import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import { hasLiveLabour, type StateLike } from "../src/report-data/index.ts";
import { moduleEnabled, newOrgModules, ORG_MODULES, peopleReportsOn } from "../src/tables/core.ts";
import {
  DASHBOARD_BLOCKS,
  PEOPLE_REPORT_BLOCKS,
  PEOPLE_REPORT_LISTS,
} from "../src/tables/reports.ts";
import { OrgSettingsSchema } from "../src/zod/index.ts";

/** Any value a replica could hold under the switch except a boolean. */
const notBoolean = fc.oneof(
  fc.constant(null),
  fc.constant(undefined),
  fc.integer(),
  fc.string(),
  fc.constant({}),
);
const otherModules = fc.dictionary(
  fc.constantFrom(...ORG_MODULES.filter((k) => k !== "people_reports")),
  fc.boolean(),
);

describe("People reports (contracts §156.2)", () => {
  it("the stored boolean decides, whatever the labour, and the labour is not looked up", () => {
    fc.assert(
      fc.property(otherModules, fc.boolean(), fc.boolean(), (others, stored, labour) => {
        const hasLabour = vi.fn(() => labour);
        const settings = { modules: { ...others, people_reports: stored } };
        expect(peopleReportsOn(settings, hasLabour)).toBe(stored);
        expect(hasLabour).not.toHaveBeenCalled();
      }),
    );
  });

  it("no modules object at all (before §95, or seeded all): on, labour or not", () => {
    for (const settings of [null, undefined, "x", 3, {}, { modules: null }, { modules: "off" }]) {
      const hasLabour = vi.fn(() => false);
      expect(peopleReportsOn(settings, hasLabour)).toBe(true);
      expect(hasLabour).not.toHaveBeenCalled();
    }
  });

  it("a modules object without the switch (or with a non-boolean) follows the labour", () => {
    fc.assert(
      fc.property(otherModules, notBoolean, fc.boolean(), (others, junk, labour) => {
        const settings = {
          modules: { ...others, ...(junk === undefined ? {} : { people_reports: junk }) },
        };
        expect(peopleReportsOn(settings, () => labour)).toBe(labour);
      }),
    );
  });

  it("a new plant starts without it; an administrator's switch on turns it on", () => {
    const settings = { modules: newOrgModules() };
    expect(peopleReportsOn(settings, () => true)).toBe(false);
    expect(
      peopleReportsOn({ modules: { ...newOrgModules(), people_reports: true } }, () => false),
    ).toBe(true);
  });

  it("moduleEnabled stays the stored reading (absent = on) and Settings → Modules lists the key", () => {
    expect(ORG_MODULES).toContain("people_reports");
    expect(newOrgModules().people_reports).toBe(false);
    expect(moduleEnabled({ modules: {} }, "people_reports")).toBe(true);
    expect(moduleEnabled({ modules: { people_reports: false } }, "people_reports")).toBe(false);
    expect(OrgSettingsSchema.safeParse({ modules: newOrgModules() }).success).toBe(true);
    expect(OrgSettingsSchema.safeParse({ modules: { people_reports: true } }).success).toBe(true);
    expect(OrgSettingsSchema.safeParse({ modules: { people_reports: "yes" } }).success).toBe(false);
  });

  it("the blocks and lists the module hides are fixed blocks and their table names", () => {
    for (const block of PEOPLE_REPORT_BLOCKS) expect(DASHBOARD_BLOCKS).toContain(block);
    expect([...PEOPLE_REPORT_BLOCKS]).toEqual(["labour-by-person", "technician-load"]);
    expect([...PEOPLE_REPORT_LISTS]).toEqual(["report_labour_by_person", "report_technician_load"]);
  });
});

describe("hasLiveLabour (contracts §156.2)", () => {
  const entry = (
    over: Record<string, unknown> = {},
    retractedBy: string | null = null,
  ): StateLike => ({
    cls: "row",
    entity: "labor_entry",
    entity_id: "L1",
    fields: { work_order_id: "W1", person_id: "P1", minutes: 30, at: 1000, ...over },
    retracted_by: retractedBy,
  });

  it("a live entry counts; none, a retracted one, a retract and a broken row do not", () => {
    expect(hasLiveLabour([])).toBe(false);
    expect(hasLiveLabour([entry()])).toBe(true);
    expect(hasLiveLabour([entry({}, "R1")])).toBe(false);
    expect(hasLiveLabour([entry({ retracts: "L1" })])).toBe(false);
    expect(hasLiveLabour([entry({ minutes: undefined })])).toBe(false);
    expect(hasLiveLabour([entry({ work_order_id: undefined })])).toBe(false);
    // an editable state of the same name is no entry
    expect(
      hasLiveLabour([{ cls: "editable", entity_id: "L2", fields: { minutes: 5, at: 1 } }]),
    ).toBe(false);
  });

  it("stops at the first live one: later states are not read", () => {
    let read = 0;
    function* rows(): Generator<StateLike> {
      for (const e of [entry({}, "R1"), entry(), entry()]) {
        read += 1;
        yield e;
      }
    }
    expect(hasLiveLabour(rows())).toBe(true);
    expect(read).toBe(2);
  });
});
