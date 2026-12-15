// From template… (contracts §77.2): the fields nobody typed take the template's values, typed ones
// stay; what may not be used here is left out with a note; custom values fill only live fields of
// their key whose kind they fit.

import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { CustomFieldDef } from "./custom-fields.ts";
import { emptyWoForm, type WoFormValues } from "./wo-form.ts";
import { fillFromTemplate, TEMPLATE_FIELDS, type TemplateFillContext } from "./wo-form-template.ts";
import type { TemplateRow } from "./wo-templates.ts";

const SITE = "01SITE1000000000000000000A";

function def(id: string, key: string, kind: CustomFieldDef["kind"], options: string[] = []) {
  return {
    id,
    entity: "work_order",
    key,
    label: key.toUpperCase(),
    kind,
    options,
    required_on_close: false,
    position: 0,
    deleted: false,
    on_report: false,
    required: false,
  } satisfies CustomFieldDef;
}

const DEFS = [def("d-shift", "shift", "select", ["A", "B"]), def("d-hours", "hours", "number")];

const TEMPLATE: TemplateRow = {
  id: "T1",
  site_id: null,
  name: "Belt change",
  title: "Change the belt",
  description: "Lock out first.",
  type: "preventive",
  priority: "high",
  category_id: "CAT",
  procedure_id: "PROC",
  estimate_min: 90,
  team_id: "TEAM",
  asset_id: null,
  custom_values: { shift: "B", hours: 2, gone: "x" },
  require_scan: "start",
  deleted: false,
};

const ALL_FIT: TemplateFillContext = {
  defs: DEFS,
  procedureFits: () => true,
  teamFits: () => true,
  categoryFits: () => true,
  assetFits: () => true,
  mayAskScan: true,
};

function input(values: WoFormValues, typed: Array<keyof WoFormValues> = []) {
  const custom = { "d-shift": "", "d-hours": "" };
  return {
    values,
    initial: emptyWoForm(SITE),
    typed: new Set(typed),
    custom,
    customInitial: custom,
    customTyped: new Set<string>(),
  };
}

describe("fillFromTemplate (contracts §77.2)", () => {
  it("fills an untouched form with every default and the custom values", () => {
    const fill = fillFromTemplate(TEMPLATE, input(emptyWoForm(SITE)), ALL_FIT);
    expect(fill.values).toEqual({
      ...emptyWoForm(SITE),
      title: "Change the belt",
      description: "Lock out first.",
      type: "preventive",
      priority: "high",
      category_id: "CAT",
      procedure_id: "PROC",
      estimate: "1:30",
      team_id: "TEAM",
      require_scan: "start",
    });
    expect(fill.custom).toEqual({ "d-shift": "B", "d-hours": "2" });
    expect(fill.dropped).toEqual([]);
  });

  it("keeps what the person typed, even an emptied field", () => {
    const typedForm = {
      ...emptyWoForm(SITE),
      title: "Belt slips on line 2",
      priority: "low" as const,
    };
    const fill = fillFromTemplate(
      TEMPLATE,
      input({ ...typedForm, description: "" }, ["title", "priority", "description"]),
      ALL_FIT,
    );
    expect(fill.values.title).toBe("Belt slips on line 2");
    expect(fill.values.priority).toBe("low");
    expect(fill.values.description).toBe("");
    expect(fill.values.team_id).toBe("TEAM");
    // a typed custom value stays too
    const custom = fillFromTemplate(
      TEMPLATE,
      {
        ...input(emptyWoForm(SITE)),
        custom: { "d-shift": "A", "d-hours": "" },
        customTyped: new Set(["d-shift"]),
      },
      ALL_FIT,
    );
    expect(custom.custom).toEqual({ "d-shift": "A", "d-hours": "2" });
  });

  it("a second template replaces the first one's values where nothing was typed", () => {
    const first = fillFromTemplate(TEMPLATE, input(emptyWoForm(SITE)), ALL_FIT);
    const bare: TemplateRow = {
      ...TEMPLATE,
      id: "T2",
      title: "Inspect",
      description: null,
      type: null,
      priority: null,
      category_id: null,
      procedure_id: null,
      estimate_min: null,
      team_id: null,
      custom_values: {},
      require_scan: null,
    };
    const second = fillFromTemplate(
      bare,
      { ...input(first.values), custom: first.custom },
      ALL_FIT,
    );
    expect(second.values).toEqual({ ...emptyWoForm(SITE), title: "Inspect" });
    expect(second.custom).toEqual({ "d-shift": "", "d-hours": "" });
  });

  it("drops what may not be used here with a note: an out-of-scope procedure, a gone team, a value that does not fit", () => {
    const fill = fillFromTemplate(
      { ...TEMPLATE, asset_id: "ASSET", custom_values: { shift: "C", hours: 3 } },
      input(emptyWoForm(SITE)),
      {
        ...ALL_FIT,
        procedureFits: (id) => id !== "PROC",
        teamFits: () => false,
        assetFits: () => false,
      },
    );
    expect(fill.values.procedure_id).toBe("");
    expect(fill.values.team_id).toBe("");
    expect(fill.values.asset_id).toBe("");
    expect(fill.values.title).toBe("Change the belt");
    expect(fill.dropped).toEqual([
      { kind: "field", field: "procedure_id" },
      { kind: "field", field: "team_id" },
      { kind: "field", field: "asset_id" },
      { kind: "custom", label: "SHIFT" },
    ]);
    expect(fill.custom).toEqual({ "d-shift": "", "d-hours": "3" });
  });

  it("the scan it asks for fills a manager's form; anyone else's keeps its own with a note; a typed one stays (contracts §96.4)", () => {
    const tech = fillFromTemplate(TEMPLATE, input(emptyWoForm(SITE)), {
      ...ALL_FIT,
      mayAskScan: false,
    });
    expect(tech.values.require_scan).toBe("none");
    expect(tech.dropped).toEqual([{ kind: "field", field: "require_scan" }]);
    const typed = fillFromTemplate(
      TEMPLATE,
      input({ ...emptyWoForm(SITE), require_scan: "close" }, ["require_scan"]),
      ALL_FIT,
    );
    expect(typed.values.require_scan).toBe("close");
    // a template that asks for nothing drops nothing, for anyone
    expect(
      fillFromTemplate({ ...TEMPLATE, require_scan: null }, input(emptyWoForm(SITE)), {
        ...ALL_FIT,
        mayAskScan: false,
      }).dropped,
    ).toEqual([]);
  });

  it("property: a typed field never changes, an untyped one is the template's value or the start", () => {
    const fields = [...TEMPLATE_FIELDS, "require_scan"] as const;
    const keys = fc.subarray([...fields]);
    fc.assert(
      fc.property(
        keys,
        fc.string({ maxLength: 5 }),
        fc.boolean(),
        fc.constantFrom("none", "start", "close", "both") as fc.Arbitrary<
          WoFormValues["require_scan"]
        >,
        (typed, text, mayAskScan, scan) => {
          const now: WoFormValues = {
            ...emptyWoForm(SITE),
            title: text,
            description: text,
            require_scan: scan,
          };
          const ctx = { ...ALL_FIT, mayAskScan };
          const fill = fillFromTemplate(TEMPLATE, input(now, typed), ctx);
          const fresh = fillFromTemplate(TEMPLATE, input(emptyWoForm(SITE)), ctx);
          return fields.every((k) =>
            typed.includes(k) ? fill.values[k] === now[k] : fill.values[k] === fresh.values[k],
          );
        },
      ),
      { numRuns: 200 },
    );
  });
});
