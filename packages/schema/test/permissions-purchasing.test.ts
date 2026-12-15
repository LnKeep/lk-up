// Contracts §103.5: purchase orders in the matrix — a PO and its lines read like inventory (a
// viewer, a technician and up at the row's site; operators never); a technician at the site
// creates drafts and, while the PO is `draft` or `submitted`, writes its own fields and moves it
// among draft / submitted / approved / cancelled; a manager or an admin writes everything; nobody
// writes `auto: true`. Lines by technicians and up at the row's site. An approval (`po_approval`) is
// read with its PO, asked by whoever may submit it, decided by a manager or an admin at the PO's
// site. Files on a PO by whoever may update it. Property tests against oracles on
// `roleAt(actor, row.site_id)` (never `actor.role`), and `readFilter` ≡ `canRead` in SQLite.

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
import { PO_STATUSES } from "../src/tables/purchasing.ts";
import type { Role } from "../src/zod/enums.ts";
import { actor, CTX, IDS, ROWS, siteActor, T0 } from "./helpers.ts";

const SITE_C = "01SITECNOTAFIXTURESITE0000";
const SITE_D = "01SITEDNOBODY0000000000000";
const SITES = [IDS.siteA, IDS.siteB, SITE_C, SITE_D];
const PEOPLE = [IDS.operator, IDS.technician, IDS.manager, IDS.admin, IDS.viewer, IDS.otherPerson];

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

const arbSite = fc.constantFrom(...SITES);
const arbStatus = fc.option(fc.constantFrom(...PO_STATUSES), { nil: undefined });

const readsLikeTechnician = (r: Role | null) => r !== null && r !== "operator";
const reachable = (a: Actor, s: unknown) => typeof s === "string" && a.site_ids.includes(s);
const at = (a: Actor, s: unknown) => roleAt(a, s);

/** Read side: like inventory, by the role at the row's site. */
function oracleRead(a: Actor, row: Row): boolean {
  return readsLikeTechnician(at(a, row.site_id));
}

const TECH_FIELDS = new Set(["vendor_id", "expected_on", "note", "status", "updated_at"]);
const TECH_FROM = new Set(["draft", "submitted"]);
const TECH_TO = new Set(["draft", "submitted", "approved", "cancelled"]);

/** Contracts §103.5 for a PO, with the role at `site` (no move). */
function oraclePo(
  a: Actor,
  action: WriteAction,
  row: Row,
  patch: Row | undefined,
  site: unknown,
): boolean {
  if (action !== "create" && action !== "update" && action !== "delete") return false;
  if (!reachable(a, site)) return false;
  const role = at(a, site);
  if (!roleAtLeast(role, "technician")) return false;
  if (action === "create" ? row.auto === true : patch?.auto === true) return false;
  if (roleAtLeast(role, "manager")) return true;
  if (action === "create") {
    return Object.keys(row).every(
      (k) =>
        TECH_FIELDS.has(k) ||
        ["id", "site_id", "created_at", "auto", "_extra"].includes(k) ||
        row[k] == null,
    );
  }
  if (!TECH_FROM.has(String(row.status ?? "draft"))) return false;
  if (action === "delete") return true;
  const keys = Object.keys(patch ?? {}).filter((k) => !(k === "auto" && patch?.[k] === false));
  if (!keys.every((k) => TECH_FIELDS.has(k) || k === "_extra")) return false;
  return !(patch && "status" in patch && !TECH_TO.has(String(patch.status)));
}

/** A create payload of a PO as a phone sends it (the matrix's `row` for a create). */
function createRow(site: string, status: string | null): Row {
  return {
    id: IDS.poA,
    site_id: site,
    vendor_id: IDS.vendorA,
    ...(status !== null ? { status } : {}),
    created_at: T0,
    updated_at: T0,
  };
}

const PATCHES: Row[] = [
  { note: "Call first", updated_at: 2 },
  { status: "submitted" },
  { status: "approved" },
  { status: "sent", sent_at: 3 },
  { status: "cancelled" },
  { status: "partly_received" },
  { invoice_no: "INV-7", invoice_amount: 10 },
  { auto: true },
  { auto: false, note: "x" },
];

