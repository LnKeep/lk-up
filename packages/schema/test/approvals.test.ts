// Contracts §78: approvals of work orders and configurable hold reasons in @lkup/schema — the
// expected cost (`expectedCost`, unit + a monotonicity property), the rule (`needsApproval`,
// `waitingForApproval`), the one new edge of the status machine, the `approval_over` setting,
// and the matrix of `approval` and `hold_reason_def` against oracles built on
// `roleAt(actor, row.site_id)` with per-site roles and viewers (§68), `readFilter` ≡ `canRead`
// in SQLite (CLAUDE.md: the matrix has fast-check tests).

import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { type ApprovalLine, needsApproval, waitingForApproval } from "../src/approvals.ts";
import { createBetterSqlite3Driver } from "../src/drivers/better-sqlite3.ts";
import { expectedCost, workOrderTotals } from "../src/labor.ts";
import {
  type Actor,
  APPROVAL_NOT_ALLOWED,
  canRead,
  canWrite,
  type Row,
  readFilter,
  roleAt,
  roleAtLeast,
  visibleEntityIds,
  type WriteAction,
} from "../src/permissions.ts";
import { approvalOverOf } from "../src/tables/core.ts";
import { ROLES } from "../src/tables/people.ts";
import { WO_STATUSES } from "../src/tables/work.ts";
import type { Role } from "../src/zod/enums.ts";
import { OrgSettingsSchema, parsePayload } from "../src/zod/index.ts";
import { canTransition, transitionError, WO_TRANSITIONS } from "../src/zod/transitions.ts";
import { actor, CTX, IDS, ROWS, siteActor, T0 } from "./helpers.ts";

const SITE_C = "01SITECNOTAFIXTURESITE0000";
const SITE_D = "01SITEDNOBODY0000000000000";
const SITES = [IDS.siteA, IDS.siteB, SITE_C, SITE_D];
const PEOPLE = [IDS.operator, IDS.technician, IDS.manager, IDS.admin, IDS.viewer, IDS.otherPerson];

const arbPerson = fc.constantFrom(...PEOPLE);
const arbSiteRole = fc.option(fc.constantFrom(...ROLES), { nil: undefined });

/** A person with a random role (or none) at A, B and C, or a single-role actor of before §68. */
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

// ----- the expected cost (§78.1) -----

describe("expectedCost (contracts §78.1)", () => {
  const totals = (labor: Array<[number, number | null]>, parts: number[], costs: number[]) =>
    workOrderTotals(
      labor.map(([minutes, rate_at]) => ({ minutes, rate_at })),
      parts.map((cost) => ({ delta: -1, reason: "consumption", unit_cost_at: cost })),
      costs.map((amount) => ({ amount })),
    );

  it("is the total plus the time still to go at the assignee's rate", () => {
    const t = totals([[60, 40]], [100], [250]);
    expect(t.total).toBe(390);
    expect(expectedCost(t, { estimate_min: 180, hourly_rate: 60 })).toBe(390 + 120);
    // the estimate already spent: nothing to add
    expect(expectedCost(t, { estimate_min: 45, hourly_rate: 60 })).toBe(390);
    // no estimate, no rate or no assignee: the total alone
    expect(expectedCost(t, { estimate_min: null, hourly_rate: 60 })).toBe(390);
    expect(expectedCost(t, { estimate_min: 180, hourly_rate: null })).toBe(390);
    expect(expectedCost(totals([], [], []), { estimate_min: 90, hourly_rate: 33.33 })).toBe(50);
    expect(expectedCost(totals([], [], []), { estimate_min: null, hourly_rate: null })).toBe(0);
  });

  const arbLabor = fc.array(
    fc.tuple(fc.integer({ min: 1, max: 600 }), fc.option(fc.integer({ min: 0, max: 200 }))),
    { maxLength: 6 },
  );
  const arbMoney = fc.array(
    fc.integer({ min: 0, max: 100_000 }).map((c) => c / 100),
    {
      maxLength: 6,
    },
  );
  const arbInput = fc.record({
    estimate_min: fc.option(fc.integer({ min: 1, max: 10_080 })),
    hourly_rate: fc.option(fc.integer({ min: 0, max: 200 })),
  });

  it("property: never lower after another part, another cost, or labour at the assignee's rate or more", () => {
    fc.assert(
      fc.property(
        arbLabor,
        arbMoney,
        arbMoney,
        arbInput,
        fc.oneof(
          fc.record({ kind: fc.constant("part" as const), v: fc.integer({ min: 0, max: 50_000 }) }),
          fc.record({ kind: fc.constant("cost" as const), v: fc.integer({ min: 0, max: 50_000 }) }),
          fc.record({
            kind: fc.constant("labor" as const),
            v: fc.integer({ min: 1, max: 600 }),
            extra: fc.integer({ min: 0, max: 50 }),
          }),
        ),
        (labor, parts, costs, input, add) => {
          const before = expectedCost(totals(labor, parts, costs), input);
          let after: number;
          if (add.kind === "part")
            after = expectedCost(totals(labor, [...parts, add.v / 100], costs), input);
          else if (add.kind === "cost")
            after = expectedCost(totals(labor, parts, [...costs, add.v / 100]), input);
          else {
            const rate = (input.hourly_rate ?? 0) + ("extra" in add ? add.extra : 0);
            after = expectedCost(totals([...labor, [add.v, rate]], parts, costs), input);
          }
          // a cent of slack: each line is rounded to the cent on its own
          return after >= before - 0.011;
        },
      ),
      { numRuns: 1000 },
    );
  });
});

