// Contracts §81.1: a person's hours per week and the organization's default and working days —
// the readers, the Zod bounds, and the matrix: a manager sets `weekly_capacity_min` (that field
// alone) on a person of a site where they are a manager; the rest of a person row stays the
// administrator's and the person's own personal fields. The oracle of the property judges the
// manager by `roleAt(actor, site)` over the person's sites, never by `actor.role`.

import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  dayCapacityMin,
  WEEKLY_CAPACITY_HOURS_DEFAULT,
  WEEKLY_CAPACITY_MIN_MAX,
  WORK_DAYS_DEFAULT,
  weeklyCapacityHoursOf,
  weeklyCapacityMinOf,
  workDaysOf,
} from "../src/capacity.ts";
import { type Actor, canWrite, type ReadContext, type Row, roleAt } from "../src/permissions.ts";
import { ROLES } from "../src/tables/people.ts";
import { OrgSettingsSchema } from "../src/zod/core.ts";
import type { Role } from "../src/zod/enums.ts";
import { PersonInsertSchema, PersonUpdateSchema } from "../src/zod/people.ts";
import { actor, IDS, ROWS, siteActor, T0 } from "./helpers.ts";

const SITE_C = "01SITECNOTAFIXTURESITE0000";

describe("capacity readers (contracts §81.1)", () => {
  it("defaults to 40 hours over Monday–Friday", () => {
    expect(WEEKLY_CAPACITY_HOURS_DEFAULT).toBe(40);
    expect(weeklyCapacityHoursOf(null)).toBe(40);
    expect(weeklyCapacityHoursOf({})).toBe(40);
    expect(weeklyCapacityHoursOf({ weekly_capacity_hours: 37.5 })).toBe(37.5);
    expect(weeklyCapacityHoursOf({ weekly_capacity_hours: 0 })).toBe(0);
    expect(weeklyCapacityHoursOf({ weekly_capacity_hours: 169 })).toBe(40);
    expect(weeklyCapacityHoursOf({ weekly_capacity_hours: "40" })).toBe(40);
    expect(workDaysOf(undefined)).toEqual([...WORK_DAYS_DEFAULT]);
    expect(workDaysOf({ work_days: [6, 1, 2] })).toEqual([1, 2, 6]);
    expect(workDaysOf({ work_days: [] })).toEqual([1, 2, 3, 4, 5]);
    expect(workDaysOf({ work_days: [1, 1] })).toEqual([1, 2, 3, 4, 5]);
    expect(workDaysOf({ work_days: [0, 8] })).toEqual([1, 2, 3, 4, 5]);
  });

  it("the person's own minutes win, 0 included; else the organization's hours", () => {
    expect(weeklyCapacityMinOf(null, null)).toBe(2400);
    expect(weeklyCapacityMinOf(undefined, { weekly_capacity_hours: 37.5 })).toBe(2250);
    expect(weeklyCapacityMinOf(600, { weekly_capacity_hours: 37.5 })).toBe(600);
    expect(weeklyCapacityMinOf(0, null)).toBe(0);
    expect(weeklyCapacityMinOf(-5, null)).toBe(2400);
    expect(weeklyCapacityMinOf(WEEKLY_CAPACITY_MIN_MAX + 1, null)).toBe(2400);
  });

  it("a day's capacity is the week shared by the working days, 0 on the others", () => {
    const days = [1, 2, 3, 4, 5];
    expect(dayCapacityMin(2400, 1, days)).toBe(480);
    expect(dayCapacityMin(2400, 6, days)).toBe(0);
    expect(dayCapacityMin(600, 3, days)).toBe(120);
    expect(dayCapacityMin(600, 3, [])).toBe(0);
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: WEEKLY_CAPACITY_MIN_MAX }),
        fc.uniqueArray(fc.integer({ min: 1, max: 7 }), { minLength: 1, maxLength: 7 }),
        (week, work) => {
          let sum = 0;
          for (let d = 1; d <= 7; d += 1) sum += dayCapacityMin(week, d, work);
          return Math.abs(sum - week) < 1e-6;
        },
      ),
    );
  });
});

describe("Zod: weekly_capacity_min, weekly_capacity_hours, work_days (contracts §81.1)", () => {
  const base = { id: IDS.technician, name: "Tom Tech", created_at: T0, updated_at: T0 };
  it("person.weekly_capacity_min is an integer 0–10 080 or null", () => {
    for (const ok of [0, 600, 2400, WEEKLY_CAPACITY_MIN_MAX, null]) {
      expect(PersonInsertSchema.safeParse({ ...base, weekly_capacity_min: ok }).success).toBe(true);
      expect(
        PersonUpdateSchema.safeParse({ weekly_capacity_min: ok, updated_at: T0 + 1 }).success,
      ).toBe(true);
    }
    for (const bad of [-1, WEEKLY_CAPACITY_MIN_MAX + 1, 2.5, "600"]) {
      expect(PersonInsertSchema.safeParse({ ...base, weekly_capacity_min: bad }).success).toBe(
        false,
      );
    }
  });

  it("org settings take the hours 0–168 and distinct ISO weekdays", () => {
    const ok = [
      { weekly_capacity_hours: 40 },
      { weekly_capacity_hours: 37.5 },
      { weekly_capacity_hours: 0 },
      { work_days: [1, 2, 3, 4, 5] },
      { work_days: [7] },
      { weekly_capacity_hours: 168, work_days: [1, 2, 3, 4, 5, 6, 7] },
    ];
    for (const s of ok) expect(OrgSettingsSchema.safeParse(s).success).toBe(true);
    const bad = [
      { weekly_capacity_hours: -1 },
      { weekly_capacity_hours: 169 },
      { weekly_capacity_hours: "40" },
      { work_days: [] },
      { work_days: [0] },
      { work_days: [8] },
      { work_days: [1, 1] },
      { work_days: [1.5] },
    ];
    for (const s of bad) expect(OrgSettingsSchema.safeParse(s).success).toBe(false);
  });
});

