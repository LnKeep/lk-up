// The procedure library's pure helpers (contracts §53): payloads and patches (the next version when
// the items change), the checks, which procedures a site may take, how many schedules use one, the
// copy a work order carries, and when a work order's checklist may still change.

import type { EditableState } from "@lkup/sync";
import { describe, expect, it } from "vitest";
import {
  checklistEditable,
  checkProcedureForm,
  copyForm,
  createProcedurePayload,
  emptyProcedureForm,
  formFromProcedure,
  procedureCopy,
  procedureOptions,
  procedurePatchFor,
  procedureSchemaProblem,
  schedulesUsing,
} from "./procedures.ts";

const SITE = "01JAAAAAAAAAAAAAAAAAAAAAAA";
const OTHER = "01JBBBBBBBBBBBBBBBBBBBBBBB";
const PERSON = "01JCCCCCCCCCCCCCCCCCCCCCCC";

function state(id: string, fields: Record<string, unknown>): EditableState {
  return { cls: "editable", entity: "procedure", entity_id: id, fields, _clocks: {} };
}

const ITEMS = [
  { id: "s", label: "Safety", kind: "section" as const },
  { id: "g", label: " Guard intact? ", kind: "pass_fail" as const },
];

describe("procedure form ↔ payload (contracts §53)", () => {
  it("a create: org-wide by default, the checklist version 1, the author; it passes the schema", () => {
    const payload = createProcedurePayload(
      { ...emptyProcedureForm(), title: " Guard check ", items: ITEMS },
      PERSON,
    );
    expect(payload).toEqual({
      site_id: null,
      title: "Guard check",
      checklist: {
        version: 1,
        items: [ITEMS[0], { id: "g", label: "Guard intact?", kind: "pass_fail" }],
      },
      active: true,
      created_by: PERSON,
    });
    expect(procedureSchemaProblem("create", payload)).toBeNull();
    expect(formFromProcedure(payload)).toMatchObject({ title: "Guard check", site_id: "" });
  });

  it("an edit sends what changed; changed items are the next version", () => {
    const before = { ...emptyProcedureForm(SITE), title: "Guard check", items: ITEMS };
    expect(procedurePatchFor(before, { ...before, title: "Guard check " }, 3)).toEqual({});
    expect(procedurePatchFor(before, { ...before, site_id: "" }, 3)).toEqual({ site_id: null });
    const patch = procedurePatchFor(before, { ...before, items: ITEMS.slice(1) }, 3);
    expect(patch.checklist).toMatchObject({ version: 4 });
    expect(procedureSchemaProblem("update", patch)).toBeNull();
  });

  it("Operator check (contracts §170.2): off in a new form, written only when on, a change is a patch of its own and not a new version", () => {
    expect(emptyProcedureForm().operator_check).toBe(false);
    const off = createProcedurePayload(
      { ...emptyProcedureForm(), title: "Guard check", items: ITEMS },
      PERSON,
    );
    expect(off).not.toHaveProperty("operator_check");
    const on = createProcedurePayload(
      { ...emptyProcedureForm(), title: "Guard check", operator_check: true, items: ITEMS },
      PERSON,
    );
    expect(on.operator_check).toBe(true);
    expect(procedureSchemaProblem("create", on)).toBeNull();
    expect(formFromProcedure(on).operator_check).toBe(true);
    expect(formFromProcedure(off).operator_check).toBe(false);
    expect(formFromProcedure({ operator_check: "yes" }).operator_check).toBe(false);
    const before = { ...emptyProcedureForm(SITE), title: "Guard check", items: ITEMS };
    const flip = procedurePatchFor(before, { ...before, operator_check: true }, 3);
    expect(flip).toEqual({ operator_check: true });
    expect(procedureSchemaProblem("update", flip)).toBeNull();
    expect(
      procedurePatchFor(
        { ...before, operator_check: true },
        { ...before, operator_check: false },
        3,
      ),
    ).toEqual({ operator_check: false });
    // a copy of a check is a check too: the manager unticks it when it is not
    expect(copyForm({ ...on, title: "Guard check" }, (t) => `${t} (copy)`).operator_check).toBe(
      true,
    );
  });

  it("When to ask (contracts §171.2): none in a new form, written with `since` only when a moment is on; a changed set is a patch of its own", () => {
    const NOW = 1_750_000_000_000;
    expect(emptyProcedureForm().check_moments).toEqual([]);
    const none = createProcedurePayload(
      { ...emptyProcedureForm(), title: "Guard check", operator_check: true, items: ITEMS },
      PERSON,
      NOW,
    );
    expect(none).not.toHaveProperty("check_when");
    const asked = createProcedurePayload(
      {
        ...emptyProcedureForm(),
        title: "Guard check",
        operator_check: true,
        check_moments: ["after_stop", "washdown_done"],
        items: ITEMS,
      },
      PERSON,
      NOW,
    );
    // in the editor's order, `since` = now, no N unless one was set
    expect(asked.check_when).toEqual({ moments: ["washdown_done", "after_stop"], since: NOW });
    expect(procedureSchemaProblem("create", asked)).toBeNull();
    // the form reads it back, defensively
    const stored = { ...asked, check_when: { ...(asked.check_when as object), missed_min: 30 } };
    expect(formFromProcedure(stored)).toMatchObject({
      check_moments: ["washdown_done", "after_stop"],
      check_missed_min: 30,
    });
    expect(formFromProcedure({ check_when: { moments: ["x"], since: 1 } }).check_moments).toEqual(
      [],
    );
    expect(formFromProcedure({}).check_missed_min).toBeNull();
    // a patch: only a changed set is written, with `since` = now and N kept; an emptied set is null
    const before = {
      ...emptyProcedureForm(SITE),
      title: "Guard check",
      operator_check: true,
      check_moments: ["shift_start" as const],
      check_missed_min: 30,
      items: ITEMS,
    };
    expect(procedurePatchFor(before, { ...before }, 3, NOW)).toEqual({});
    const more = { ...before, check_moments: ["washdown_done" as const, "shift_start" as const] };
    const patch = procedurePatchFor(before, more, 3, NOW + 5);
    expect(patch).toEqual({
      check_when: { moments: ["shift_start", "washdown_done"], since: NOW + 5, missed_min: 30 },
    });
    expect(procedureSchemaProblem("update", patch)).toBeNull();
    // ticking in another order is the same set
    const same = { ...before, check_moments: ["shift_start" as const] };
    expect(procedurePatchFor(before, same, 3, NOW)).toEqual({});
    expect(procedurePatchFor(before, { ...before, check_moments: [] }, 3, NOW)).toEqual({
      check_when: null,
    });
    // a copy of a check keeps its moments (its `since` is the copy's own creation)
    expect(copyForm(stored, (t) => `${t} (copy)`).check_moments).toEqual([
      "washdown_done",
      "after_stop",
    ]);
  });

  it("Count a check missed after N min (contracts §171.2, 8b): a changed N alone is a patch that keeps `since`; N is a whole number of 5–480, asked only while a moment is on", () => {
    const NOW = 1_750_000_000_000;
    const before = formFromProcedure({
      title: "Guard check",
      operator_check: true,
      checklist: { version: 1, items: ITEMS },
      check_when: { moments: ["shift_start"], since: 1234, missed_min: 30 },
    });
    expect(before).toMatchObject({ check_missed_min: 30, check_since: 1234 });
    // N alone: `since` is the stored one, not now
    const patch = procedurePatchFor(before, { ...before, check_missed_min: 45 }, 1, NOW);
    expect(patch).toEqual({
      check_when: { moments: ["shift_start"], since: 1234, missed_min: 45 },
    });
    expect(procedureSchemaProblem("update", patch)).toBeNull();
    // emptied: the default, so no key
    expect(procedurePatchFor(before, { ...before, check_missed_min: null }, 1, NOW)).toEqual({
      check_when: { moments: ["shift_start"], since: 1234 },
    });
    // the set and N together: `since` moves to now
    expect(
      procedurePatchFor(
        before,
        { ...before, check_moments: ["shift_start", "after_stop"], check_missed_min: 10 },
        1,
        NOW,
      ),
    ).toEqual({
      check_when: { moments: ["shift_start", "after_stop"], since: NOW, missed_min: 10 },
    });
    // no moment: no N to write
    const none = { ...before, check_moments: [], check_since: null, check_missed_min: null };
    expect(procedurePatchFor(none, { ...none, check_missed_min: 45 }, 1, NOW)).toEqual({});
    // a create writes N with its moments
    const made = createProcedurePayload(
      {
        ...emptyProcedureForm(),
        title: "Guard check",
        operator_check: true,
        check_moments: ["shift_start"],
        check_missed_min: 15,
        items: ITEMS,
      },
      PERSON,
      NOW,
    );
    expect(made.check_when).toEqual({ moments: ["shift_start"], since: NOW, missed_min: 15 });
    expect(procedureSchemaProblem("create", made)).toBeNull();
    // the bounds
    const asking = {
      ...emptyProcedureForm(),
      title: "x",
      operator_check: true,
      check_moments: ["shift_start" as const],
      items: ITEMS,
    };
    const problem = (n: number | null) =>
      checkProcedureForm({ ...asking, check_missed_min: n }).fields.check_missed_min;
    for (const n of [null, 5, 60, 480]) expect(problem(n), String(n)).toBeUndefined();
    for (const n of [4, 0, -5, 481, 7.5, Number.NaN]) {
      expect(problem(n), String(n)).toBe("missed_min_invalid");
    }
    // not asked while no moment is ticked or the check is off
    expect(
      checkProcedureForm({ ...asking, check_moments: [], check_missed_min: 3 }).fields,
    ).toEqual({});
    expect(
      checkProcedureForm({ ...asking, operator_check: false, check_missed_min: 3 }).fields,
    ).toEqual({});
  });

  it("Use it as (contracts §172.2): the machine's check by default, a create writes check_kind only for a list with the switch, a flip is a patch of its own and a copy keeps it", () => {
    expect(emptyProcedureForm().check_kind).toBeNull();
    const base = {
      ...emptyProcedureForm(),
      title: "Washdown",
      operator_check: true,
      items: ITEMS,
    };
    // a check writes no kind; a list writes it; a list without the switch writes nothing
    const check = createProcedurePayload(base, PERSON);
    expect(check).not.toHaveProperty("check_kind");
    const list = createProcedurePayload({ ...base, check_kind: "washdown" }, PERSON);
    expect(list.check_kind).toBe("washdown");
    expect(procedureSchemaProblem("create", list)).toBeNull();
    expect(
      createProcedurePayload({ ...base, operator_check: false, check_kind: "washdown" }, PERSON),
    ).not.toHaveProperty("check_kind");
    // the form reads it back; anything but the known kind reads as the machine's check
    expect(formFromProcedure(list).check_kind).toBe("washdown");
    expect(formFromProcedure(check).check_kind).toBeNull();
    expect(formFromProcedure({ check_kind: "rinse" }).check_kind).toBeNull();
    expect(formFromProcedure({ check_kind: null }).check_kind).toBeNull();
    // flipping either way is a patch of its own (no new version); an unchanged kind is not written
    const before = { ...base, site_id: SITE };
    const toList = procedurePatchFor(before, { ...before, check_kind: "washdown" }, 3);
    expect(toList).toEqual({ check_kind: "washdown" });
    expect(procedureSchemaProblem("update", toList)).toBeNull();
    expect(
      procedurePatchFor({ ...before, check_kind: "washdown" }, { ...before, check_kind: null }, 3),
    ).toEqual({ check_kind: null });
    expect(
      procedurePatchFor(
        { ...before, check_kind: "washdown" },
        { ...before, check_kind: "washdown", title: "x" },
        3,
      ),
    ).toEqual({ title: "x" });
    // a copy of a list is a list
    expect(copyForm(list, (t) => `${t} (copy)`).check_kind).toBe("washdown");
    // the minutes are not asked of a list, whose moments hide
    const asking = { ...base, check_moments: ["shift_start" as const], check_missed_min: 3 };
    expect(checkProcedureForm(asking).fields.check_missed_min).toBe("missed_min_invalid");
    expect(checkProcedureForm({ ...asking, check_kind: "washdown" }).fields).toEqual({});
  });

  it("checks: a title and at least one item that is not a section", () => {
    expect(checkProcedureForm(emptyProcedureForm()).fields).toEqual({
      title: "title_required",
      items: "items_required",
    });
    expect(
      checkProcedureForm({ ...emptyProcedureForm(), title: "x", items: ITEMS.slice(0, 1) }).fields
        .items,
    ).toBe("items_required");
    expect(
      checkProcedureForm({
        ...emptyProcedureForm(),
        title: "x",
        items: [{ id: "a", label: " ", kind: "text" }],
      }).items,
    ).toEqual({ a: "item_label_required" });
  });
});