// ----- the rule (§78.1, §78.4) -----

const line = (
  decision: ApprovalLine["decision"],
  at: number,
  amount: number | null = null,
): ApprovalLine => ({ id: `ap${at}`, decision, amount, at });

describe("needsApproval (contracts §78.1)", () => {
  it("off without a threshold, and at or below it", () => {
    expect(needsApproval(null, 1_000_000, [])).toBe(false);
    expect(needsApproval(1000, 1000, [])).toBe(false);
    expect(needsApproval(1000, 1000.01, [])).toBe(true);
    expect(needsApproval(0, 0, [])).toBe(false);
    expect(needsApproval(0, 0.01, [])).toBe(true);
  });

  it("an approval that covers the cost lets it start; the latest decision wins", () => {
    expect(needsApproval(1000, 1500, [line("approved", 1, 1500)])).toBe(false);
    expect(needsApproval(1000, 1500, [line("approved", 1, 1499.99)])).toBe(true);
    expect(needsApproval(1000, 1500, [line("approved", 1, 2000), line("rejected", 2)])).toBe(true);
    expect(needsApproval(1000, 1500, [line("rejected", 1), line("approved", 2, 1600)])).toBe(false);
    // a request decides nothing
    expect(needsApproval(1000, 1500, [line("approved", 1, 1600), line("requested", 2)])).toBe(
      false,
    );
    expect(needsApproval(1000, 1500, [line("requested", 1)])).toBe(true);
  });

  it("property: needed iff the threshold is set, the cost above it and the latest decision is no covering approval", () => {
    fc.assert(
      fc.property(
        fc.option(fc.integer({ min: 0, max: 5000 })),
        fc.integer({ min: 0, max: 10_000 }),
        fc.array(
          fc.record({
            decision: fc.constantFrom("requested", "approved", "rejected") as fc.Arbitrary<
              ApprovalLine["decision"]
            >,
            at: fc.integer({ min: 0, max: 20 }),
            amount: fc.integer({ min: 0, max: 10_000 }),
          }),
          { maxLength: 6 },
        ),
        (threshold, cost, raw) => {
          const rows = raw.map((r, i) => ({ ...r, id: `ap${String(i).padStart(2, "0")}` }));
          const decided = rows
            .filter((r) => r.decision !== "requested")
            .sort((a, b) => a.at - b.at || (a.id < b.id ? -1 : 1));
          const last = decided.at(-1);
          const covered = last?.decision === "approved" && last.amount >= cost;
          const expected = threshold !== null && cost > threshold && !covered;
          return needsApproval(threshold, cost, rows) === expected;
        },
      ),
      { numRuns: 1000 },
    );
  });

  it("waitingForApproval: held with waiting_approval and nobody decided since the request", () => {
    expect(waitingForApproval("on_hold", "waiting_approval", [])).toBe(true);
    expect(waitingForApproval("on_hold", "waiting_approval", [line("requested", 1)])).toBe(true);
    expect(
      waitingForApproval("on_hold", "waiting_approval", [
        line("requested", 1),
        line("rejected", 2),
      ]),
    ).toBe(false);
    expect(
      waitingForApproval("on_hold", "waiting_approval", [
        line("rejected", 1),
        line("requested", 2),
      ]),
    ).toBe(true);
    expect(
      waitingForApproval("on_hold", "waiting_approval", [
        line("requested", 1),
        line("approved", 2),
      ]),
    ).toBe(false);
    expect(waitingForApproval("on_hold", "waiting_parts", [])).toBe(false);
    expect(waitingForApproval("open", "waiting_approval", [])).toBe(false);
  });
});

