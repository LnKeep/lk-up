// Contracts §91: the report builder's engine and the matrix of saved reports and dashboards.
// Engine properties: the groups partition the facts (their counts add up to the total, their
// sums to the total sum, with one group or two), the order of the facts changes nothing, an
// average is the sum over the facts that carry the number, a spec normalizes once, reloads from
// JSON to itself and is accepted by the zod payload, time keys bucket every moment of a range.
// Matrix properties (CLAUDE.md): read and write against oracles built on `roleAt(actor, site)`
// with per-site roles and viewers (§68), and `readFilter` ≡ `canRead` in SQLite.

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
  type WriteAction,
} from "../src/permissions.ts";
import { pmZone, wallOf } from "../src/pm.ts";
import {
  canonicalJson,
  DATASET_FIELDS,
  DATASET_GROUPS,
  defaultReportSpec,
  factKey,
  inReportRange,
  isTimeGroup,
  normalizeReportSpec,
  type ReportFact,
  reportRange,
  reportSpecProblem,
  runReport,
  timeKey,
  timeKeysBetween,
} from "../src/reports.ts";
import { ROLES } from "../src/tables/people.ts";
import {
  REPORT_CHARTS,
  REPORT_DATASETS,
  REPORT_FIELDS,
  REPORT_GROUPS,
  REPORT_PERIODS,
  REPORT_TIME_GROUPS,
  type ReportGroup,
  type ReportMetric,
} from "../src/tables/reports.ts";
import type { Role } from "../src/zod/enums.ts";
import { parsePayload } from "../src/zod/index.ts";
import { ReportSpecSchema } from "../src/zod/reports.ts";
import { actor, CTX, IDS, REPORT_SPEC, ROWS, siteActor, T0 } from "./helpers.ts";

const DAY = 86_400_000;
const ZONES = ["UTC", "America/Los_Angeles", "Europe/Madrid", "Asia/Kolkata"];
const SITES = ["S1", "S2", "S3"];
const ZONE_OF: Record<string, string> = {
  S1: "UTC",
  S2: "America/Los_Angeles",
  S3: "Asia/Kolkata",
};
const zoneOf = (site: string) => ZONE_OF[site] ?? "UTC";

// ----- arbitraries -----

const arbKey = fc.option(fc.constantFrom("a", "b", "c", "d"), { nil: null });

/** A fact with a date in 2026 (or none), a key for every non-time group, maybe a number per field. */
const arbFact: fc.Arbitrary<ReportFact> = fc.record({
  site_id: fc.constantFrom(...SITES),
  at: fc.option(fc.integer({ min: Date.UTC(2026, 0, 1), max: Date.UTC(2026, 11, 31) }), {
    nil: null,
  }),
  dims: fc.record({
    site: arbKey,
    asset: arbKey,
    category: arbKey,
    type: arbKey,
    priority: arbKey,
    status: arbKey,
    reason: arbKey,
    person: arbKey,
    team: arbKey,
  }),
  values: fc.record({
    // whole numbers: sums in any order are exact
    minutes: fc.option(fc.integer({ min: 0, max: 600 }), { nil: null }),
    cost: fc.option(fc.integer({ min: -500, max: 5000 }), { nil: null }),
    downtime_hours: fc.option(fc.integer({ min: 0, max: 48 }), { nil: null }),
    quantity: fc.option(fc.integer({ min: 0, max: 20 }), { nil: null }),
  }),
});

const arbMetric: fc.Arbitrary<ReportMetric> = fc.oneof(
  fc.constant({ op: "count" } as ReportMetric),
  fc.record({ op: fc.constantFrom("sum", "avg"), field: fc.constantFrom(...REPORT_FIELDS) }),
);

/** At most two groups, at most one of them a time group, no repeats. */
const arbGroup: fc.Arbitrary<ReportGroup[]> = fc
  .uniqueArray(fc.constantFrom(...REPORT_GROUPS), { maxLength: 2 })
  .filter((g) => g.filter(isTimeGroup).length <= 1);

