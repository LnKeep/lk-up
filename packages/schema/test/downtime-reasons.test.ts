// Contracts §86: configurable downtime reasons in @lkup/schema — the §78.5 pattern. The matrix of
// `downtime_reason_def` against oracles built on `roleAt(actor, row.site_id)` with per-site roles
// and viewers (§68), `readFilter` ≡ `canRead` in SQLite (CLAUDE.md: the matrix has fast-check
// tests); a stop's `reason_def_id` in the matrix and the payload; and `reliabilityReason`, the one
// place where a def marked `planned` reads as the built-in `planned` for availability and MTBF
// (§55): a property that the figures of stops naming planned defs are the figures of the same stops
// with the built-in reason.

import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { createBetterSqlite3Driver } from "../src/drivers/better-sqlite3.ts";
import {
  type Actor,
  canRead,
  canWrite,
  type Row,
  readFilter,
  roleAt,
  roleAtLeast,
  visibleEntityIds,
  type WriteAction,
} from "../src/permissions.ts";
import {
  BREAKDOWN,
  PLANNED,
  type ReliabilityStop,
  reliabilityReason,
  reliabilityReport,
} from "../src/reliability.ts";
import { downtimeFromFields } from "../src/report-data/rows.ts";
import {
  DEFAULT_DOWNTIME_REASON,
  DOWNTIME_REASONS,
  downtimeReasonOf,
} from "../src/tables/downtime.ts";
import { DOWNTIME_REASON_LABEL_MAX } from "../src/tables/downtime-reasons.ts";
import { ROLES } from "../src/tables/people.ts";
import type { Role } from "../src/zod/enums.ts";
import { parsePayload } from "../src/zod/index.ts";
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

const arbDef: fc.Arbitrary<Row> = fc
  .record({
    site_id: fc.option(fc.constantFrom(...SITES), { nil: null }),
    planned: fc.boolean(),
  })
  .map(({ site_id, planned }) => ({ ...ROWS.drA, site_id, planned }));

function oracleReadDef(a: Actor, def: Row): boolean {
  return def.site_id == null || roleAt(a, def.site_id) !== null;
}

function oracleManagerAt(a: Actor, site: string | null): boolean {
  if (site === null) return a.site_ids.some((s) => roleAtLeast(roleAt(a, s), "manager"));
  return roleAtLeast(roleAt(a, site), "manager");
}