describe("picking and copying a procedure (contracts §53)", () => {
  const checklist = { version: 2, items: ITEMS };
  const all = [
    state("p1", { title: "Zeta", site_id: null, checklist }),
    state("p2", { title: "Alpha", site_id: SITE, checklist }),
    state("p3", { title: "Other site", site_id: OTHER, checklist }),
    state("p4", { title: "Inactive", site_id: null, active: false, checklist }),
    state("p5", { title: "Deleted", site_id: SITE, deleted_at: 1, checklist }),
  ];

  it("a site takes its own and the org-wide active procedures, by title", () => {
    expect(procedureOptions(all, SITE)).toEqual([
      { id: "p2", title: "Alpha", version: 2, orgWide: false },
      { id: "p1", title: "Zeta", version: 2, orgWide: true },
    ]);
  });

  it("counts the live schedules that use one; copies it with its id and title", () => {
    const schedules = [
      { ...state("s1", { procedure_id: "p1" }), entity: "pm_schedule" },
      { ...state("s2", { procedure_id: "p1", active: false }), entity: "pm_schedule" },
      { ...state("s3", { procedure_id: "p1", deleted_at: 1 }), entity: "pm_schedule" },
    ];
    expect(schedulesUsing(schedules, "p1")).toBe(2);
    expect(procedureCopy(all[0] as EditableState)).toEqual({
      version: 2,
      items: ITEMS,
      procedure_id: "p1",
      procedure_title: "Zeta",
    });
    expect(
      procedureCopy(state("p9", { title: "Empty", checklist: { version: 1, items: [] } })),
    ).toBe(null);
  });

  it("a work order's checklist changes only while unanswered and not done or closed", () => {
    expect(checklistEditable("open", false)).toBe(true);
    expect(checklistEditable("in_progress", false)).toBe(true);
    expect(checklistEditable("in_progress", true)).toBe(false);
    expect(checklistEditable("done", false)).toBe(false);
    expect(checklistEditable("closed", false)).toBe(false);
  });
});