/** Anything a spec might be: a saved one of an older shape, a hand-made URL, garbage. */
const arbRawSpec = fc.record(
  {
    v: fc.constantFrom(1, 2, "1"),
    dataset: fc.oneof(fc.constantFrom(...REPORT_DATASETS), fc.string()),
    query: fc.oneof(
      fc.constantFrom("", "status=open", "?priority=high", "x".repeat(2100)),
      fc.string(),
    ),
    period: fc.oneof(
      fc.record(
        {
          kind: fc.oneof(fc.constantFrom(...REPORT_PERIODS), fc.string()),
          from: fc.constantFrom("2026-09-01", "2026-02-30", "2026-10-31", "nope"),
          to: fc.constantFrom("2026-09-30", "2026-08-01", "2026-12-31"),
        },
        { requiredKeys: [] },
      ),
      fc.constant(null),
    ),
    date: fc.constantFrom("created", "done", "closed", "due", undefined),
    group: fc.array(fc.oneof(fc.constantFrom(...REPORT_GROUPS), fc.string()), { maxLength: 4 }),
    metric: fc.oneof(
      arbMetric,
      fc.record({ op: fc.string(), field: fc.string() }),
      fc.constant(null),
    ),
    chart: fc.oneof(fc.constantFrom(...REPORT_CHARTS), fc.string()),
  },
  { requiredKeys: [] },
);

function shuffled<T>(items: readonly T[], seed: number): T[] {
  const out = [...items];
  let s = seed;
  for (let i = out.length - 1; i > 0; i--) {
    s = (s * 1103515245 + 12345) % 2147483648;
    const j = s % (i + 1);
    [out[i], out[j]] = [out[j] as T, out[i] as T];
  }
  return out;
}

// ----- the engine -----