describe("the status machine's approval edge (contracts §78.3)", () => {
  it("open → on_hold only with waiting_approval; nothing else changes", () => {
    expect(canTransition("open", "on_hold", { hold_reason: "waiting_approval" })).toBe(true);
    for (const reason of ["waiting_parts", "waiting_vendor", "waiting_access", "other", null]) {
      expect(canTransition("open", "on_hold", { hold_reason: reason })).toBe(false);
    }
    expect(transitionError("open", "on_hold", { hold_reason: "other" })).toMatch(
      /waiting_approval/,
    );
    // the table the action bar and the simulator read is unchanged
    expect(WO_TRANSITIONS.open).toEqual(["in_progress"]);
    for (const from of WO_STATUSES) {
      for (const to of WO_STATUSES) {
        if (from === "open" && to === "on_hold") continue;
        expect(canTransition(from, to, { hold_reason: "waiting_approval" })).toBe(
          canTransition(from, to, { hold_reason: "waiting_parts" }),
        );
      }
    }
  });
});

describe("approval_over (contracts §78.1)", () => {
  it("a number ≥ 0 to the cent; approvalOverOf reads it or null", () => {
    const ok = (v: unknown) => OrgSettingsSchema.safeParse({ approval_over: v }).success;
    expect(ok(0)).toBe(true);
    expect(ok(1500)).toBe(true);
    expect(ok(1234.56)).toBe(true);
    expect(ok(1234.567)).toBe(false);
    expect(ok(-1)).toBe(false);
    expect(ok("1500")).toBe(false);
    expect(approvalOverOf({ approval_over: 1500 })).toBe(1500);
    expect(approvalOverOf({ approval_over: 0 })).toBe(0);
    expect(approvalOverOf({})).toBeNull();
    expect(approvalOverOf(null)).toBeNull();
    expect(approvalOverOf({ approval_over: -5 })).toBeNull();
  });

  it("an approval's payload: amount on approved, a note on rejected, ≤ 500", () => {
    const base = ROWS.approvalRequestedMine;
    const ok = (p: Record<string, unknown>) => parsePayload("approval", "append", p).ok;
    expect(ok(base)).toBe(true);
    expect(ok({ ...base, decision: "approved", amount: 10 })).toBe(true);
    expect(ok({ ...base, decision: "approved", amount: null })).toBe(false);
    expect(ok({ ...base, decision: "rejected", note: null })).toBe(false);
    expect(ok({ ...base, decision: "rejected", note: "No" })).toBe(true);
    expect(ok({ ...base, decision: "rejected", note: "x".repeat(501) })).toBe(false);
    expect(ok({ ...base, decision: "maybe" })).toBe(false);
    expect(ok({ ...base, amount: -1 })).toBe(false);
    expect(
      parsePayload("work_order", "update", {
        status: "on_hold",
        hold_reason: "other",
        hold_reason_def_id: IDS.hrA,
        updated_at: T0,
      }).ok,
    ).toBe(true);
  });
});