/** The person rows' sites: the technician and the outsider at A, the operator at A and B. */
const PERSON_SITES: Record<string, string[]> = {
  [IDS.technician]: [IDS.siteA],
  [IDS.otherPerson]: [IDS.siteB],
  [IDS.operator]: [IDS.siteA, IDS.siteB],
  [IDS.manager]: [IDS.siteA],
};
const CTX: ReadContext = { personSites: (id) => PERSON_SITES[id] ?? [] };
const PERSONS: Row[] = [
  ROWS.personTechnician,
  ROWS.personOther,
  ROWS.personOperator,
  { ...ROWS.personTechnician, id: IDS.manager, name: "Mia Manager" },
];

describe("the matrix: who sets the hours per week (contracts §81.1)", () => {
  it("unit cases", () => {
    const m = actor("manager", [IDS.siteA]);
    const tom = ROWS.personTechnician;
    const capacity = { weekly_capacity_min: 600, updated_at: T0 + 1 };
    expect(canWrite(m, "person", "update", tom, capacity, CTX).ok).toBe(true);
    // a manager writes nothing else of a person, nor the hours of someone outside their sites
    expect(canWrite(m, "person", "update", tom, { ...capacity, hourly_rate: 35 }, CTX).ok).toBe(
      false,
    );
    expect(canWrite(m, "person", "update", ROWS.personOther, capacity, CTX).ok).toBe(false);
    // per-site: a manager at B only, Tom at A only — refused
    const mb = siteActor(IDS.manager, { [IDS.siteA]: "technician", [IDS.siteB]: "manager" });
    expect(canWrite(mb, "person", "update", tom, capacity, CTX).ok).toBe(false);
    expect(canWrite(mb, "person", "update", ROWS.personOther, capacity, CTX).ok).toBe(true);
    // technicians and operators never, not even their own
    const t = actor("technician", [IDS.siteA]);
    expect(canWrite(t, "person", "update", tom, capacity, CTX).ok).toBe(false);
    expect(canWrite(t, "person", "update", tom, { name: "Tom T." }, CTX).ok).toBe(true);
    // an admin, always; a manager's own hours, yes
    expect(canWrite(actor("admin"), "person", "update", tom, capacity, CTX).ok).toBe(true);
    const me = { ...tom, id: IDS.manager };
    expect(canWrite(m, "person", "update", me, capacity, CTX).ok).toBe(true);
    expect(canWrite(m, "person", "update", me, { ...capacity, name: "Mia" }, CTX).ok).toBe(false);
    // never a create or a delete
    expect(
      canWrite(m, "person", "create", { ...tom, weekly_capacity_min: 600 }, undefined, CTX).ok,
    ).toBe(false);
    expect(canWrite(m, "person", "delete", tom, undefined, CTX).ok).toBe(false);
  });

  it("property: allowed ⇔ admin, or a manager by roleAt at one of the person's sites writing the hours alone, or the person's own personal fields", () => {
    const arbSiteRole = fc.option(fc.constantFrom(...ROLES), { nil: undefined });
    const arbActor: fc.Arbitrary<Actor> = fc
      .record({
        person: fc.constantFrom(IDS.technician, IDS.manager, IDS.operator, IDS.otherPerson),
        a: arbSiteRole,
        b: arbSiteRole,
        c: arbSiteRole,
      })
      .map(({ person, a, b, c }) => {
        const roles: Record<string, Role> = {};
        if (a) roles[IDS.siteA] = a;
        if (b) roles[IDS.siteB] = b;
        if (c) roles[SITE_C] = c;
        return siteActor(person, roles);
      });
    const FIELDS = ["weekly_capacity_min", "name", "email", "hourly_rate", "locale"] as const;
    const VALUES: Record<(typeof FIELDS)[number], unknown> = {
      weekly_capacity_min: 600,
      name: "Renamed",
      email: "x@example.com",
      hourly_rate: 35,
      locale: "en-GB",
    };
    const arbPatch = fc
      .uniqueArray(fc.constantFrom(...FIELDS), { minLength: 1, maxLength: 3 })
      .map((keys) => ({
        ...Object.fromEntries(keys.map((k) => [k, VALUES[k]])),
        updated_at: T0 + 1,
      }));
    fc.assert(
      fc.property(
        arbActor,
        fc.constantFrom(...PERSONS),
        arbPatch,
        fc.constantFrom("update", "create", "delete") as fc.Arbitrary<
          "update" | "create" | "delete"
        >,
        (a, row, patch, action) => {
          if (a.site_ids.length === 0) return true;
          const d = canWrite(
            a,
            "person",
            action,
            action === "create" ? { ...row, ...patch } : row,
            action === "update" ? patch : undefined,
            CTX,
          );
          const keys = Object.keys(patch).filter((k) => k !== "updated_at");
          const admin = a.role === "admin";
          const managesPerson = (PERSON_SITES[String(row.id)] ?? []).some(
            (s) => roleAt(a, s) === "manager",
          );
          const capacityOnly = keys.every((k) => k === "weekly_capacity_min");
          const selfPersonal =
            row.id === a.person_id && keys.every((k) => ["name", "email", "locale"].includes(k));
          const expected =
            admin || (action === "update" && ((managesPerson && capacityOnly) || selfPersonal));
          return d.ok === expected;
        },
      ),
      { numRuns: 2000 },
    );
  });
});