describe("runReport (contracts §91.1)", () => {
  it("fixture: open work by asset, then by month, counted and summed", () => {
    const at = (m: number, d: number) => Date.UTC(2026, m - 1, d, 12);
    const facts: ReportFact[] = [
      { site_id: "S1", at: at(9, 2), dims: { asset: "pump" }, values: { minutes: 30 } },
      { site_id: "S1", at: at(9, 20), dims: { asset: "pump" }, values: { minutes: 90 } },
      { site_id: "S1", at: at(10, 1), dims: { asset: "press" }, values: { minutes: null } },
      { site_id: "S1", at: at(8, 30), dims: { asset: null }, values: { minutes: 15 } },
    ];
    const counted = runReport(facts, ["asset"], { op: "count" }, zoneOf);
    expect(counted.rows.map((r) => [r.keys, r.value])).toEqual([
      [["pump"], 2],
      [["press"], 1],
      [[null], 1],
    ]);
    expect(counted.total.value).toBe(4);
    const summed = runReport(facts, ["asset", "month"], { op: "sum", field: "minutes" }, zoneOf);
    expect(summed.rows.map((r) => [r.keys, r.value])).toEqual([
      [["pump", "2026-09"], 120],
      [[null, "2026-08"], 15],
      [["press", "2026-10"], 0],
    ]);
    expect(summed.firsts.map((r) => [r.keys, r.value])).toEqual([
      [["pump"], 120],
      [[null], 15],
      [["press"], 0],
    ]);
    expect(summed.total.sum).toBe(135);
    expect(summed.missing).toBe(1);
    const avg = runReport(facts, ["month"], { op: "avg", field: "minutes" }, zoneOf);
    // a time group in date order; October has no number: no average
    expect(avg.rows.map((r) => [r.keys, r.value])).toEqual([
      [["2026-08"], 15],
      [["2026-09"], 60],
      [["2026-10"], null],
    ]);
    expect(avg.total.value).toBe(45);
    // no group: one total, no rows
    expect(runReport(facts, [], { op: "count" }, zoneOf).rows).toEqual([]);
  });

  it("the groups partition the facts: Σ counts = total count, Σ sums = total sum (one or two groups)", () => {
    fc.assert(
      fc.property(
        fc.array(arbFact, { maxLength: 60 }),
        arbGroup,
        arbMetric,
        (facts, group, metric) => {
          const r = runReport(facts, group, metric, zoneOf);
          const count = r.rows.reduce((s, row) => s + row.count, 0);
          const sum = r.rows.reduce((s, row) => s + row.sum, 0);
          const n = r.rows.reduce((s, row) => s + row.n, 0);
          const flat = runReport(facts, [], metric, zoneOf).total;
          expect(r.total).toEqual(flat);
          expect(r.total.count).toBe(facts.length);
          expect(r.missing).toBe(facts.length - r.total.n);
          if (group.length === 0) {
            expect(r.rows).toEqual([]);
            return;
          }
          expect(count).toBe(r.total.count);
          expect(sum).toBe(r.total.sum);
          expect(n).toBe(r.total.n);
          // each first key's total is the sum of its rows
          const firsts = r.firsts.reduce((s, row) => s + row.sum, 0);
          expect(firsts).toBe(r.total.sum);
          for (const first of r.firsts) {
            const inner = r.rows.filter((row) => row.keys[0] === first.keys[0]);
            expect(inner.reduce((s, row) => s + row.count, 0)).toBe(first.count);
            expect(inner.reduce((s, row) => s + row.sum, 0)).toBe(first.sum);
          }
          // a group-by sum equals the ungrouped sum, for the metric shown too
          if (metric.op !== "avg") {
            expect(r.firsts.reduce((s, row) => s + (row.value ?? 0), 0)).toBe(r.total.value);
          } else {
            for (const row of r.rows) expect(row.value).toBe(row.n > 0 ? row.sum / row.n : null);
          }
        },
      ),
      { numRuns: 400 },
    );
  });

  it("the order of the facts changes nothing", () => {
    fc.assert(
      fc.property(
        fc.array(arbFact, { maxLength: 40 }),
        arbGroup,
        arbMetric,
        fc.integer({ min: 1, max: 1_000_000 }),
        (facts, group, metric, seed) => {
          const a = runReport(facts, group, metric, zoneOf);
          const b = runReport(shuffled(facts, seed), group, metric, zoneOf);
          expect(b).toEqual(a);
        },
      ),
      { numRuns: 300 },
    );
  });

  it("a time group dates each fact on its site's calendar", () => {
    // 2026-09-30 23:30 UTC is still the 30th in Los Angeles, already 1 October in Kolkata
    const at = Date.UTC(2026, 8, 30, 23, 30);
    const facts: ReportFact[] = [
      { site_id: "S2", at, dims: {}, values: {} },
      { site_id: "S3", at, dims: {}, values: {} },
    ];
    const r = runReport(facts, ["month"], { op: "count" }, zoneOf);
    expect(r.rows.map((row) => row.keys[0])).toEqual(["2026-09", "2026-10"]);
    expect(timeKey("week", Date.UTC(2026, 8, 27, 12), "UTC")).toBe("2026-09-21");
    expect(timeKey("week", Date.UTC(2026, 8, 28, 12), "UTC")).toBe("2026-09-28");
    expect(timeKey("day", Date.UTC(2026, 8, 28, 3), "America/Los_Angeles")).toBe("2026-09-27");
  });

  it("a remembered time key is the key itself (quarter-hour zones, DST, odd historical offsets)", () => {
    const zones = [
      "UTC",
      "America/Los_Angeles",
      "Asia/Kathmandu",
      "Asia/Kolkata",
      "Africa/Monrovia",
    ];
    const cache = new Map<string, string | false>();
    fc.assert(
      fc.property(
        fc.constantFrom(...REPORT_TIME_GROUPS),
        fc.constantFrom(...zones),
        fc.integer({ min: Date.UTC(1965, 0, 1), max: Date.UTC(2030, 0, 1) }),
        (group, zone, at) => {
          const fact: ReportFact = { site_id: zone, at, dims: {}, values: {} };
          const plain = factKey(fact, group, (z) => z);
          // twice: the second read comes from the cache
          expect(factKey(fact, group, (z) => z, cache)).toBe(plain);
          expect(factKey(fact, group, (z) => z, cache)).toBe(plain);
        },
      ),
      { numRuns: 2000 },
    );
  });

  it("time keys: every moment of a range falls on a key between its ends, consecutive and unique", () => {
    fc.assert(
      fc.property(
        fc.constantFrom(...REPORT_TIME_GROUPS),
        fc.constantFrom(...ZONES),
        fc.integer({ min: Date.UTC(2025, 0, 1), max: Date.UTC(2027, 0, 1) }),
        fc.integer({ min: 0, max: 200 * DAY }),
        fc.array(fc.double({ min: 0, max: 1, noNaN: true }), { maxLength: 10 }),
        (group, zone, from, span, picks) => {
          const to = from + span;
          const keys = timeKeysBetween(group, timeKey(group, from, zone), timeKey(group, to, zone));
          expect(new Set(keys).size).toBe(keys.length);
          expect([...keys].sort()).toEqual(keys);
          for (const p of picks) {
            const at = from + Math.floor(p * span);
            expect(keys).toContain(timeKey(group, at, zone));
          }
        },
      ),
      { numRuns: 200 },
    );
  });
});