// ----- the matrix of approvals (§78.2) -----

type Wo = typeof ROWS.woMine;
const WOS = ["woMine", "woTheirs", "woHelped", "woSiteB"] as const;

const worksOn = (wo: Row, person: string) =>
  wo.assignee_id === person ||
  (Array.isArray(wo.helper_ids) && (wo.helper_ids as unknown[]).includes(person));

/** Contracts §40 + §68.2: who reads a work order. */
function oracleReadsWo(a: Actor, wo: Row): boolean {
  const role = roleAt(a, wo.site_id);
  if (role === null) return false;
  return role !== "operator" || worksOn(wo, a.person_id);
}

/** Contracts §78.2: who may append an approval with `decision` on `wo`. */
function oracleAppend(a: Actor, wo: Row, decision: string): boolean {
  const role = roleAt(a, wo.site_id);
  if (role === null || role === "viewer") return false;
  if (!oracleReadsWo(a, wo)) return false;
  if (decision === "requested") return role !== "operator" || worksOn(wo, a.person_id);
  return roleAtLeast(role, "manager");
}

const approvalOn = (wo: Wo | Row, decision: string, by: string): Row => ({
  ...ROWS.approvalRequestedMine,
  id: `${String(wo.id).slice(0, 20)}AP0000`,
  work_order_id: wo.id,
  site_id: wo.site_id,
  decision,
  amount: decision === "approved" ? 1000 : null,
  note: decision === "rejected" ? "No budget" : null,
  by,
});