describe("purchase orders in the matrix (contracts §103.5)", () => {
  it("fixtures: viewers, technicians and managers of A read A's PO, not B's; operators none", () => {
    for (const [entity, a, b] of [
      ["purchase_order", ROWS.poA, ROWS.poSiteB],
      ["purchase_order_line", ROWS.poLineA, ROWS.poLineSiteB],
    ] as const) {
      for (const role of ["technician", "viewer", "manager"] as const) {
        expect(canRead(actor(role), entity, a)).toBe(true);
        expect(canRead(actor(role), entity, b)).toBe(false);
      }
      expect(canRead(actor("operator"), entity, a)).toBe(false);
      expect(readFilter(actor("operator"), entity)).toEqual({ kind: "none" });
    }
    const tech = actor("technician");
    const draft = createRow(IDS.siteA, "draft");
    expect(canWrite(tech, "purchase_order", "create", { ...draft, invoice_no: "I-1" }).ok).toBe(
      false,
    );
    expect(canWrite(tech, "purchase_order", "create", draft).ok).toBe(true);
    expect(canWrite(tech, "purchase_order", "update", ROWS.poA, { status: "sent" })).toEqual({
      ok: false,
      reason: "technician may not move a purchase order to sent",
    });
    expect(
      canWrite(
        tech,
        "purchase_order",
        "update",
        { ...ROWS.poA, status: "approved" },
        { note: "x" },
      ),
    ).toEqual({
      ok: false,
      reason: "technician may not change a purchase order once it is approved",
    });
    expect(
      canWrite(actor("manager"), "purchase_order", "update", ROWS.poA, { auto: true }),
    ).toEqual({
      ok: false,
      reason: "only the server drafts a purchase order by itself",
    });
    expect(canWrite(actor("viewer"), "purchase_order", "create", draft).ok).toBe(false);
    expect(canWrite(tech, "purchase_order_line", "create", ROWS.poLineA).ok).toBe(true);
  });

  it("canRead follows the role at the row's site for every actor (POs, lines)", () => {
    fc.assert(
      fc.property(
        arbActor,
        fc.constantFrom("purchase_order", "purchase_order_line"),
        arbSite,
        (a, entity, site) => {
          const row = { ...(entity === "purchase_order" ? ROWS.poA : ROWS.poLineA), site_id: site };
          return canRead(a, entity, row, CTX) === oracleRead(a, row);
        },
      ),
      { numRuns: 1000 },
    );
  });

  it("canWrite of a PO: drafts for technicians while draft or submitted, everything for managers, never auto", () => {
    fc.assert(
      fc.property(
        arbActor,
        arbSite,
        arbStatus,
        fc.constantFrom<WriteAction>("create", "update", "delete", "append", "retract"),
        fc.constantFrom(...PATCHES),
        fc.boolean(),
        (a, site, status, action, patch, invoice) => {
          const row: Row =
            action === "create"
              ? {
                  ...createRow(site, status ?? null),
                  ...(invoice ? { invoice_no: "INV-1" } : {}),
                  ...(patch.auto === true ? { auto: true } : {}),
                }
              : { ...ROWS.poA, site_id: site, status: status ?? null };
          const p = action === "update" ? patch : undefined;
          const d = canWrite(a, "purchase_order", action, row, p, CTX);
          const expected = oraclePo(a, action, row, p, site);
          return d.ok === expected && (d.ok || d.reason.length > 0);
        },
      ),
      { numRuns: 3000 },
    );
  });

  it("a move of a PO or a line to another site needs the right role at both", () => {
    fc.assert(
      fc.property(arbActor, arbSite, arbSite, (a, from, to) => {
        const line = { ...ROWS.poLineA, site_id: from };
        const d = canWrite(a, "purchase_order_line", "update", line, { site_id: to }, CTX);
        const tech = (s: string) => reachable(a, s) && roleAtLeast(at(a, s), "technician");
        return d.ok === (tech(from) && tech(to));
      }),
      { numRuns: 1000 },
    );
  });

  it("canWrite of a line: technicians and up at the row's site", () => {
    fc.assert(
      fc.property(
        arbActor,
        arbSite,
        fc.constantFrom<WriteAction>("create", "update", "delete", "append", "retract"),
        (a, site, action) => {
          const row = { ...ROWS.poLineA, site_id: site };
          const p = action === "update" ? { qty: 4 } : undefined;
          const d = canWrite(a, "purchase_order_line", action, row, p, CTX);
          const editable = action === "create" || action === "update" || action === "delete";
          return (
            d.ok === (editable && reachable(a, site) && roleAtLeast(at(a, site), "technician"))
          );
        },
      ),
      { numRuns: 1000 },
    );
  });

  it("an approval: read with the PO, asked by whoever may submit, decided by a manager at its site", () => {
    fc.assert(
      fc.property(
        arbActor,
        arbSite,
        arbStatus,
        fc.constantFrom("requested", "approved", "rejected"),
        fc.boolean(),
        (a, site, status, decision, retract) => {
          const po = { ...ROWS.poA, site_id: site, status: status ?? null };
          const ctx: ReadContext = {
            ...CTX,
            parent: (entity, id) => (entity === "purchase_order" && id === po.id ? po : undefined),
          };
          const fact = { ...ROWS.poApprovalA, site_id: site, decision, by: IDS.otherPerson };
          const read = canRead(a, "po_approval", fact, ctx);
          const d = canWrite(
            a,
            "po_approval",
            retract ? "retract" : "append",
            fact,
            retract ? { ...fact, retracts: fact.id } : undefined,
            ctx,
          );
          const role = at(a, site);
          let expected: boolean;
          // A viewer writes nothing (§68.1), not even a retract of a row of theirs.
          if (!reachable(a, site) || !oracleRead(a, po) || role === "viewer") expected = false;
          else if (retract) expected = roleAtLeast(role, "manager") || fact.by === a.person_id;
          else if (decision === "requested")
            expected = oraclePo(a, "update", po, { status: "submitted" }, site);
          else expected = roleAtLeast(role, "manager");
          return read === oracleRead(a, po) && d.ok === expected;
        },
      ),
      { numRuns: 2000 },
    );
  });

  it("a PO's file is read with the PO and written by whoever may update it", () => {
    fc.assert(
      fc.property(arbActor, arbSite, arbStatus, fc.boolean(), (a, site, status, retract) => {
        const po = { ...ROWS.poA, site_id: site, status: status ?? null };
        const ctx: ReadContext = {
          ...CTX,
          parent: (entity, id) => (entity === "purchase_order" && id === po.id ? po : undefined),
        };
        const file = {
          ...ROWS.attachmentOnCert,
          entity: "purchase_order",
          entity_id: po.id,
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
        const may = oraclePo(a, "update", po, {}, site);
        return read === oracleRead(a, po) && write.ok === (read && may);
      }),
      { numRuns: 1000 },
    );
  });

  it("the SQL filter selects exactly what canRead allows (mixed roles)", () => {
    const db = createBetterSqlite3Driver(":memory:");
    const ENTITIES = ["purchase_order", "purchase_order_line"] as const;
    for (const e of ENTITIES) db.exec(`CREATE TABLE ${e} (id TEXT PRIMARY KEY, site_id TEXT)`);
    try {
      fc.assert(
        fc.property(
          arbActor,
          fc.constantFrom(...ENTITIES),
          fc.array(arbSite, { maxLength: 8 }),
          (a, entity, ss) => {
            db.exec(`DELETE FROM ${entity}`);
            const rows: Row[] = ss.map((s, i) => ({ id: `t${i}`, site_id: s }));
            for (const r of rows)
              db.run(`INSERT INTO ${entity} VALUES (?, ?)`, [r.id as string, r.site_id as string]);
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
          },
        ),
        { numRuns: 500 },
      );
    } finally {
      db.close();
    }
  });
});