describe("the period (contracts §91.1)", () => {
  it("holds now for every period that runs through today; ends after it starts", () => {
    fc.assert(
      fc.property(
        fc.constantFrom(...REPORT_PERIODS.filter((k) => k !== "custom" && k !== "all")),
        fc.constantFrom(...ZONES),
        fc.integer({ min: Date.UTC(2025, 0, 1), max: Date.UTC(2027, 0, 1) }),
        (kind, zone, now) => {
          const range = reportRange({ kind }, now, zone);
          expect(range).not.toBeNull();
          if (!range) return;
          expect(range.from).toBeLessThan(range.to);
          expect(inReportRange(now, range)).toBe(true);
          // the start is a midnight on the zone's calendar
          const w = wallOf(range.from, pmZone(zone));
          expect([w.h, w.mi, w.s]).toEqual([0, 0, 0]);
        },
      ),
      { numRuns: 300 },
    );
  });

  it("fixtures: the last 30 days, a custom range and all time", () => {
    const now = Date.UTC(2026, 8, 27, 17); // 10:00 in Los Angeles
    const z = "America/Los_Angeles";
    const last30 = reportRange({ kind: "last30" }, now, z);
    expect(last30).toEqual({
      from: Date.UTC(2026, 7, 29, 7),
      to: Date.UTC(2026, 8, 28, 7),
    });
    expect(reportRange({ kind: "custom", from: "2026-09-01", to: "2026-09-30" }, now, z)).toEqual({
      from: Date.UTC(2026, 8, 1, 7),
      to: Date.UTC(2026, 9, 1, 7),
    });
    expect(reportRange({ kind: "all" }, now, z)).toBeNull();
    expect(inReportRange(5, null)).toBe(true);
    expect(inReportRange(null, null)).toBe(false);
  });
});

