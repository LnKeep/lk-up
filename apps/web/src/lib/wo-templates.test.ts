// Work order templates in the app (contracts §77): the scope list, the name check, what keeps a
// template on its site, Save as template from a card, and the Settings form's payload and patch.

import { describe, expect, it } from "vitest";
import type { CustomFieldDef, CustomValueRow } from "./custom-fields.ts";
import {
  checkTemplateForm,
  emptyTemplateForm,
  formFromTemplate,
  type SiteOf,
  scopeBlockers,
  type TemplateRow,
  templateFromWorkOrder,
  templateNameProblem,
  templatePatch,
  templatePayloadOf,
  templatesInScope,
} from "./wo-templates.ts";

const S1 = "01SITE1000000000000000000A";
const S2 = "01SITE2000000000000000000B";

function row(id: string, name: string, site_id: string | null, extra: Partial<TemplateRow> = {}) {
  return {
    id,
    site_id,
    name,
    title: null,
    description: null,
    type: null,
    priority: null,
    category_id: null,
    procedure_id: null,
    estimate_min: null,
    team_id: null,
    asset_id: null,
    custom_values: {},
    require_scan: null,
    deleted: false,
    ...extra,
  } satisfies TemplateRow;
}

const SITES: Record<string, string | null> = {
  PROC1: S1,
  PROC_ORG: null,
  TEAM1: S1,
  TEAM_ORG: null,
  ASSET1: S1,
  ASSET2: S2,
};
const siteOf: SiteOf = (_entity, id) => (id in SITES ? SITES[id] : undefined);

const DEF_SHIFT: CustomFieldDef = {
  id: "d-shift",
  entity: "work_order",
  key: "shift",
  label: "Shift",
  kind: "select",
  options: ["A", "B"],
  required_on_close: false,
  position: 0,
  deleted: false,
  on_report: false,
  required: false,
};

