// The work order form as pure functions (contracts §20): form ↔ payload, the patch an edit sends
// (exactly the changed fields), the checks, and the due date as the end of a day in the site's
// timezone. Property tests with fast-check.

import { PRIORITIES, parsePayload, REQUIRE_SCAN, WO_TYPES } from "@lkup/schema";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  checkWoForm,
  createPayload,
  dateInZone,
  emptyWoForm,
  endOfDayMs,
  formFromRecord,
  patchFor,
  safeZone,
  schemaProblem,
  type WoFormValues,
} from "./wo-form.ts";

const ZONES = [
  "UTC",
  "America/Los_Angeles",
  "America/New_York",
  "America/Mexico_City",
  "America/Sao_Paulo",
  "Europe/Madrid",
  "Asia/Kolkata",
  "Asia/Kathmandu",
  "Australia/Lord_Howe",
  "Pacific/Auckland",
] as const;

const SITE = "01J00000000000000000000001";
const SITE_B = "01J00000000000000000000002";
const ASSET = "01J000000000000000000000A1";
const PERSON = "01J000000000000000000000P1";
const CATEGORY = "01J000000000000000000000C1";
const PROCEDURE = "01J000000000000000000000R1";
const TEAM = "01J000000000000000000000T1";
const SKILL = "01J000000000000000000000S1";
const SKILL_B = "01J000000000000000000000S2";

const dateArb = fc
  .date({
    min: new Date(Date.UTC(2000, 0, 1)),
    max: new Date(Date.UTC(2090, 11, 31)),
    noInvalidDate: true,
  })
  .map((d) => d.toISOString().slice(0, 10));

const formArb: fc.Arbitrary<WoFormValues> = fc.record({
  title: fc.string({ minLength: 1, maxLength: 40 }).filter((s) => s.trim() !== ""),
  description: fc.oneof(fc.constant(""), fc.string({ maxLength: 80 })),
  asset_id: fc.constantFrom("", ASSET),
  site_id: fc.constantFrom(SITE, SITE_B),
  type: fc.constantFrom(...WO_TYPES),
  priority: fc.constantFrom(...PRIORITIES),
  assignee_id: fc.constantFrom("", PERSON),
  due_date: fc.oneof(fc.constant(""), dateArb),
  category_id: fc.constantFrom("", CATEGORY),
  procedure_id: fc.constantFrom("", PROCEDURE),
  // contracts §64: none or h:mm as the form shows it (minutes typed read back as h:mm)
  estimate: fc.constantFrom("", "0:45", "1:30", "2:05"),
  // contracts §69.2: none or a team
  team_id: fc.constantFrom("", TEAM),
  // Contracts §87.1: the required skills, in the form's encoding.
  required_skills: fc.constantFrom("", SKILL, `${SKILL},${SKILL_B}`),
  // contracts §89.2: the label scan it asks for
  require_scan: fc.constantFrom(...REQUIRE_SCAN),
});

/** What the record holds after a create or a patch: the payload's columns. */
function applyPatch(fields: Record<string, unknown>, patch: Record<string, unknown>) {
  return { ...fields, ...patch };
}

