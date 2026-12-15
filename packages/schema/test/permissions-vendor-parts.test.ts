// Contracts §101.3: a part's offers from vendors (`vendor_part`) and a vendor's documents
// (`vendor_document`) in the matrix — read and written exactly like a vendor (§84.1), by the role at
// the row's own `site_id` (`roleAt`): a viewer or a technician and up at its site, an org-wide row
// by whoever reads like a technician somewhere, operators never; written by a manager at its site,
// an org-wide one by a manager anywhere; a move needs a manager at both. A document's file
// (`attachment_link` on `vendor_document`) is read with the document and appended or retracted
// only by whoever may update it. Property tests against oracles on `roleAt(actor, row.site_id)`
// (never `actor.role`), and `readFilter` ≡ `canRead` in SQLite.

import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { createBetterSqlite3Driver } from "../src/drivers/better-sqlite3.ts";
import {
  type Actor,
  canRead,
  canWrite,
  type ReadContext,
  type Row,
  readFilter,
  roleAt,
  roleAtLeast,
  visibleEntityIds,
  type WriteAction,
} from "../src/permissions.ts";
import { ROLES } from "../src/tables/people.ts";
import type { Role } from "../src/zod/enums.ts";
import { actor, CTX, IDS, ROWS, siteActor, T0 } from "./helpers.ts";

const SITE_C = "01SITECNOTAFIXTURESITE0000";
const SITE_D = "01SITEDNOBODY0000000000000";
const SITES = [IDS.siteA, IDS.siteB, SITE_C, SITE_D];
const PEOPLE = [IDS.operator, IDS.technician, IDS.manager, IDS.admin, IDS.viewer, IDS.otherPerson];
const ENTITIES = ["vendor_part", "vendor_document"] as const;
type Entity = (typeof ENTITIES)[number];

const arbPerson = fc.constantFrom(...PEOPLE);
const arbSiteRole = fc.option(fc.constantFrom(...ROLES), { nil: undefined });

/** A person with a random role (or none) at A, B and C (D is nobody's), or a pre-§68 actor. */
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

const arbScope = fc.option(fc.constantFrom(...SITES), { nil: null });
const arbEntity = fc.constantFrom<Entity>(...ENTITIES);

/** A row of `entity` in a random scope (the matrix reads only `site_id`). */
function rowOf(entity: Entity, site_id: string | null): Row {
  return entity === "vendor_part" ? { ...ROWS.vpA, site_id } : { ...ROWS.vdocA, site_id };
}

const readsLikeTechnician = (r: Role | null) => r !== null && r !== "operator";

/** Contracts §101.3, read side: like a vendor, by the role at the row's site. */
function oracleRead(a: Actor, row: Row): boolean {
  if (row.site_id == null) return a.site_ids.some((s) => readsLikeTechnician(roleAt(a, s)));
  return readsLikeTechnician(roleAt(a, row.site_id));
}

/** Write side: a manager at the site; for an org-wide row a manager at some site. */
function oracleManagerAt(a: Actor, site: string | null): boolean {
  if (site === null) return a.site_ids.some((s) => roleAtLeast(roleAt(a, s), "manager"));
  return roleAtLeast(roleAt(a, site), "manager");
}