describe("approvals in the matrix (contracts §78.2)", () => {
  it("fixtures: the assignee asks, a manager at the site decides, a technician may not", () => {
    const op = actor("operator");
    const tech = actor("technician");
    const mgr = actor("manager");
    const ask = (a: Actor, wo: Row) =>
      canWrite(a, "approval", "append", approvalOn(wo, "requested", a.person_id), undefined, CTX);
    const decide = (a: Actor, wo: Row, d: string) =>
      canWrite(a, "approval", "append", approvalOn(wo, d, a.person_id), undefined, CTX);
    expect(ask(op, ROWS.woMine).ok).toBe(true);
    expect(ask(op, ROWS.woTheirs)).toEqual({ ok: false, reason: expect.any(String) });
    expect(ask(op, ROWS.woHelped).ok).toBe(true);
    expect(ask(tech, ROWS.woTheirs).ok).toBe(true);
    expect(decide(tech, ROWS.woTheirs, "approved")).toEqual({
      ok: false,
      reason: APPROVAL_NOT_ALLOWED,
    });
    expect(decide(op, ROWS.woMine, "approved")).toEqual({
      ok: false,
      reason: APPROVAL_NOT_ALLOWED,
    });
    expect(decide(mgr, ROWS.woTheirs, "approved").ok).toBe(true);
    expect(decide(mgr, ROWS.woTheirs, "rejected").ok).toBe(true);
    expect(decide(mgr, ROWS.woSiteB, "approved").ok).toBe(false);
    expect(decide(actor("viewer"), ROWS.woTheirs, "requested").ok).toBe(false);
    // «manager at A, technician at B»: decides at A only
    const mt = siteActor(IDS.manager, { [IDS.siteA]: "manager", [IDS.siteB]: "technician" });
    expect(decide(mt, ROWS.woTheirs, "approved").ok).toBe(true);
    expect(decide(mt, ROWS.woSiteB, "approved")).toEqual({
      ok: false,
      reason: APPROVAL_NOT_ALLOWED,
    });
    expect(ask(mt, ROWS.woSiteB).ok).toBe(true);
    // never edited
    expect(canWrite(mgr, "approval", "update", ROWS.approvalApprovedTheirs, {}, CTX).ok).toBe(
      false,
    );
    expect(readFilter(mgr, "approval")).toEqual({
      kind: "via-parent",
      parent: { entity: "work_order", idColumn: "work_order_id" },
    });
  });

  it("property: canRead follows the work order's reader for every actor", () => {
    fc.assert(
      fc.property(
        arbActor,
        fc.constantFrom(...WOS),
        fc.constantFrom("requested", "approved", "rejected"),
        (a, key, decision) => {
          const wo = ROWS[key] as Row;
          const row = approvalOn(wo, decision, IDS.manager);
          const expected = oracleReadsWo(a, wo);
          return (
            canRead(a, "approval", row, CTX) === expected &&
            (visibleEntityIds(a, "approval", [row], CTX).length === 1) === expected
          );
        },
      ),
      { numRuns: 1000 },
    );
  });

  it("property: an append is allowed iff the oracle says so (roleAt at the work order's site)", () => {
    fc.assert(
      fc.property(
        arbActor,
        fc.constantFrom(...WOS),
        fc.constantFrom("requested", "approved", "rejected"),
        fc.constantFrom<WriteAction>("append", "create", "update", "delete"),
        (a, key, decision, action) => {
          const wo = ROWS[key] as Row;
          const row = approvalOn(wo, decision, a.person_id);
          const reachable = a.site_ids.includes(wo.site_id as string);
          const expected = action === "append" && reachable && oracleAppend(a, wo, decision);
          const d = canWrite(a, "approval", action, row, action === "update" ? {} : undefined, CTX);
          return d.ok === expected && (d.ok || d.reason.length > 0);
        },
      ),
      { numRuns: 1500 },
    );
  });

  it("property: a retract is the author's or a manager's at the site", () => {
    fc.assert(
      fc.property(arbActor, fc.constantFrom(...WOS), arbPerson, (a, key, by) => {
        const wo = ROWS[key] as Row;
        const original = approvalOn(wo, "requested", by);
        const role = roleAt(a, wo.site_id);
        const expected =
          a.site_ids.includes(wo.site_id as string) &&
          role !== null &&
          role !== "viewer" &&
          oracleReadsWo(a, wo) &&
          (roleAtLeast(role, "manager") || by === a.person_id);
        const d = canWrite(a, "approval", "retract", original, { ...original, retracts: "x" }, CTX);
        return d.ok === expected;
      }),
      { numRuns: 1000 },
    );
  });
});

// ----- the matrix of hold reasons (§78.5) -----

const arbDef: fc.Arbitrary<Row> = fc
  .option(fc.constantFrom(...SITES), { nil: null })
  .map((site_id) => ({ ...ROWS.hrA, site_id }));

function oracleReadDef(a: Actor, def: Row): boolean {
  return def.site_id == null || roleAt(a, def.site_id) !== null;
}

function oracleManagerAt(a: Actor, site: string | null): boolean {
  if (site === null) return a.site_ids.some((s) => roleAtLeast(roleAt(a, s), "manager"));
  return roleAtLeast(roleAt(a, site), "manager");
}

