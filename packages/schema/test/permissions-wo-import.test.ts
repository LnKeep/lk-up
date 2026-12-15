// Contracts §82: the work order import in the matrix. The fields of imported history —
// `external_ref`, `reported_at`, `import_file` (`WO_IMPORT_FIELDS`) — are written only by a
// manager and up at the work order's site: a create that sets one, an update that names one. A
// create or an update without them is decided exactly as before §82. Property tests (CLAUDE.md:
// the matrix has fast-check tests) check it against an oracle built on `roleAt(actor, site)` with
// per-site roles and viewers (§68), never `actor.role`.

import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  type Actor,
  canWrite,
  type Row,
  roleAt,
  roleAtLeast,
  type WriteAction,
} from "../src/permissions.ts";
import { ROLES } from "../src/tables/people.ts";
import type { Role } from "../src/zod/enums.ts";
import { WO_IMPORT_FIELDS } from "../src/zod/work.ts";
import { actor, CTX, IDS, ROWS, siteActor, T0 } from "./helpers.ts";

const SITE_C = "01SITECNOTAFIXTURESITE0000";
const PEOPLE = [IDS.operator, IDS.technician, IDS.manager, IDS.admin, IDS.viewer, IDS.otherPerson];
const arbPerson = fc.constantFrom(...PEOPLE);
const arbSiteRole = fc.option(fc.constantFrom(...ROLES), { nil: undefined });

/** A person with a random role (or none) at A, B and C; also the single-role actor of before §68. */
const arbActor: fc.Arbitrary<Actor> = fc.oneof(
  fc
    .record({ person: arbPerson, a: arbSiteRole, b: arbSiteRole, c: arbSiteRole })
    .filter(({ a, b, c }) => a !== undefined || b !== undefined || c !== undefined)
    .map(({ person, a, b, c }) => {
      const roles: Record<string, Role> = {};
      if (a) roles[IDS.siteA] = a;
      if (b) roles[IDS.siteB] = b;
      if (c) roles[SITE_C] = c;
      return siteActor(person, roles);
    }),
  fc.record({
    person_id: arbPerson,
    role: fc.constantFrom(...ROLES),
    site_ids: fc.subarray([IDS.siteA, IDS.siteB, SITE_C], { minLength: 1 }),
  }),
);

const WOS = ["woMine", "woTheirs", "woHelped", "woSiteB"] as const;

/** Some of the import fields with a value each. */
const arbImported = fc.subarray([...WO_IMPORT_FIELDS], { minLength: 1 }).map((keys) => {
  const out: Record<string, unknown> = {};
  for (const k of keys) {
    out[k] = k === "reported_at" ? T0 - 86_400_000 : k === "external_ref" ? "MX-1042" : "a.csv";
  }
  return out;
});

describe("work order import fields in the matrix (contracts §82)", () => {
  it("fixtures: a manager creates imported history; a technician's create or edit naming it is refused", () => {
    const m = actor("manager");
    const t = actor("technician");
    const row = { ...ROWS.woTheirs, external_ref: "MX-1", status: "closed", reported_at: T0 };
    expect(canWrite(m, "work_order", "create", row).ok).toBe(true);
    expect(canWrite(t, "work_order", "create", row)).toEqual({
      ok: false,
      reason: "technician may not set external_ref, reported_at on a work order",
    });
    // the technician's create without them is as before
    expect(canWrite(t, "work_order", "create", ROWS.woTheirs).ok).toBe(true);
    // an edit of an imported work order that does not name the fields is as before
    expect(canWrite(t, "work_order", "update", row, { title: "x" }, CTX).ok).toBe(true);
    expect(canWrite(t, "work_order", "update", row, { external_ref: "MX-2" }, CTX).ok).toBe(false);
    // per site: a manager on B only is a technician on A
    const mb = siteActor(IDS.manager, { [IDS.siteA]: "technician", [IDS.siteB]: "manager" });
    expect(canWrite(mb, "work_order", "create", row).ok).toBe(false);
    expect(canWrite(mb, "work_order", "create", { ...ROWS.woSiteB, external_ref: "X" }).ok).toBe(
      true,
    );
  });

  it("a create or an update naming an import field is allowed exactly to a manager and up at the site who may write it otherwise", () => {
    fc.assert(
      fc.property(
        arbActor,
        fc.constantFrom(...WOS),
        arbImported,
        fc.constantFrom<WriteAction>("create", "update"),
        (a, key, imported, action) => {
          const row = ROWS[key] as Row;
          const site = row.site_id as string;
          const withFields = action === "create" ? { ...row, ...imported } : row;
          const patch = action === "update" ? { ...imported, updated_at: T0 + 1 } : undefined;
          const plain = canWrite(
            a,
            "work_order",
            action,
            row,
            action === "update" ? { title: "x", updated_at: T0 + 1 } : undefined,
            CTX,
          ).ok;
          const expected = plain && roleAtLeast(roleAt(a, site), "manager");
          const d = canWrite(a, "work_order", action, withFields, patch, CTX);
          return d.ok === expected && (d.ok || d.reason.length > 0);
        },
      ),
      { numRuns: 1000 },
    );
  });

  it("fields set to null on a create change nothing (an ordinary form's payload)", () => {
    fc.assert(
      fc.property(arbActor, fc.constantFrom(...WOS), (a, key) => {
        const row = ROWS[key] as Row;
        const nulls = { external_ref: null, reported_at: null, import_file: null };
        return (
          canWrite(a, "work_order", "create", { ...row, ...nulls }).ok ===
          canWrite(a, "work_order", "create", row).ok
        );
      }),
      { numRuns: 300 },
    );
  });
});
