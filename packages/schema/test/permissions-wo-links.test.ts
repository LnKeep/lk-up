// Contracts §97.1: links between work orders in the matrix. A `wo_link` is read only by someone who
// reads both of its work orders; appended by a technician and up at the `from` work order's site
// who reads both; retracted (Unlink) by its author or a manager there, who reads both. Property
// tests (CLAUDE.md: the matrix has fast-check tests) judge against oracles built on
// `roleAt(actor, row.site_id)` with per-site roles and viewers (§68), never `actor.role`; the SQL
// of `readFilter` selects exactly what `canRead` allows.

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
  type WriteAction,
} from "../src/permissions.ts";
import { ROLES } from "../src/tables/people.ts";
import { WO_LINK_KINDS } from "../src/tables/work.ts";
import type { Role } from "../src/zod/enums.ts";
import { actor, CTX, IDS, ROWS, siteActor } from "./helpers.ts";

const SITE_C = "01SITECNOTAFIXTURESITE0000";
const SITES = [IDS.siteA, IDS.siteB, SITE_C];
const PEOPLE = [IDS.operator, IDS.technician, IDS.manager, IDS.admin, IDS.viewer, IDS.otherPerson];

const arbPerson = fc.constantFrom(...PEOPLE);
const arbSiteRole = fc.option(fc.constantFrom(...ROLES), { nil: undefined });

/** Per-site roles (some sites none), or the single-role actor of before §68. */
const arbActor: fc.Arbitrary<Actor> = fc.oneof(
  fc
    .record({ person: arbPerson, a: arbSiteRole, b: arbSiteRole, c: arbSiteRole })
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
    site_ids: fc.subarray(SITES),
  }),
);

/** A work order of a random site, the actor its assignee, a helper or neither. */
function arbWorkOrder(a: Actor, id: string): fc.Arbitrary<Row> {
  return fc
    .record({
      site_id: fc.constantFrom(...SITES),
      involvement: fc.constantFrom("assignee", "helper", "none"),
    })
    .map(({ site_id, involvement }) => ({
      ...ROWS.woTheirs,
      id,
      site_id,
      assignee_id: involvement === "assignee" ? a.person_id : IDS.otherPerson,
      helper_ids: involvement === "helper" ? [a.person_id] : [],
    }));
}

const worksOn = (wo: Row, person: string) =>
  wo.assignee_id === person || (Array.isArray(wo.helper_ids) && wo.helper_ids.includes(person));

/** Contracts §19, §40, §68: who reads a work order — by the role at its site. */
function oracleReadsWo(a: Actor, wo: Row): boolean {
  const role = roleAt(a, wo.site_id);
  if (role === null) return false;
  return role !== "operator" || worksOn(wo, a.person_id);
}

const at = (a: Actor, site: unknown, minimum: Role) => roleAtLeast(roleAt(a, site), minimum);

describe("work order links in the matrix (contracts §97.1)", () => {
  it("fixtures: a technician links work orders of the site, an operator and a viewer never; Unlink by the author or a manager", () => {
    const tech = actor("technician");
    expect(canWrite(tech, "wo_link", "append", ROWS.linkDupMine, undefined, CTX).ok).toBe(true);
    expect(canRead(tech, "wo_link", ROWS.linkDupMine, CTX)).toBe(true);
    // the operator reads both of their work orders and the link, but does not link
    const op = actor("operator");
    expect(canRead(op, "wo_link", ROWS.linkRelatedHelped, CTX)).toBe(true);
    expect(canWrite(op, "wo_link", "append", ROWS.linkRelatedHelped, undefined, CTX)).toEqual({
      ok: false,
      reason: "operator may not link work orders",
    });
    // …nor reads a link to a work order that is not theirs
    expect(canRead(op, "wo_link", ROWS.linkDupMine, CTX)).toBe(false);
    expect(
      canWrite(actor("viewer"), "wo_link", "append", ROWS.linkDupMine, undefined, CTX),
    ).toEqual({ ok: false, reason: "viewer may not append wo_link" });
    // a link to another site's work order: read and written only with a role there too
    expect(canRead(tech, "wo_link", ROWS.linkCrossSite, CTX)).toBe(false);
    expect(canWrite(tech, "wo_link", "append", ROWS.linkCrossSite, undefined, CTX)).toEqual({
      ok: false,
      reason: "technician cannot read the two work orders of this link",
    });
    const both = siteActor(IDS.technician, { [IDS.siteA]: "technician", [IDS.siteB]: "viewer" });
    expect(canRead(both, "wo_link", ROWS.linkCrossSite, CTX)).toBe(true);
    expect(canWrite(both, "wo_link", "append", ROWS.linkCrossSite, undefined, CTX).ok).toBe(true);
    // Unlink: the author (the technician) or a manager; another technician may not
    const link = ROWS.linkDupMine;
    expect(canWrite(tech, "wo_link", "retract", link, link, CTX).ok).toBe(true);
    const other: Actor = { person_id: IDS.otherPerson, role: "technician", site_ids: [IDS.siteA] };
    expect(canWrite(other, "wo_link", "retract", link, link, CTX).ok).toBe(false);
    expect(canWrite(actor("manager"), "wo_link", "retract", link, link, CTX).ok).toBe(true);
    expect(canWrite(actor("admin"), "wo_link", "update", link, {}, CTX).ok).toBe(false);
    // never guessed without the work orders
    expect(canRead(actor("admin"), "wo_link", link)).toBe(false);
    expect(canWrite(actor("admin"), "wo_link", "append", link).ok).toBe(false);
    const missing = { ...link, to_id: "01MISSINGWORKORDER00000000" };
    expect(canWrite(actor("admin"), "wo_link", "append", missing, undefined, CTX)).toEqual({
      ok: false,
      reason: "wo_link work order not found",
    });
  });

  it("read with both work orders; appended by a technician and up at the `from` site who reads both; retracted by its author or a manager there", () => {
    fc.assert(
      fc.property(
        arbActor.chain((a) =>
          fc.tuple(fc.constant(a), arbWorkOrder(a, IDS.woMine), arbWorkOrder(a, IDS.woSiteB)),
        ),
        fc.constantFrom(...WO_LINK_KINDS),
        fc.constantFrom<WriteAction>("append", "retract", "create", "update", "delete"),
        fc.boolean(),
        ([a, from, to], kind, action, mine) => {
          const row = {
            ...ROWS.linkDupMine,
            from_id: from.id,
            to_id: to.id,
            kind,
            site_id: from.site_id,
            by: mine ? a.person_id : "01SOMEONEELSE0000000000000",
          };
          const works: Record<string, Row> = { [String(from.id)]: from, [String(to.id)]: to };
          const ctx: ReadContext = { ...CTX, parent: (_e, id) => works[id] };
          const reads = oracleReadsWo(a, from) && oracleReadsWo(a, to);
          const links = reads && at(a, from.site_id, "technician");
          const expected =
            action === "append"
              ? links
              : action === "retract"
                ? links && (mine || at(a, from.site_id, "manager"))
                : false;
          const d = canWrite(
            a,
            "wo_link",
            action,
            row,
            action === "retract" ? row : undefined,
            ctx,
          );
          return (
            canRead(a, "wo_link", row, ctx) === reads &&
            d.ok === expected &&
            (d.ok || d.reason.length > 0)
          );
        },
      ),
      { numRuns: 1500 },
    );
  });
});