describe("hold reasons in the matrix (contracts §78.5)", () => {
  it("fixtures: everyone of the site reads them, managers write them", () => {
    for (const role of ROLES) {
      const a = actor(role);
      expect(canRead(a, "hold_reason_def", ROWS.hrA)).toBe(true);
      expect(canRead(a, "hold_reason_def", ROWS.hrOrg)).toBe(true);
      expect(canRead(a, "hold_reason_def", ROWS.hrSiteB)).toBe(false);
    }
    expect(canWrite(actor("manager"), "hold_reason_def", "create", ROWS.hrA).ok).toBe(true);
    expect(canWrite(actor("manager"), "hold_reason_def", "create", ROWS.hrOrg).ok).toBe(true);
    expect(canWrite(actor("manager"), "hold_reason_def", "create", ROWS.hrSiteB).ok).toBe(false);
    expect(canWrite(actor("technician"), "hold_reason_def", "create", ROWS.hrA)).toEqual({
      ok: false,
      reason: "technician may not create hold reasons",
    });
    expect(canWrite(actor("viewer"), "hold_reason_def", "create", ROWS.hrA).ok).toBe(false);
  });

  it("property: canRead and visibleEntityIds follow the rule (per-site roles, viewers)", () => {
    fc.assert(
      fc.property(arbActor, arbDef, fc.boolean(), (a, def, deleted) => {
        const row = deleted ? { ...def, deleted_at: T0 + 5 } : def;
        const expected = oracleReadDef(a, row);
        return (
          canRead(a, "hold_reason_def", row, CTX) === expected &&
          (visibleEntityIds(a, "hold_reason_def", [row]).length === 1) === expected
        );
      }),
      { numRuns: 1000 },
    );
  });

  it("property: canWrite is a manager at the def's site (both for a move), any manager for an org-wide one", () => {
    fc.assert(
      fc.property(
        arbActor,
        arbDef,
        fc.constantFrom<WriteAction>("create", "update", "delete", "append", "retract"),
        fc.option(fc.option(fc.constantFrom(...SITES), { nil: null }), { nil: undefined }),
        (a, def, action, moveTo) => {
          const patch =
            action === "update"
              ? moveTo === undefined
                ? { label: "Renamed", updated_at: T0 + 1 }
                : { site_id: moveTo, updated_at: T0 + 1 }
              : undefined;
          const site = (def.site_id as string | null) ?? null;
          const reachable = (s: string | null) => s === null || a.site_ids.includes(s);
          const editable = action === "create" || action === "update" || action === "delete";
          const target = action === "update" && moveTo !== undefined ? moveTo : undefined;
          const expected =
            editable &&
            reachable(site) &&
            oracleManagerAt(a, site) &&
            (target === undefined ||
              target === site ||
              (reachable(target) && oracleManagerAt(a, target)));
          const d = canWrite(a, "hold_reason_def", action, def, patch, CTX);
          return d.ok === expected && (d.ok || d.reason.length > 0);
        },
      ),
      { numRuns: 1000 },
    );
  });

  it("the SQL filter selects exactly what canRead allows", () => {
    const db = createBetterSqlite3Driver(":memory:");
    db.exec("CREATE TABLE hold_reason_def (id TEXT PRIMARY KEY, site_id TEXT)");
    try {
      fc.assert(
        fc.property(arbActor, fc.array(arbDef, { maxLength: 8 }), (a, defs) => {
          db.exec("DELETE FROM hold_reason_def");
          const rows: Row[] = defs.map((d, i) => ({ ...d, id: `h${i}` }));
          for (const r of rows)
            db.run("INSERT INTO hold_reason_def VALUES (?, ?)", [
              r.id as string,
              (r.site_id as string | null) ?? null,
            ]);
          const expected = rows
            .filter((r) => canRead(a, "hold_reason_def", r))
            .map((r) => r.id as string)
            .sort();
          const f = readFilter(a, "hold_reason_def", "h");
          if (f.kind === "none") return expected.length === 0;
          if (f.kind === "all") return expected.length === rows.length;
          if (f.kind !== "where") return false;
          const got = db
            .all<{ id: string }>(
              `SELECT h.id FROM hold_reason_def h WHERE ${f.sql} ORDER BY h.id`,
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

  it("an operator moves the configurable reason with the status on their own work order", () => {
    const op = actor("operator");
    const patch = {
      status: "on_hold",
      hold_reason: "other",
      hold_reason_def_id: IDS.hrA,
      updated_at: T0,
    };
    expect(
      canWrite(op, "work_order", "update", { ...ROWS.woMine, status: "in_progress" }, patch).ok,
    ).toBe(true);
    expect(canWrite(op, "work_order", "update", ROWS.woTheirs, patch).ok).toBe(false);
  });
});