describe("the spec (contracts §91.1)", () => {
  it("normalizes once, reloads from JSON to itself and is accepted by the payload schema", () => {
    fc.assert(
      fc.property(arbRawSpec, (raw) => {
        const spec = normalizeReportSpec(raw);
        expect(normalizeReportSpec(spec)).toEqual(spec);
        const reloaded = normalizeReportSpec(JSON.parse(JSON.stringify(spec)));
        expect(canonicalJson(reloaded)).toBe(canonicalJson(spec));
        expect(reportSpecProblem(spec)).toBeNull();
        expect(ReportSpecSchema.safeParse(spec).success).toBe(true);
        // its shape: what the dataset has, one time group at most, a line only over time
        expect(spec.group.length).toBeLessThanOrEqual(2);
        expect(spec.group.filter(isTimeGroup).length).toBeLessThanOrEqual(1);
        for (const g of spec.group) expect(DATASET_GROUPS[spec.dataset]).toContain(g);
        if (spec.metric.op !== "count")
          expect(DATASET_FIELDS[spec.dataset]).toContain(spec.metric.field);
        if (spec.chart === "line") expect(spec.group.some(isTimeGroup)).toBe(true);
        if (spec.chart === "bar") expect(spec.group.length).toBeGreaterThan(0);
      }),
      { numRuns: 1000 },
    );
  });

  it("a query of question marks normalizes once (the gate's counterexample, seed 621728466)", () => {
    const spec = normalizeReportSpec({ query: "??" });
    expect(spec.query).toBe("");
    expect(normalizeReportSpec(spec)).toEqual(spec);
    expect(normalizeReportSpec({ query: "??status=open" }).query).toBe("status=open");
  });

  it("a saved spec reloads to the same result", () => {
    fc.assert(
      fc.property(arbRawSpec, fc.array(arbFact, { maxLength: 30 }), (raw, facts) => {
        const spec = normalizeReportSpec(raw);
        const saved = JSON.parse(JSON.stringify(spec));
        const again = normalizeReportSpec(saved);
        expect(runReport(facts, again.group, again.metric, zoneOf)).toEqual(
          runReport(facts, spec.group, spec.metric, zoneOf),
        );
      }),
      { numRuns: 300 },
    );
  });

  it("fixtures: what a spec keeps and what it drops", () => {
    expect(defaultReportSpec()).toEqual({
      v: 1,
      dataset: "work_orders",
      query: "",
      period: { kind: "month" },
      group: ["site"],
      metric: { op: "count" },
      chart: "table",
    });
    const odd = normalizeReportSpec({
      dataset: "requests",
      query: "?status=new",
      period: { kind: "custom", from: "2026-09-30", to: "2026-09-01" },
      group: ["type", "month", "week", "priority", "asset"],
      metric: { op: "sum", field: "cost" },
      chart: "line",
      date: "done",
    });
    expect(odd).toEqual({
      v: 1,
      dataset: "requests",
      query: "status=new",
      period: { kind: "month" },
      group: ["month", "priority"],
      metric: { op: "count" },
      chart: "line",
    });
    expect(reportSpecProblem({ ...REPORT_SPEC, group: ["asset", "asset"] })).toBe(
      "report_spec_not_normal",
    );
    expect(reportSpecProblem(REPORT_SPEC)).toBeNull();
    const wo = normalizeReportSpec({ ...REPORT_SPEC, date: "done" });
    expect(wo.date).toBe("done");
    expect(normalizeReportSpec({ ...REPORT_SPEC, date: "created" }).date).toBeUndefined();
  });

  it("the payloads: a saved report and a dashboard", () => {
    const report = { ...ROWS.reportMine } as Record<string, unknown>;
    for (const k of ["_clocks", "deleted_at", "deleted_by"]) delete report[k];
    expect(parsePayload("saved_report", "create", report).ok).toBe(true);
    expect(parsePayload("saved_report", "create", { ...report, name: "x".repeat(61) }).ok).toBe(
      false,
    );
    expect(
      parsePayload("saved_report", "create", { ...report, spec: { ...REPORT_SPEC, chart: "pie" } })
        .ok,
    ).toBe(false);
    expect(parsePayload("saved_report", "update", { spec: REPORT_SPEC, updated_at: T0 }).ok).toBe(
      true,
    );
    expect(parsePayload("saved_report", "update", { shared: true, updated_at: T0 }).ok).toBe(true);
    const dash = { ...ROWS.dashMine } as Record<string, unknown>;
    for (const k of ["_clocks", "deleted_at", "deleted_by"]) delete dash[k];
    expect(parsePayload("dashboard", "create", dash).ok).toBe(true);
    const tiles = Array.from({ length: 25 }, () => ({ kind: "block", block: "pm" }));
    expect(parsePayload("dashboard", "create", { ...dash, items: tiles }).ok).toBe(false);
    expect(
      parsePayload("dashboard", "create", { ...dash, items: [{ kind: "report", report_id: "x" }] })
        .ok,
    ).toBe(false);
    expect(parsePayload("dashboard", "create", { ...dash, period: "year" }).ok).toBe(false);
  });
});

// ----- the matrix (contracts §91.2) -----

const SITE_C = "01SITECNOTAFIXTURESITE0000";
const SITE_D = "01SITEDNOBODY0000000000000";
const ALL_SITES = [IDS.siteA, IDS.siteB, SITE_C, SITE_D];
const PEOPLE = [IDS.operator, IDS.technician, IDS.manager, IDS.admin, IDS.viewer, IDS.otherPerson];
const arbPerson = fc.constantFrom(...PEOPLE);
const arbSiteRole = fc.option(fc.constantFrom(...ROLES), { nil: undefined });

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