describe("readFilter of wo_link ≡ canRead (contracts §97.1, §68.2)", () => {
  const WO_IDS = ["w0", "w1", "w2", "w3"];
  const arbSite = fc.constantFrom(...SITES, "01SITEDNOBODY0000000000000");
  const arbWho = fc.constantFrom(...PEOPLE);
  const arbWo = fc.record({
    site_id: arbSite,
    assignee_id: fc.option(arbWho, { nil: null }),
    helper_ids: fc.option(fc.uniqueArray(arbWho, { maxLength: 2 }), { nil: null }),
  });
  // `w4` is a work order that is not in the table (never readable).
  const arbEnd = fc.constantFrom(...WO_IDS, "w4");
  const arbLink = fc.record({ from_id: arbEnd, to_id: arbEnd, site_id: arbSite });

  for (const alias of ["t", ""]) {
    it(`the SQL selects exactly what canRead allows (alias ${alias === "" ? "none" : alias})`, () => {
      const db = createBetterSqlite3Driver(":memory:");
      db.exec(
        "CREATE TABLE work_order (id TEXT PRIMARY KEY, site_id TEXT, assignee_id TEXT, helper_ids TEXT)",
      );
      db.exec("CREATE TABLE wo_link (id TEXT PRIMARY KEY, from_id TEXT, to_id TEXT, site_id TEXT)");
      try {
        fc.assert(
          fc.property(
            arbActor,
            fc.array(arbWo, { minLength: 4, maxLength: 4 }),
            fc.array(arbLink, { maxLength: 8 }),
            (a, wos, links) => {
              db.exec("DELETE FROM work_order");
              db.exec("DELETE FROM wo_link");
              const byId: Record<string, Row> = {};
              wos.forEach((w, i) => {
                const id = WO_IDS[i] ?? "";
                byId[id] = { id, ...w };
                db.run("INSERT INTO work_order VALUES (?, ?, ?, ?)", [
                  id,
                  w.site_id,
                  w.assignee_id,
                  w.helper_ids === null ? null : JSON.stringify(w.helper_ids),
                ]);
              });
              const rows = links.map((l, i) => ({ id: `l${i}`, ...l }));
              for (const r of rows) {
                db.run("INSERT INTO wo_link VALUES (?, ?, ?, ?)", [
                  r.id,
                  r.from_id,
                  r.to_id,
                  r.site_id,
                ]);
              }
              const ctx: ReadContext = { parent: (_e, id) => byId[id] };
              const expected = rows
                .filter((r) => canRead(a, "wo_link", r, ctx))
                .map((r) => r.id)
                .sort();
              const f = readFilter(a, "wo_link", alias);
              if (f.kind === "none") return expected.length === 0;
              if (f.kind !== "where") return false;
              const from = alias ? `wo_link ${alias}` : "wo_link";
              const idCol = alias ? `${alias}.id` : "wo_link.id";
              const got = db
                .all<{ id: string }>(
                  `SELECT ${idCol} AS id FROM ${from} WHERE ${f.sql} ORDER BY ${idCol}`,
                  f.params,
                )
                .map((r) => r.id);
              return JSON.stringify(got) === JSON.stringify(expected);
            },
          ),
          { numRuns: 300 },
        );
      } finally {
        db.close();
      }
    });
  }
});
