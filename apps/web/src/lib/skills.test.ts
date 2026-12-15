// Contracts §87: the skill helpers and the warning on assigning. Unit cases for the deciding
// certificate, the states and the three warnings; properties: the warning names exactly the
// required skills without a certificate valid through the due date (a slow oracle), adding a valid
// certificate never adds a warning, and **the warning never blocks** — a bulk Assignee change
// (`planBulk`) and a Team week drop (`dropPatch`) write the same ops whatever the certificates say,
// while `bulkSkillWarnings` names the rows it changes that lack one.

import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { planBulk } from "./bulk.ts";
import { dropPatch } from "./calendar.ts";
import {
  bestCertification,
  bulkSkillWarnings,
  type CertRow,
  certState,
  daysBetween,
  formatCalendarDate,
  type SkillRow,
  skillNameProblem,
  skillsFromText,
  skillsText,
  skillWarnings,
  type WarningData,
  warningsFor,
} from "./skills.ts";

const ANN = "01J000000000000000000000A1";
const BOB = "01J000000000000000000000B1";
const FORK = "01J000000000000000000000S1";
const WELD = "01J000000000000000000000S2";
const LOTO = "01J000000000000000000000S3";
const SITE = "01J00000000000000000000001";

const skill = (id: string, name: string, extra: Partial<SkillRow> = {}): SkillRow => ({
  id,
  site_id: null,
  name,
  deleted: false,
  ...extra,
});
const SKILLS = new Map<string, SkillRow>([
  [FORK, skill(FORK, "Forklift")],
  [WELD, skill(WELD, "Welding")],
  [LOTO, skill(LOTO, "LOTO", { deleted: true })],
]);

let n = 0;
const cert = (person: string, skillId: string, until: string | null, deleted = false): CertRow => ({
  id: `01J0000000000000000000C${String(++n).padStart(3, "0")}`,
  person_id: person,
  skill_id: skillId,
  valid_until: until,
  note: null,
  deleted,
});

describe("certificates (contracts §87.1)", () => {
  it("the deciding certificate lasts longest: no expiry beats a date, a later date an earlier one", () => {
    const old = cert(ANN, FORK, "2026-03-03");
    const renewed = cert(ANN, FORK, "2028-03-03");
    expect(bestCertification([old, renewed], ANN, FORK)?.id).toBe(renewed.id);
    const forever = cert(ANN, FORK, null);
    expect(bestCertification([old, forever, renewed], ANN, FORK)?.id).toBe(forever.id);
    expect(bestCertification([old, cert(ANN, FORK, null, true)], ANN, FORK)?.id).toBe(old.id);
    expect(bestCertification([old], BOB, FORK)).toBeNull();
  });

  it("states on a day: valid, expiring within 30 days, expired before the day", () => {
    expect(certState(null, "2026-10-02")).toBe("valid");
    expect(certState("2026-11-01", "2026-10-02")).toBe("expiring");
    expect(certState("2026-11-02", "2026-10-02")).toBe("valid");
    expect(certState("2026-10-02", "2026-10-02")).toBe("expiring");
    expect(certState("2026-10-01", "2026-10-02")).toBe("expired");
    expect(daysBetween("2026-10-02", "2026-11-01")).toBe(30);
    expect(formatCalendarDate("2027-03-03", "en-US")).toBe("Mar 3, 2027");
    expect(formatCalendarDate("not a date", "en-US")).toBe("not a date");
  });

  it("names: unique per scope in any case; the form's list encoding round-trips", () => {
    const all = [...SKILLS.values()];
    expect(skillNameProblem(" forklift ", all, null, null)).toBe("taken");
    expect(skillNameProblem("Forklift", all, SITE, null)).toBeNull();
    expect(skillNameProblem("Forklift", all, null, FORK)).toBeNull();
    expect(skillNameProblem("LOTO", all, null, null)).toBeNull(); // a deleted one frees it
    expect(skillNameProblem("  ", all, null, null)).toBe("empty");
    expect(skillsFromText(skillsText([FORK, WELD]))).toEqual([FORK, WELD]);
    expect(skillsFromText(` ${FORK},,${FORK}, ${WELD}`)).toEqual([FORK, WELD]);
  });
});