const ENTITIES = ["saved_report", "dashboard"] as const;

const arbRow: fc.Arbitrary<Row> = fc
  .record({
    person_id: arbPerson,
    site_id: fc.option(fc.constantFrom(...ALL_SITES), { nil: null }),
    shared: fc.boolean(),
  })
  .map((r) => ({ ...ROWS.reportMine, ...r }));

/** A manager or an admin at the site; at some site for an org-wide row. */
function managerAt(a: Actor, site: string | null): boolean {
  if (site === null) return a.site_ids.some((s) => roleAtLeast(roleAt(a, s), "manager"));
  return roleAtLeast(roleAt(a, site), "manager");
}

function oracleRead(a: Actor, row: Row): boolean {
  if (row.person_id === a.person_id) return true;
  return row.shared === true && managerAt(a, (row.site_id as string | null) ?? null);
}

describe("saved reports and dashboards in the matrix (contracts §91.2)", () => {
  it("fixtures: the owner reads theirs, managers of the site the shared ones, nobody else", () => {
    for (const entity of ENTITIES) {
      const mine = entity === "dashboard" ? ROWS.dashMine : ROWS.reportMine;
      const shared = entity === "dashboard" ? ROWS.dashShared : ROWS.reportShared;
      const orgShared = entity === "dashboard" ? ROWS.dashOrgShared : ROWS.reportOrgShared;
      const m = actor("manager");
      expect(canRead(m, entity, mine)).toBe(true);
      expect(canRead(m, entity, shared)).toBe(true);
      expect(canRead(m, entity, orgShared)).toBe(true);
      expect(canRead(m, entity, { ...shared, shared: false })).toBe(false);
      expect(canRead(actor("admin"), entity, shared)).toBe(true);
      expect(canRead(actor("admin"), entity, mine)).toBe(false);
      for (const role of ["technician", "operator", "viewer"] as const) {
        expect(canRead(actor(role), entity, shared)).toBe(false);
        expect(canRead(actor(role), entity, orgShared)).toBe(false);
      }
      // a manager of site A does not read site B's shared report
      expect(canRead(m, entity, { ...shared, site_id: IDS.siteB })).toBe(false);
      // a technician's own (a demoted owner) is still theirs to read
      expect(canRead(actor("technician"), entity, { ...mine, person_id: IDS.technician })).toBe(
        true,
      );
      // the owner writes, while a manager there; others never
      expect(canWrite(m, entity, "create", mine).ok).toBe(true);
      expect(canWrite(m, entity, "update", mine, { name: "x" }).ok).toBe(true);
      expect(canWrite(m, entity, "delete", mine).ok).toBe(true);
      expect(canWrite(m, entity, "update", shared, { name: "x" }).ok).toBe(false);
      expect(canWrite(actor("admin"), entity, "update", shared, { name: "x" }).ok).toBe(false);
      expect(canWrite(m, entity, "update", mine, { person_id: IDS.technician }).ok).toBe(false);
      const techOwn = { ...mine, person_id: IDS.technician };
      expect(canWrite(actor("technician"), entity, "create", techOwn).ok).toBe(false);
      expect(canWrite(m, entity, "append", mine).ok).toBe(false);
      // an org-wide one by a manager of any site, a move needs a manager at the target
      const mo = siteActor(IDS.manager, { [IDS.siteA]: "manager", [IDS.siteB]: "operator" });
      expect(canWrite(mo, entity, "create", { ...mine, site_id: null }).ok).toBe(true);
      expect(canWrite(mo, entity, "update", mine, { site_id: null }).ok).toBe(true);
      expect(canWrite(mo, entity, "update", mine, { site_id: IDS.siteB }).ok).toBe(false);
    }
    expect(
      canWrite(actor("technician"), "dashboard", "create", {
        ...ROWS.dashMine,
        person_id: IDS.technician,
      }),
    ).toEqual({
      ok: false,
      reason: "technician may not create dashboards",
    });
    expect(
      canWrite(actor("manager"), "saved_report", "update", ROWS.reportShared, { name: "x" }),
    ).toEqual({
      ok: false,
      reason: "only the owner may write saved reports",
    });
  });

  it("canRead follows the rule for every actor and row (per-site roles, viewers)", () => {
    fc.assert(
      fc.property(
        arbActor,
        fc.constantFrom(...ENTITIES),
        arbRow,
        fc.boolean(),
        (a, entity, row, deleted) => {
          const r = deleted ? { ...row, deleted_at: T0 + 5 } : row;
          return canRead(a, entity, r, CTX) === oracleRead(a, r);
        },
      ),
      { numRuns: 1000 },
    );
  });

  it("canWrite: the owner, a manager at the row's site (both sites for a move), never another owner", () => {
    fc.assert(
      fc.property(
        arbActor,
        fc.constantFrom(...ENTITIES),
        arbRow,
        fc.constantFrom<WriteAction>("create", "update", "delete", "append", "retract"),
        fc.option(fc.option(fc.constantFrom(...ALL_SITES), { nil: null }), { nil: undefined }),
        fc.option(arbPerson, { nil: undefined }),
        (a, entity, row, action, moveTo, giveTo) => {
          const patch =
            action === "update"
              ? {
                  name: "Renamed",
                  updated_at: T0 + 1,
                  ...(moveTo === undefined ? {} : { site_id: moveTo }),
                  ...(giveTo === undefined ? {} : { person_id: giveTo }),
                }
              : undefined;
          const site = (row.site_id as string | null) ?? null;
          const reachable = (s: string | null) => s === null || a.site_ids.includes(s);
          const editable = action === "create" || action === "update" || action === "delete";
          const target = action === "update" && moveTo !== undefined ? moveTo : undefined;
          const expected =
            editable &&
            row.person_id === a.person_id &&
            (giveTo === undefined || action !== "update" || giveTo === a.person_id) &&
            reachable(site) &&
            managerAt(a, site) &&
            (target === undefined ||
              target === site ||
              (reachable(target) && managerAt(a, target)));
          const d = canWrite(a, entity, action, row, patch, CTX);
          return d.ok === expected && (d.ok || d.reason.length > 0);
        },
      ),
      { numRuns: 2000 },
    );
  });

  it("the SQL filter selects exactly what canRead allows (booleans as SQLite keeps them)", () => {
    expect(readFilter(actor("technician"), "saved_report", "t")).toEqual({
      kind: "where",
      sql: "t.person_id = ?",
      params: [IDS.technician],
    });
    expect(readFilter(actor("manager"), "dashboard", "t")).toEqual({
      kind: "where",
      sql: "(t.person_id = ? OR (t.shared = 1 AND (t.site_id IS NULL OR t.site_id IN (?))))",
      params: [IDS.manager, IDS.siteA],
    });
    const db = createBetterSqlite3Driver(":memory:");
    db.exec("CREATE TABLE r (id TEXT PRIMARY KEY, person_id TEXT, site_id TEXT, shared INTEGER)");
    try {
      fc.assert(
        fc.property(
          arbActor,
          fc.constantFrom(...ENTITIES),
          fc.array(arbRow, { maxLength: 8 }),
          (a, entity, gen) => {
            db.exec("DELETE FROM r");
            const rows: Row[] = gen.map((t, i) => ({ ...t, id: `r${i}` }));
            for (const row of rows)
              db.run("INSERT INTO r VALUES (?, ?, ?, ?)", [
                row.id as string,
                row.person_id as string,
                (row.site_id as string | null) ?? null,
                row.shared ? 1 : 0,
              ]);
            const expected = rows
              .filter((row) => canRead(a, entity, row))
              .map((row) => row.id as string)
              .sort();
            const f = readFilter(a, entity, "t");
            if (f.kind !== "where") return false;
            const got = db
              .all<{ id: string }>(`SELECT t.id FROM r t WHERE ${f.sql} ORDER BY t.id`, f.params)
              .map((row) => row.id);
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