describe("downtime reasons in the matrix (contracts §86.1)", () => {
  it("fixtures: everyone of the site reads them, managers write them", () => {
    for (const role of ROLES) {
      const a = actor(role);
      expect(canRead(a, "downtime_reason_def", ROWS.drA)).toBe(true);
      expect(canRead(a, "downtime_reason_def", ROWS.drOrg)).toBe(true);
      expect(canRead(a, "downtime_reason_def", ROWS.drSiteB)).toBe(false);
    }
    expect(canWrite(actor("manager"), "downtime_reason_def", "create", ROWS.drA).ok).toBe(true);
    expect(canWrite(actor("manager"), "downtime_reason_def", "create", ROWS.drOrg).ok).toBe(true);
    expect(canWrite(actor("manager"), "downtime_reason_def", "create", ROWS.drSiteB).ok).toBe(
      false,
    );
    expect(canWrite(actor("technician"), "downtime_reason_def", "create", ROWS.drA)).toEqual({
      ok: false,
      reason: "technician may not create downtime reasons",
    });
    expect(canWrite(actor("operator"), "downtime_reason_def", "create", ROWS.drA).ok).toBe(false);
    expect(canWrite(actor("viewer"), "downtime_reason_def", "create", ROWS.drA).ok).toBe(false);
  });

  it("property: canRead and visibleEntityIds follow the rule (per-site roles, viewers)", () => {
    fc.assert(
      fc.property(arbActor, arbDef, fc.boolean(), (a, def, deleted) => {
        const row = deleted ? { ...def, deleted_at: T0 + 5 } : def;
        const expected = oracleReadDef(a, row);
        return (
          canRead(a, "downtime_reason_def", row, CTX) === expected &&
          (visibleEntityIds(a, "downtime_reason_def", [row]).length === 1) === expected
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
        fc.boolean(),
        (a, def, action, moveTo, flip) => {
          const patch =
            action === "update"
              ? moveTo === undefined
                ? flip
                  ? { planned: !def.planned, updated_at: T0 + 1 }
                  : { label: "Renamed", updated_at: T0 + 1 }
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
          const d = canWrite(a, "downtime_reason_def", action, def, patch, CTX);
          return d.ok === expected && (d.ok || d.reason.length > 0);
        },
      ),
      { numRuns: 1000 },
    );
  });

  it("the SQL filter selects exactly what canRead allows", () => {
    const db = createBetterSqlite3Driver(":memory:");
    db.exec("CREATE TABLE downtime_reason_def (id TEXT PRIMARY KEY, site_id TEXT)");
    try {
      fc.assert(
        fc.property(arbActor, fc.array(arbDef, { maxLength: 8 }), (a, defs) => {
          db.exec("DELETE FROM downtime_reason_def");
          const rows: Row[] = defs.map((d, i) => ({ ...d, id: `d${i}` }));
          for (const r of rows)
            db.run("INSERT INTO downtime_reason_def VALUES (?, ?)", [
              r.id as string,
              (r.site_id as string | null) ?? null,
            ]);
          const expected = rows
            .filter((r) => canRead(a, "downtime_reason_def", r))
            .map((r) => r.id as string)
            .sort();
          const f = readFilter(a, "downtime_reason_def", "d");
          if (f.kind === "none") return expected.length === 0;
          if (f.kind === "all") return expected.length === rows.length;
          if (f.kind !== "where") return false;
          const got = db
            .all<{ id: string }>(
              `SELECT d.id FROM downtime_reason_def d WHERE ${f.sql} ORDER BY d.id`,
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

  it("a stop names a def with its create (an operator too); only technicians and up change it later", () => {
    const op = actor("operator");
    const stop = { ...ROWS.downMine, reason: "other", reason_def_id: IDS.drA };
    expect(canWrite(op, "downtime_event", "create", stop).ok).toBe(true);
    expect(
      canWrite(op, "downtime_event", "update", ROWS.downMine, { reason_def_id: IDS.drA }),
    ).toEqual({ ok: false, reason: "operator may not change reason_def_id on downtime" });
    expect(
      canWrite(actor("technician"), "downtime_event", "update", ROWS.downMine, {
        reason: "other",
        reason_def_id: IDS.drA,
      }).ok,
    ).toBe(true);
  });
});

describe("the payloads (contracts §86.1)", () => {
  it("a def: a label of 1–60 after trimming, planned a boolean; a stop's reason_def_id a ULID or null", () => {
    const base = { id: IDS.drA, created_at: T0, updated_at: T0, site_id: IDS.siteA, planned: true };
    expect(
      parsePayload("downtime_reason_def", "create", { ...base, label: "  Mould  " }),
    ).toMatchObject({ ok: true, data: { label: "Mould" } });
    expect(parsePayload("downtime_reason_def", "create", { ...base, label: " " }).ok).toBe(false);
    expect(
      parsePayload("downtime_reason_def", "create", {
        ...base,
        label: "x".repeat(DOWNTIME_REASON_LABEL_MAX + 1),
      }).ok,
    ).toBe(false);
    expect(
      parsePayload("downtime_reason_def", "create", { ...base, label: "QA", site_id: null }).ok,
    ).toBe(true);
    const stop = {
      id: IDS.downMine,
      created_at: T0,
      updated_at: T0,
      site_id: IDS.siteA,
      asset_id: IDS.assetA,
      started_at: T0,
      reason: "other",
    };
    expect(parsePayload("downtime_event", "create", { ...stop, reason_def_id: IDS.drA }).ok).toBe(
      true,
    );
    expect(
      parsePayload("downtime_event", "update", { reason_def_id: null, updated_at: T0 }).ok,
    ).toBe(true);
    expect(
      parsePayload("downtime_event", "update", { reason_def_id: "crane", updated_at: T0 }).ok,
    ).toBe(false);
  });
});

// ----- availability and MTBF (§86.2 → §55) -----

const HOUR = 3_600_000;
const PERIOD = { from: T0, to: T0 + 30 * 24 * HOUR };
const NOW = PERIOD.to + HOUR;
const ASSETS = ["a1", "a2", "a3"];

interface Draw {
  asset: number;
  start: number;
  length: number | null;
  reason: (typeof DOWNTIME_REASONS)[number];
  /** For `other`: no def, a planned def, an unplanned one. */
  def: "none" | "planned" | "unplanned";
}

const arbDraw: fc.Arbitrary<Draw> = fc.record({
  asset: fc.integer({ min: 0, max: ASSETS.length - 1 }),
  start: fc.integer({ min: -48, max: 30 * 24 }),
  length: fc.option(fc.integer({ min: 0, max: 72 }), { nil: null }),
  reason: fc.constantFrom(...DOWNTIME_REASONS),
  def: fc.constantFrom("none", "planned", "unplanned"),
});

const DEFS = {
  planned: { planned: true },
  unplanned: { planned: false },
} as const;

function stopOf(d: Draw, i: number, reason: string): ReliabilityStop {
  const started_at = T0 + d.start * HOUR;
  return {
    id: `s${i}`,
    asset_id: ASSETS[d.asset] ?? "a1",
    started_at,
    ended_at: d.length === null ? null : started_at + d.length * HOUR,
    reason,
    deleted: false,
  };
}

describe("the honest reason (contracts §144)", () => {
  it("lists nine built-in reasons, `unspecified` first, with the two new ones", () => {
    expect(DOWNTIME_REASONS).toEqual([
      "unspecified",
      "breakdown",
      "planned",
      "changeover",
      "no_operator",
      "no_material",
      "operator_error",
      "bad_material",
      "other",
    ]);
    expect(DEFAULT_DOWNTIME_REASON).toBe("unspecified");
  });

  it("downtimeReasonOf: a known code as is, anything else reads as unspecified", () => {
    for (const r of DOWNTIME_REASONS) expect(downtimeReasonOf(r)).toBe(r);
    for (const bad of [undefined, null, "", "crane", "BREAKDOWN", 7, {}, ["breakdown"]]) {
      expect(downtimeReasonOf(bad), String(bad)).toBe("unspecified");
    }
  });

  it("a replica record without a reason (or with an unknown one) reads as unspecified", () => {
    const fields = { site_id: "s", asset_id: "a", started_at: T0 };
    expect(downtimeFromFields("e1", fields).reason).toBe("unspecified");
    expect(downtimeFromFields("e2", { ...fields, reason: "from_the_future" }).reason).toBe(
      "unspecified",
    );
    expect(downtimeFromFields("e3", { ...fields, reason: "bad_material" }).reason).toBe(
      "bad_material",
    );
  });

  it("an unspecified stop is no failure: it counts in none of the figures", () => {
    const stop: ReliabilityStop = {
      id: "s1",
      asset_id: "a1",
      started_at: T0,
      ended_at: T0 + 5 * HOUR,
      reason: "unspecified",
      deleted: false,
    };
    const r = reliabilityReport([stop], [], ["a1"], PERIOD, NOW);
    expect(r.figures.failures).toBe(0);
    expect(r.figures.downtime_ms).toBe(0);
    expect(r.figures.availability).toBe(1);
    expect(r.unspecified).toEqual({ stops: 1, downtime_ms: 5 * HOUR });
  });
});

describe("reliabilityReason (contracts §86.2)", () => {
  it("a def marked planned reads as the built-in planned; anything else keeps its reason", () => {
    expect(reliabilityReason("other", { planned: true })).toBe(PLANNED);
    expect(reliabilityReason("other", { planned: false })).toBe("other");
    expect(reliabilityReason("other", null)).toBe("other");
    expect(reliabilityReason("other", undefined)).toBe("other");
    expect(reliabilityReason(BREAKDOWN, null)).toBe(BREAKDOWN);
    // a def only goes with `other` (the authority's `downtime_reason_def_needs_other`)
    expect(reliabilityReason(BREAKDOWN, { planned: true })).toBe(BREAKDOWN);
  });

  it("property: stops naming planned defs give the figures of the same stops with the built-in planned; unplanned defs those of other", () => {
    fc.assert(
      fc.property(fc.array(arbDraw, { maxLength: 12 }), (draws) => {
        const viaDefs = draws.map((d, i) => {
          const def = d.reason === "other" && d.def !== "none" ? DEFS[d.def] : null;
          return stopOf(d, i, reliabilityReason(d.reason, def));
        });
        const builtIn = draws.map((d, i) =>
          stopOf(d, i, d.reason === "other" && d.def === "planned" ? PLANNED : d.reason),
        );
        const a = reliabilityReport(viaDefs, [], ASSETS, PERIOD, NOW);
        const b = reliabilityReport(builtIn, [], ASSETS, PERIOD, NOW);
        return JSON.stringify(a) === JSON.stringify(b);
      }),
      { numRuns: 500 },
    );
  });
});