describe("templates in the app (contracts §77)", () => {
  it("lists the live templates of the organization and of the site, by every word of the search", () => {
    const all = [
      row("1", "Belt change", S1),
      row("2", "Belt check", null),
      row("3", "Lube", S2),
      row("4", "Belt old", S1, { deleted: true }),
    ];
    expect(templatesInScope(all, S1).map((t) => t.id)).toEqual(["1", "2"]);
    expect(templatesInScope(all, S1, "BELT ch").map((t) => t.id)).toEqual(["1", "2"]);
    expect(templatesInScope(all, S1, "change").map((t) => t.id)).toEqual(["1"]);
    expect(templatesInScope(all, S2).map((t) => t.id)).toEqual(["2", "3"]);
  });

  it("a name is unique among the live templates of one scope, any case", () => {
    const all = [row("1", "Belt change", S1), row("2", "Lube", null, { deleted: true })];
    expect(templateNameProblem(" belt CHANGE ", all, S1, null)).toBe("taken");
    expect(templateNameProblem("Belt change", all, S1, "1")).toBeNull();
    expect(templateNameProblem("Belt change", all, null, null)).toBeNull();
    expect(templateNameProblem("Lube", all, null, null)).toBeNull();
    expect(templateNameProblem("  ", all, S1, null)).toBe("empty");
    expect(templateNameProblem("x".repeat(81), all, S1, null)).toBe("too_long");
  });

  it("what keeps a template on its site: a site's procedure or team, any asset; another site's things off a site", () => {
    expect(scopeBlockers({ procedure_id: "PROC1", team_id: "TEAM_ORG" }, null, siteOf)).toEqual([
      "procedure_id",
    ]);
    expect(scopeBlockers({ asset_id: "ASSET1" }, null, siteOf)).toEqual(["asset_id"]);
    expect(scopeBlockers({ procedure_id: "PROC1", asset_id: "ASSET2" }, S1, siteOf)).toEqual([
      "asset_id",
    ]);
    expect(scopeBlockers({ procedure_id: "PROC1", team_id: "TEAM1" }, S2, siteOf)).toEqual([
      "procedure_id",
      "team_id",
    ]);
    // a record this device does not hold is the authority's
    expect(scopeBlockers({ procedure_id: "ELSEWHERE" }, null, siteOf)).toEqual([]);
  });

  it("Save as template: the card's fields and custom values, the asset only when asked on a site's template", () => {
    const wo = {
      site_id: S1,
      title: " Belt slips ",
      description: "Line 2",
      type: "corrective",
      priority: "high",
      category_id: "CAT",
      procedure_id: "PROC_ORG",
      estimate_min: 45,
      team_id: "TEAM1",
      asset_id: "ASSET1",
      status: "done",
      assignee_id: "SOMEONE",
      require_scan: "both",
    };
    const values = new Map<string, CustomValueRow>([
      [
        "d-shift",
        {
          id: "v",
          site_id: S1,
          entity: "work_order",
          entity_id: "W",
          def_id: "d-shift",
          value: "B",
        },
      ],
    ]);
    const ctx = { siteOf, defs: [DEF_SHIFT], values, categoryLive: () => true };
    expect(
      templateFromWorkOrder(wo, { name: " Belt  change ", scope: S1, includeAsset: true }, ctx),
    ).toEqual({
      name: "Belt change",
      site_id: S1,
      title: "Belt slips",
      description: "Line 2",
      type: "corrective",
      priority: "high",
      category_id: "CAT",
      procedure_id: "PROC_ORG",
      estimate_min: 45,
      team_id: "TEAM1",
      asset_id: "ASSET1",
      custom_values: { shift: "B" },
      require_scan: "both",
    });
    // contracts §96.4: a card that asks for no scan saves none
    expect(
      templateFromWorkOrder(
        { ...wo, require_scan: "none" },
        { name: "B", scope: S1, includeAsset: false },
        ctx,
      ),
    ).not.toHaveProperty("require_scan");
    // no asset unless ticked; an org-wide template leaves the site's team out
    const org = templateFromWorkOrder(wo, { name: "Belt", scope: null, includeAsset: true }, ctx);
    expect(org.asset_id).toBeUndefined();
    expect(org.team_id).toBeUndefined();
    expect(org.procedure_id).toBe("PROC_ORG");
    const plain = templateFromWorkOrder(wo, { name: "Belt", scope: S1, includeAsset: false }, ctx);
    expect(plain.asset_id).toBeUndefined();
    // deleted things (not on this device as live) and a removed category stay out
    const gone = templateFromWorkOrder(
      { ...wo, procedure_id: "GONE", team_id: "GONE" },
      { name: "Belt", scope: S1, includeAsset: false },
      { ...ctx, categoryLive: () => false, values: new Map() },
    );
    expect(gone.procedure_id).toBeUndefined();
    expect(gone.team_id).toBeUndefined();
    expect(gone.category_id).toBeUndefined();
    expect(gone.custom_values).toBeUndefined();
  });

  it("the Settings form: every default with nulls, the asset only on a site's template, a patch of the changed fields", () => {
    const blank = emptyTemplateForm(S1, [DEF_SHIFT]);
    const bad = checkTemplateForm(
      { ...blank, estimate: "soon", custom: { "d-shift": "C" } },
      { defs: [DEF_SHIFT], templates: [], self: null },
    );
    expect(bad.payload).toBeNull();
    expect(bad.problems).toEqual({ name: "empty", estimate: "estimate_invalid" });
    expect(bad.custom).toEqual({ "d-shift": "option" });
    const good = checkTemplateForm(
      { ...blank, name: "Belt", estimate: "1:30", asset_id: "ASSET1", custom: { "d-shift": "A" } },
      { defs: [DEF_SHIFT], templates: [], self: null },
    );
    expect(good.payload).toMatchObject({
      name: "Belt",
      site_id: S1,
      title: null,
      estimate_min: 90,
      asset_id: "ASSET1",
      custom_values: { shift: "A" },
      require_scan: null,
    });
    // contracts §96.4: the scan it asks for
    expect(
      checkTemplateForm(
        { ...blank, name: "Belt", require_scan: "close" },
        {
          defs: [],
          templates: [],
          self: null,
        },
      ).payload?.require_scan,
    ).toBe("close");
    const orgWide = checkTemplateForm(
      { ...blank, name: "Belt", site_id: null, asset_id: "ASSET1" },
      { defs: [], templates: [], self: null },
    );
    expect(orgWide.payload?.asset_id).toBeNull();
    // an edit: the form made from a row compares equal to it; a rename is the name alone
    const existing = row("1", "Belt", S1, {
      priority: "high",
      estimate_min: 90,
      custom_values: { shift: "A", retired: 1 },
    });
    const form = formFromTemplate(existing, [DEF_SHIFT]);
    const same = checkTemplateForm(form, {
      defs: [DEF_SHIFT],
      templates: [existing],
      self: "1",
      keep: existing.custom_values,
    });
    expect(same.payload).not.toBeNull();
    expect(templatePatch(templatePayloadOf(existing), same.payload ?? {})).toEqual({});
    const renamed = checkTemplateForm(
      { ...form, name: "Belt change" },
      { defs: [DEF_SHIFT], templates: [existing], self: "1", keep: existing.custom_values },
    );
    expect(templatePatch(templatePayloadOf(existing), renamed.payload ?? {})).toEqual({
      name: "Belt change",
    });
    const scanned = row("2", "Guard", S1, { require_scan: "start" });
    const scannedForm = formFromTemplate(scanned, []);
    expect(scannedForm.require_scan).toBe("start");
    const off = checkTemplateForm(
      { ...scannedForm, require_scan: "none" },
      { defs: [], templates: [scanned], self: "2" },
    );
    expect(templatePatch(templatePayloadOf(scanned), off.payload ?? {})).toEqual({
      require_scan: null,
    });
  });
});