describe("due date in the site's timezone", () => {
  it("the end of the chosen day: the same date there, and one millisecond later the next day", () => {
    fc.assert(
      fc.property(dateArb, fc.constantFrom(...ZONES), (date, zone) => {
        const end = endOfDayMs(date, zone);
        expect(end).not.toBeNull();
        expect(dateInZone(end as number, zone)).toBe(date);
        expect(dateInZone((end as number) + 1, zone)).not.toBe(date);
        expect(dateInZone((end as number) + 1, zone) > date).toBe(true);
      }),
      { numRuns: 300 },
    );
  });

  it("a clock change at midnight: the repeated last hour, the missing midnight", () => {
    // São Paulo left daylight time at 00:00 on 2007-02-25: 23:00–23:59 of the 24th ran twice.
    expect(endOfDayMs("2007-02-24", "America/Sao_Paulo")).toBe(
      Date.UTC(2007, 1, 25, 2, 59, 59, 999),
    );
    // …and entered it at 00:00 on 2018-11-04: that day began at 01:00 (−02).
    expect(endOfDayMs("2018-11-03", "America/Sao_Paulo")).toBe(
      Date.UTC(2018, 10, 4, 2, 59, 59, 999),
    );
  });

  it("known instants", () => {
    expect(endOfDayMs("2026-09-26", "UTC")).toBe(Date.UTC(2026, 8, 26, 23, 59, 59, 999));
    // Los Angeles is UTC−7 in September (daylight time)
    expect(endOfDayMs("2026-09-26", "America/Los_Angeles")).toBe(
      Date.UTC(2026, 8, 27, 6, 59, 59, 999),
    );
    // Madrid is UTC+1 in January
    expect(endOfDayMs("2026-01-15", "Europe/Madrid")).toBe(Date.UTC(2026, 0, 15, 22, 59, 59, 999));
    expect(endOfDayMs("2026-13-01", "UTC")).toBeNull();
    expect(endOfDayMs("26-09-2026", "UTC")).toBeNull();
    expect(endOfDayMs("", "UTC")).toBeNull();
  });

  it("an unknown timezone falls back to UTC", () => {
    expect(safeZone("Mars/Olympus")).toBe("UTC");
    expect(safeZone(null)).toBe("UTC");
    expect(safeZone("Europe/Madrid")).toBe("Europe/Madrid");
    expect(endOfDayMs("2026-09-26", "Mars/Olympus")).toBe(endOfDayMs("2026-09-26", "UTC"));
  });
});