describe("the warning on assigning (contracts §87.2)", () => {
  const base = { certs: [] as CertRow[], skills: SKILLS, today: "2026-10-02", dueDate: null };

  it("missing, expired (with its date) and ending before the due date; a deleted skill says nothing", () => {
    const certs = [cert(ANN, FORK, "2026-03-03"), cert(ANN, WELD, "2026-10-10")];
    expect(skillWarnings({ ...base, certs, personId: ANN, required: [FORK, WELD, LOTO] })).toEqual([
      { skill_id: FORK, skill: "Forklift", reason: "expired", valid_until: "2026-03-03" },
    ]);
    expect(
      skillWarnings({
        ...base,
        certs,
        personId: ANN,
        required: [WELD],
        dueDate: "2026-10-20",
      }),
    ).toEqual([
      { skill_id: WELD, skill: "Welding", reason: "ends_before_due", valid_until: "2026-10-10" },
    ]);
    expect(skillWarnings({ ...base, certs, personId: BOB, required: [FORK] })).toEqual([
      { skill_id: FORK, skill: "Forklift", reason: "missing", valid_until: null },
    ]);
    expect(skillWarnings({ ...base, certs, personId: null, required: [FORK] })).toEqual([]);
  });

  it("someone who cannot know the person's certificates is never warned", () => {
    const data: WarningData = { certs: [], skills: SKILLS, knows: () => false };
    expect(warningsFor(data, ANN, [FORK], "UTC", null)).toEqual([]);
    const knows: WarningData = { ...data, knows: () => true };
    expect(warningsFor(knows, ANN, [FORK], "UTC", null)).toHaveLength(1);
  });

  const arbDate = fc
    .integer({ min: 0, max: 800 })
    .map((d) => new Date(Date.UTC(2025, 0, 1) + d * 86_400_000).toISOString().slice(0, 10));
  const arbCerts = fc.array(
    fc.record({
      person: fc.constantFrom(ANN, BOB),
      skill: fc.constantFrom(FORK, WELD, LOTO),
      until: fc.option(arbDate, { nil: null }),
      deleted: fc.boolean(),
    }),
    { maxLength: 8 },
  );
  const toCerts = (
    list: Array<{ person: string; skill: string; until: string | null; deleted: boolean }>,
  ) => list.map((c) => cert(c.person, c.skill, c.until, c.deleted));

  it("property: a warning for exactly the live required skills with no certificate valid through the due date", () => {
    fc.assert(
      fc.property(
        arbCerts,
        fc.subarray([FORK, WELD, LOTO]),
        arbDate,
        fc.option(arbDate, { nil: null }),
        fc.constantFrom(ANN, BOB),
        (list, required, today, due, person) => {
          const certs = toCerts(list);
          const got = skillWarnings({
            certs,
            skills: SKILLS,
            today,
            dueDate: due,
            personId: person,
            required,
          }).map((w) => w.skill_id);
          // the slow oracle: some live certificate of the person lasts through max(today, due)
          const need = due !== null && due > today ? due : today;
          const expected = required.filter(
            (s) =>
              !SKILLS.get(s)?.deleted &&
              !certs.some(
                (c) =>
                  !c.deleted &&
                  c.person_id === person &&
                  c.skill_id === s &&
                  (c.valid_until === null || c.valid_until >= need),
              ),
          );
          return JSON.stringify(got) === JSON.stringify(expected);
        },
      ),
      { numRuns: 1000 },
    );
  });

  it("property: adding a valid certificate never adds a warning", () => {
    fc.assert(
      fc.property(
        arbCerts,
        fc.subarray([FORK, WELD]),
        arbDate,
        fc.constantFrom(FORK, WELD),
        fc.option(arbDate, { nil: null }),
        (list, required, today, skillId, until) => {
          const certs = toCerts(list);
          const input = { skills: SKILLS, today, dueDate: null, personId: ANN, required };
          const before = skillWarnings({ ...input, certs }).map((w) => w.skill_id);
          const after = skillWarnings({
            ...input,
            certs: [...certs, cert(ANN, skillId, until)],
          }).map((w) => w.skill_id);
          return after.every((s) => before.includes(s));
        },
      ),
      { numRuns: 500 },
    );
  });

  it("property: the warning never blocks — the bulk Assignee plan and the Team week drop write the same ops whatever the certificates", () => {
    const actor = { person_id: BOB, role: "manager" as const, site_ids: [SITE] };
    fc.assert(
      fc.property(
        arbCerts,
        arbCerts,
        fc.array(fc.subarray([FORK, WELD]), { minLength: 1, maxLength: 6 }),
        fc.constantFrom(ANN, BOB),
        (one, two, requiredPerRow, person) => {
          const rows = requiredPerRow.map((required, i) => ({
            id: `01J00000000000000000000W${String(i).padStart(2, "0")}`,
            fields: {
              site_id: SITE,
              status: "open",
              title: "Pallet move",
              assignee_id: null,
              required_skill_ids: required,
              due_at: Date.UTC(2026, 9, 10),
            },
            zone: "UTC",
          }));
          const ctx = {
            now: Date.UTC(2026, 9, 2),
            personId: BOB,
            isMember: () => true,
            teamFits: () => true,
          };
          const plan = planBulk(rows, { field: "assignee", person }, actor, ctx);
          // every row changes, none is skipped for a missing certificate
          if (plan.skips.length !== 0 || plan.changes.length !== rows.length) return false;
          const changed = new Set(plan.changes.map((c) => c.id));
          const data = (list: typeof one): WarningData => ({
            certs: toCerts(list),
            skills: SKILLS,
            knows: () => true,
          });
          const w1 = bulkSkillWarnings(rows, changed, person, data(one), ctx.now);
          const w2 = bulkSkillWarnings(rows, changed, person, data(two), ctx.now);
          // warnings only name changed rows; the plan was built before and without them
          const named = [...w1, ...w2].every((w) => changed.has(w.id));
          const drop = rows.map((r) =>
            dropPatch(
              { due: r.fields.due_at, assigneeId: null, helperIds: [] },
              { day: "2026-10-12", person },
              "UTC",
            ),
          );
          return named && drop.every((p) => p?.assignee_id === person);
        },
      ),
      { numRuns: 300 },
    );
  });
});