describe("vendor prices and documents in the matrix (contracts §101.3)", () => {
  it("fixtures: technicians and viewers read A's and org-wide rows, not B's; operators none; managers write", () => {
    for (const entity of ENTITIES) {
      const [org, a, b] =
        entity === "vendor_part"
          ? [ROWS.vpOrg, ROWS.vpA, ROWS.vpSiteB]
          : [ROWS.vdocOrg, ROWS.vdocA, ROWS.vdocSiteB];
      for (const role of ["technician", "viewer", "manager"] as const) {
        const who = actor(role);
        expect(canRead(who, entity, a)).toBe(true);
        expect(canRead(who, entity, org)).toBe(true);
        expect(canRead(who, entity, b)).toBe(false);
      }
      expect(canRead(actor("operator"), entity, a)).toBe(false);
      expect(readFilter(actor("operator"), entity)).toEqual({ kind: "none" });
      const m = actor("manager");
      expect(canWrite(m, entity, "create", a).ok).toBe(true);
      expect(canWrite(m, entity, "create", org).ok).toBe(true);
      expect(canWrite(m, entity, "create", b).ok).toBe(false);
      expect(canWrite(actor("technician"), entity, "update", a, { note: "x" })).toEqual({
        ok: false,
        reason: `technician may not update ${entity}`,
      });
      expect(canWrite(actor("viewer"), entity, "create", a).ok).toBe(false);
      expect(canWrite(m, entity, "append", a).ok).toBe(false);
      // «manager on A, operator on B»: A's and org-wide rows; a move to B is refused
      const mo = siteActor(IDS.manager, { [IDS.siteA]: "manager", [IDS.siteB]: "operator" });
      expect(canWrite(mo, entity, "update", a, { note: "x" }, CTX).ok).toBe(true);
      expect(canWrite(mo, entity, "update", org, { note: "x" }, CTX).ok).toBe(true);
      expect(canWrite(mo, entity, "update", b, { note: "x" }, CTX).ok).toBe(false);
      expect(canWrite(mo, entity, "update", a, { site_id: IDS.siteB }, CTX).ok).toBe(false);
    }
  });

  it("canRead and visibleEntityIds follow the rule for every actor and row (per-site roles, viewers)", () => {
    fc.assert(
      fc.property(arbActor, arbEntity, arbScope, fc.boolean(), (a, entity, scope, deleted) => {
        const base = rowOf(entity, scope);
        const row = deleted ? { ...base, deleted_at: T0 + 5 } : base;
        const expected = oracleRead(a, row);
        return (
          canRead(a, entity, row, CTX) === expected &&
          (visibleEntityIds(a, entity, [row]).length === 1) === expected
        );
      }),
      { numRuns: 1000 },
    );
  });

  it("canWrite: a manager at the row's site (both sites for a move), a manager somewhere for an org-wide row", () => {
    fc.assert(
      fc.property(
        arbActor,
        arbEntity,
        arbScope,
        fc.constantFrom<WriteAction>("create", "update", "delete", "append", "retract"),
        fc.option(fc.option(fc.constantFrom(...SITES), { nil: null }), { nil: undefined }),
        (a, entity, scope, action, moveTo) => {
          const row = rowOf(entity, scope);
          const patch =
            action === "update"
              ? moveTo === undefined
                ? { note: "Renewed", updated_at: T0 + 1 }
                : { site_id: moveTo, updated_at: T0 + 1 }
              : undefined;
          const reachable = (s: string | null) => s === null || a.site_ids.includes(s);
          const editable = action === "create" || action === "update" || action === "delete";
          const target = action === "update" && moveTo !== undefined ? moveTo : undefined;
          const expected =
            editable &&
            reachable(scope) &&
            oracleManagerAt(a, scope) &&
            (target === undefined ||
              target === scope ||
              (reachable(target) && oracleManagerAt(a, target)));
          const d = canWrite(a, entity, action, row, patch, CTX);
          return d.ok === expected && (d.ok || d.reason.length > 0);
        },
      ),
      { numRuns: 2000 },
    );
  });

  it("a document's file is read with the document and written by whoever may update it", () => {
    fc.assert(
      fc.property(arbActor, arbScope, fc.boolean(), (a, scope, retract) => {
        const doc = rowOf("vendor_document", scope);
        const ctx: ReadContext = {
          ...CTX,
          parent: (entity, id) => (entity === "vendor_document" && id === doc.id ? doc : undefined),
        };
        const file = {
          ...ROWS.attachmentOnCert,
          entity: "vendor_document",
          entity_id: doc.id,
          by: a.person_id,
        };
        const read = canRead(a, "attachment_link", file, ctx);
        const write = canWrite(
          a,
          "attachment_link",
          retract ? "retract" : "append",
          file,
          retract ? { ...file, retracts: file.id } : undefined,
          ctx,
        );
        const may = canWrite(a, "vendor_document", "update", doc, {}, ctx).ok;
        return (
          read === oracleRead(a, doc) &&
          write.ok === (read && may) &&
          may ===
            (oracleRead(a, doc) &&
              oracleManagerAt(a, scope) &&
              (scope === null || a.site_ids.includes(scope)))
        );
      }),
      { numRuns: 1000 },
    );
  });

  it("the SQL filter selects exactly what canRead allows (org-wide rows, mixed roles)", () => {
    const db = createBetterSqlite3Driver(":memory:");
    for (const e of ENTITIES) db.exec(`CREATE TABLE ${e} (id TEXT PRIMARY KEY, site_id TEXT)`);
    try {
      fc.assert(
        fc.property(arbActor, arbEntity, fc.array(arbScope, { maxLength: 8 }), (a, entity, ss) => {
          db.exec(`DELETE FROM ${entity}`);
          const rows: Row[] = ss.map((s, i) => ({ ...rowOf(entity, s), id: `t${i}` }));
          for (const r of rows)
            db.run(`INSERT INTO ${entity} VALUES (?, ?)`, [
              r.id as string,
              (r.site_id as string | null) ?? null,
            ]);
          const expected = rows
            .filter((r) => canRead(a, entity, r))
            .map((r) => r.id as string)
            .sort();
          const f = readFilter(a, entity, "t");
          if (f.kind === "none") return expected.length === 0;
          if (f.kind === "all") return expected.length === rows.length;
          if (f.kind !== "where") return false;
          const got = db
            .all<{ id: string }>(
              `SELECT t.id FROM ${entity} t WHERE ${f.sql} ORDER BY t.id`,
              f.params,
            )
            .map((r) => r.id);
          return JSON.stringify(got) === JSON.stringify(expected);
        }),
        { numRuns: 500 },
      );
    } finally {
      db.close();
    }
  });
});