describe("form ↔ payload", () => {
  it("create: status open, filled fields only, and it passes the create schema", () => {
    fc.assert(
      fc.property(formArb, fc.constantFrom(...ZONES), (values, zone) => {
        const payload = createPayload(values, zone);
        expect(payload.status).toBe("open");
        expect(payload.title).toBe(values.title.trim());
        expect("asset_id" in payload).toBe(values.asset_id !== "");
        expect("assignee_id" in payload).toBe(values.assignee_id !== "");
        expect("due_at" in payload).toBe(values.due_date !== "");
        expect("category_id" in payload).toBe(values.category_id !== "");
        expect("procedure_id" in payload).toBe(values.procedure_id !== "");
        expect("estimate_min" in payload).toBe(values.estimate !== "");
        expect("require_scan" in payload).toBe(values.require_scan !== "none");
        expect("description" in payload).toBe(values.description.trim() !== "");
        expect(Object.values(payload)).not.toContain(null);
        expect(schemaProblem("create", payload)).toBeNull();
        // the form reads back what it wrote
        const back = formFromRecord(payload, zone);
        expect(back).toEqual({
          ...values,
          title: values.title.trim(),
          description: values.description.trim(),
        });
      }),
      { numRuns: 200 },
    );
  });

  it("a record's form, edited, patches exactly the changed fields and reproduces the edit", () => {
    fc.assert(
      fc.property(formArb, formArb, fc.constantFrom(...ZONES), (before, after, zone) => {
        const record = createPayload(before, zone);
        const opened = formFromRecord(record, zone);
        const patch = patchFor(opened, after, zone);
        const changed = (Object.keys(opened) as Array<keyof WoFormValues>).filter((k) =>
          k === "title" || k === "description"
            ? opened[k].trim() !== after[k].trim()
            : opened[k] !== after[k],
        );
        const column = (k: keyof WoFormValues) =>
          k === "due_date"
            ? "due_at"
            : k === "estimate"
              ? "estimate_min"
              : k === "required_skills"
                ? "required_skill_ids"
                : k;
        expect(Object.keys(patch).sort()).toEqual(changed.map(column).sort());
        if (Object.keys(patch).length > 0) expect(schemaProblem("update", patch)).toBeNull();
        const reopened = formFromRecord(applyPatch(record, patch), zone);
        expect(reopened).toEqual({
          ...after,
          title: after.title.trim(),
          description: after.description.trim(),
        });
      }),
      { numRuns: 300 },
    );
  });

  it("an untouched form is an empty patch, and a cleared field becomes null", () => {
    const record = {
      title: "Pump",
      description: "Noise",
      site_id: SITE,
      asset_id: ASSET,
      assignee_id: PERSON,
      type: "corrective",
      priority: "high",
      due_at: endOfDayMs("2026-10-01", "UTC"),
      status: "in_progress",
      number: "WO-7",
    };
    const opened = formFromRecord(record, "UTC");
    expect(patchFor(opened, opened, "UTC")).toEqual({});
    expect(patchFor(opened, { ...opened, title: "  Pump " }, "UTC")).toEqual({});
    expect(
      patchFor(opened, { ...opened, description: "", assignee_id: "", due_date: "" }, "UTC"),
    ).toEqual({ description: null, assignee_id: null, due_at: null });
    expect(patchFor(opened, { ...opened, priority: "critical" }, "UTC")).toEqual({
      priority: "critical",
    });
    // a category is one field of the patch, and clearing it writes null (contracts §28)
    expect(patchFor(opened, { ...opened, category_id: CATEGORY }, "UTC")).toEqual({
      category_id: CATEGORY,
    });
    const categorized = formFromRecord({ ...record, category_id: CATEGORY }, "UTC");
    expect(categorized.category_id).toBe(CATEGORY);
    expect(patchFor(categorized, { ...categorized, category_id: "" }, "UTC")).toEqual({
      category_id: null,
    });
    // status is never part of the form
    expect(Object.keys(opened)).not.toContain("status");
    // contracts §64: the estimate as h:mm or minutes; the same minutes typed otherwise is no edit
    expect(patchFor(opened, { ...opened, estimate: "90" }, "UTC")).toEqual({ estimate_min: 90 });
    const estimated = formFromRecord({ ...record, estimate_min: 90 }, "UTC");
    expect(estimated.estimate).toBe("1:30");
    expect(patchFor(estimated, { ...estimated, estimate: " 90 " }, "UTC")).toEqual({});
    expect(patchFor(estimated, { ...estimated, estimate: "" }, "UTC")).toEqual({
      estimate_min: null,
    });
    expect(checkWoForm({ ...estimated, estimate: "1.5" }).estimate).toBe("estimate_invalid");
    expect(checkWoForm({ ...estimated, estimate: "168:01" }).estimate).toBe("estimate_invalid");
    expect(checkWoForm({ ...estimated, estimate: "168:00" }).estimate).toBeUndefined();
  });

  it("a due date that is not the end of a day survives an edit of another field", () => {
    const noon = Date.UTC(2026, 9, 1, 12, 0, 0);
    const opened = formFromRecord({ title: "x", site_id: SITE, due_at: noon }, "UTC");
    expect(opened.due_date).toBe("2026-10-01");
    expect(patchFor(opened, { ...opened, title: "y" }, "UTC")).toEqual({ title: "y" });
  });
});

describe("checks", () => {
  it("title required and at most 200, description at most 20 000, a site, a valid date", () => {
    const base = { ...emptyWoForm(SITE), title: "Pump" };
    expect(checkWoForm(base)).toEqual({});
    expect(checkWoForm({ ...base, title: "   " })).toEqual({ title: "title_required" });
    expect(checkWoForm({ ...base, title: "x".repeat(201) })).toEqual({ title: "title_too_long" });
    expect(checkWoForm({ ...base, title: "x".repeat(200) })).toEqual({});
    expect(checkWoForm({ ...base, description: "d".repeat(20_001) })).toEqual({
      description: "description_too_long",
    });
    expect(checkWoForm({ ...base, site_id: "" })).toEqual({ site_id: "site_required" });
    expect(checkWoForm({ ...base, due_date: "2026-02-31x" })).toEqual({ due_date: "due_invalid" });
  });

  it("whatever passes the checks passes the schema the authority uses", () => {
    fc.assert(
      fc.property(formArb, (values) => {
        if (Object.keys(checkWoForm(values)).length > 0) return;
        const payload = createPayload(values, "UTC");
        const result = parsePayload("work_order", "create", {
          id: "01J0000000000000000000W001",
          created_at: 1,
          updated_at: 1,
          ...payload,
        });
        expect(result.ok).toBe(true);
      }),
    );
  });
});
