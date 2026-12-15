// Contracts §108.6: `signature_proof` in the matrix — the server's record that a person confirmed
// their password for a signature. Read with its work order (whoever reads the work order), written
// by nobody through sync (the server's instance-signed ops bypass the matrix). Property tests
// (CLAUDE.md) judge against oracles built on `roleAt(actor, row.site_id)` with per-site roles and
// viewers (§68), never `actor.role`.

import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  type Actor,
  canRead,
  canWrite,
  type Row,
  readFilter,
  roleAt,
  type WriteAction,
} from "../src/permissions.ts";
import { TABLES } from "../src/registry.ts";
import { ROLES } from "../src/tables/people.ts";
import type { Role } from "../src/zod/enums.ts";
import { actor, CTX, IDS, ROWS, siteActor } from "./helpers.ts";

const SITE_C = "01SITECNOTAFIXTURESITE0000";
const SITES = [IDS.siteA, IDS.siteB, SITE_C];
const PEOPLE = [IDS.operator, IDS.technician, IDS.manager, IDS.admin, IDS.viewer, IDS.otherPerson];

const arbPerson = fc.constantFrom(...PEOPLE);
const arbSiteRole = fc.option(fc.constantFrom(...ROLES), { nil: undefined });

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

function arbWorkOrder(a: Actor): fc.Arbitrary<Row> {
  return fc
    .record({
      site_id: fc.constantFrom(...SITES),
      involvement: fc.constantFrom("assignee", "helper", "none"),
    })
    .map(({ site_id, involvement }) => ({
      ...ROWS.woTheirs,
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

describe("signature proofs in the matrix (contracts §108.6)", () => {
  it("fixtures: read with the work order, written by nobody, admins included", () => {
    const op = actor("operator");
    expect(canRead(op, "signature_proof", ROWS.proofOnMine, CTX)).toBe(true);
    expect(canRead(op, "signature_proof", ROWS.proofOnTheirs, CTX)).toBe(false);
    expect(canRead(actor("technician"), "signature_proof", ROWS.proofOnTheirs, CTX)).toBe(true);
    expect(readFilter(op, "signature_proof")).toEqual({
      kind: "via-parent",
      parent: TABLES.signature_proof.parent,
    });
    for (const role of ROLES) {
      for (const action of ["append", "retract"] as const) {
        const d = canWrite(
          actor(role),
          "signature_proof",
          action,
          ROWS.proofOnTheirs,
          action === "retract" ? ROWS.proofOnTheirs : undefined,
          CTX,
        );
        expect(d.ok).toBe(false);
        // a viewer is refused before the entity's rule; everyone else by it
        if (role !== "viewer") {
          expect(d).toEqual({
            ok: false,
            reason: "signature proofs are written by the server only",
          });
        }
      }
    }
  });

  it("whoever reads the work order reads its proofs; nobody writes one", () => {
    fc.assert(
      fc.property(
        arbActor.chain((a) => fc.tuple(fc.constant(a), arbWorkOrder(a))),
        fc.constantFrom<WriteAction>("append", "retract", "create", "update", "delete"),
        fc.constantFrom("performed", "reviewed", "approved", "verified"),
        ([a, wo], action, meaning) => {
          const row = {
            ...ROWS.proofOnTheirs,
            site_id: wo.site_id,
            work_order_id: wo.id,
            person_id: a.person_id,
            meaning,
          };
          const ctx = { ...CTX, parent: () => wo };
          const d = canWrite(
            a,
            "signature_proof",
            action,
            row,
            action === "retract" ? row : undefined,
            ctx,
          );
          return canRead(a, "signature_proof", row, ctx) === oracleReadsWo(a, wo) && !d.ok;
        },
      ),
      { numRuns: 1000 },
    );
  });
});
