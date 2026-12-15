// Bulk edits and bulk PM (contracts §79): the plan functions. Properties: every picked row is
// either changed or skipped, never both, in the rows' order; a skipped row has no op; a change is
// exactly what the single edit's builder writes for that row (`woStatusWrites`, `reassignPatch`,
// `patchFor`, `pmPatchFor`, `pmActivePatch`, `createPmPayload` — called here directly); the
// oracle judges by the role at the row's site (`roleAt`), never `actor.role`.

import {
  type Actor,
  canWrite,
  HOLD_REASONS,
  PM_INTERVAL_UNITS,
  PRIORITIES,
  type Role,
  roleAt,
  WO_TRANSITIONS,
  type WoStatus,
} from "@lkup/schema";
import { woStatusWrites } from "@lkup/sync";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { IMPORT_CHUNK } from "../components/CsvImport.tsx";
import {
  BULK_CHUNK,
  type BulkPmRow,
  type BulkWoRow,
  chunkChanges,
  matchingCounter,
  type PlannedChange,
  type PmBulkChange,
  planBulk,
  planPmBulk,
  planPmCreate,
  pmValuesFor,
  reachableStatuses,
  type WoBulkChange,
} from "./bulk.ts";
import { reassignPatch } from "./calendar.ts";
import type { MeterRow } from "./meters.ts";
import {
  checklistOf,
  createPmPayload,
  emptyPmForm,
  formFromSchedule,
  pmActivePatch,
  pmPatchFor,
} from "./pm.ts";
import { formFromRecord, patchFor } from "./wo-form.ts";

const S1 = "01J000000000000000000000S1";
const S2 = "01J000000000000000000000S2";
const ME = "01J0000000000000000000PME1";
const ANN = "01J0000000000000000000PAN1";
const BOB = "01J0000000000000000000PB0B";
const T_ORG = "01J00000000000000000000TM1";
const T_S1 = "01J00000000000000000000TM2";
const CAT = "01J00000000000000000000CA1";
/** Configurable hold reasons (contracts §78.5, §96.3): one of site 1, one org-wide. */
const DEF_S1 = "01J00000000000000000000HR1";
const DEF_ORG = "01J00000000000000000000HR2";
const NOW = Date.UTC(2026, 9, 2, 12);
const ZONES: Record<string, string> = { [S1]: "America/Los_Angeles", [S2]: "Asia/Tokyo" };
const STATUSES: WoStatus[] = ["open", "in_progress", "on_hold", "done", "closed"];
const ROLE_LIST: Role[] = ["viewer", "operator", "technician", "manager", "admin"];

const members: Record<string, string[]> = { [S1]: [ME, ANN], [S2]: [ME, BOB] };
const checks = {
  isMember: (p: string, s: string) => members[s]?.includes(p) ?? false,
  teamFits: (t: string, s: string) => t === T_ORG || (t === T_S1 && s === S1),
  holdReasonFits: (d: string, s: string) => d === DEF_ORG || (d === DEF_S1 && s === S1),
};

const actorArb: fc.Arbitrary<Actor> = fc
  .record({
    s1: fc.option(fc.constantFrom(...ROLE_LIST), { nil: undefined }),
    s2: fc.option(fc.constantFrom(...ROLE_LIST), { nil: undefined }),
  })
  .filter((r) => r.s1 !== undefined || r.s2 !== undefined)
  .map((r) => {
    const site_roles: Record<string, Role> = {};
    if (r.s1) site_roles[S1] = r.s1;
    if (r.s2) site_roles[S2] = r.s2;
    const roles = Object.values(site_roles);
    const role = roles.reduce((a, b) => (ROLE_LIST.indexOf(a) >= ROLE_LIST.indexOf(b) ? a : b));
    return { person_id: ME, role, site_ids: Object.keys(site_roles), site_roles };
  });

const person = fc.constantFrom<string | null>(null, ME, ANN, BOB);
const woRowArb: fc.Arbitrary<BulkWoRow> = fc
  .record({
    n: fc.integer({ min: 1, max: 99_999 }),
    site: fc.constantFrom(S1, S2),
    status: fc.constantFrom(...STATUSES),
    assignee: person,
    helpers: fc.subarray([ME, ANN, BOB]),
    team: fc.constantFrom<string | null>(null, T_ORG, T_S1),
    priority: fc.constantFrom(...PRIORITIES),
    category: fc.constantFrom<string | null>(null, CAT),
    due: fc.option(fc.integer({ min: NOW - 30 * 86_400_000, max: NOW + 30 * 86_400_000 }), {
      nil: null,
    }),
    holdDef: fc.constantFrom<string | null>(null, DEF_S1, DEF_ORG),
  })
  .map((r) => {
    const fields: Record<string, unknown> = {
      site_id: r.site,
      title: `WO ${r.n}`,
      status: r.status,
      priority: r.priority,
      type: "corrective",
    };
    if (r.assignee) fields.assignee_id = r.assignee;
    const helpers = r.helpers.filter((h) => h !== r.assignee);
    if (helpers.length > 0) fields.helper_ids = helpers;
    if (r.team) fields.team_id = r.team;
    if (r.category) fields.category_id = r.category;
    if (r.due !== null) fields.due_at = r.due;
    if (r.status === "on_hold") {
      fields.hold_reason = r.holdDef ? "other" : "waiting_parts";
      if (r.holdDef) fields.hold_reason_def_id = r.holdDef;
    }
    return {
      id: `01J00000000000000000W${String(r.n).padStart(5, "0")}`,
      fields,
      zone: ZONES[r.site] ?? "UTC",
    };
  });

const woRowsArb = fc.uniqueArray(woRowArb, { selector: (r) => r.id, maxLength: 40 });

const woChangeArb: fc.Arbitrary<WoBulkChange> = fc.oneof(
  fc.record({
    field: fc.constant("status" as const),
    to: fc.constantFrom(...STATUSES),
    reason: fc.constantFrom(...HOLD_REASONS),
    reasonDefId: fc.constantFrom<string | null>(null, DEF_S1, DEF_ORG),
  }),
  fc.record({ field: fc.constant("assignee" as const), person }),
  fc.record({
    field: fc.constant("team" as const),
    team: fc.constantFrom<string | null>(null, T_ORG, T_S1),
  }),
  fc.record({ field: fc.constant("priority" as const), priority: fc.constantFrom(...PRIORITIES) }),
  fc.record({
    field: fc.constant("due" as const),
    date: fc.constantFrom("", "2026-10-02", "2026-10-15", "2026-11-01"),
  }),
  fc.record({
    field: fc.constant("category" as const),
    category: fc.constantFrom<string | null>(null, CAT),
  }),
);

/** The single edit's writes, from the builders the screens call — for the row that changes. */
function singleEdit(row: BulkWoRow, change: WoBulkChange) {
  const status = row.fields.status as WoStatus;
  if (change.field === "status") {
    // the card's Hold sheet (contracts §78.5): a def rides with `other`, a held def is cleared
    const def = change.to === "on_hold" ? (change.reasonDefId ?? null) : null;
    return woStatusWrites({
      workOrderId: row.id,
      from: status,
      to: change.to,
      reason: change.to === "on_hold" ? (def ? "other" : change.reason) : null,
      reasonDefId: def,
      clearReasonDef: row.fields.hold_reason_def_id != null,
      personId: ME,
      now: NOW,
    });
  }
  const before = formFromRecord(row.fields, row.zone);
  const patch =
    change.field === "assignee"
      ? reassignPatch(
          {
            assigneeId: (row.fields.assignee_id as string | undefined) ?? null,
            helperIds: (row.fields.helper_ids as string[] | undefined) ?? [],
          },
          change.person,
        )
      : patchFor(
          before,
          {
            ...before,
            ...(change.field === "team" ? { team_id: change.team ?? "" } : {}),
            ...(change.field === "priority" ? { priority: change.priority } : {}),
            ...(change.field === "due" ? { due_date: change.date } : {}),
            ...(change.field === "category" ? { category_id: change.category ?? "" } : {}),
          },
          row.zone,
        );
  return [{ entity: "work_order", entity_id: row.id, kind: "update", payload: patch }];
}

describe("planBulk (work orders, contracts §79.2)", () => {
  it("each row is changed or skipped, in order; a change is the single edit's writes; skips write nothing", () => {
    fc.assert(
      fc.property(woRowsArb, woChangeArb, actorArb, (rows, change, actor) => {
        const plan = planBulk(rows, change, actor, { now: NOW, personId: ME, ...checks });
        const changed = plan.changes.map((c) => c.id);
        const skipped = plan.skips.map((s) => s.id);
        expect(new Set([...changed, ...skipped]).size).toBe(rows.length);
        expect(changed.length + skipped.length).toBe(rows.length);
        expect(changed).toEqual(rows.map((r) => r.id).filter((id) => changed.includes(id)));
        const byId = new Map(rows.map((r) => [r.id, r]));
        for (const c of plan.changes) {
          const row = byId.get(c.id);
          if (!row) throw new Error("unknown row");
          expect(c.writes).toEqual(singleEdit(row, change));
          // only rows of this id are touched
          for (const w of c.writes) {
            if (w.entity === "work_order") expect(w.entity_id).toBe(row.id);
            else expect(w.payload.work_order_id).toBe(row.id);
          }
          // the oracle: the role at the row's site, never `actor.role`
          const role = roleAt(actor, row.fields.site_id);
          expect(role).not.toBeNull();
          expect(role).not.toBe("viewer");
          const update = c.writes[0]?.payload ?? {};
          expect(
            canWrite(actor, "work_order", "update", { ...row.fields, id: row.id }, update).ok,
          ).toBe(true);
          const status = row.fields.status as WoStatus;
          expect(status).not.toBe("closed");
          if (change.field === "status") expect(WO_TRANSITIONS[status]).toContain(change.to);
          // contracts §96.3: a configurable reason only where the row's site has it
          if (change.field === "status" && change.to === "on_hold" && change.reasonDefId) {
            expect(checks.holdReasonFits(change.reasonDefId, row.fields.site_id as string)).toBe(
              true,
            );
          }
          if (change.field === "assignee" && change.person) {
            expect(checks.isMember(change.person, row.fields.site_id as string)).toBe(true);
          }
        }
        for (const s of plan.skips) {
          const row = byId.get(s.id);
          if (row?.fields.status === "closed") expect(s.reason).toBe("closed");
          expect(s.reason).not.toBe("invalid");
          if (s.reason === "hold_reason_site") {
            expect(change).toMatchObject({ field: "status", to: "on_hold", reasonDefId: DEF_S1 });
            expect(row?.fields.site_id).toBe(S2);
          }
          if (s.reason === "same") {
            const writes = singleEdit(row as BulkWoRow, change);
            if (change.field === "status") expect(row?.fields.status).toBe(change.to);
            else expect(writes[0]?.payload).toEqual({});
          }
        }
      }),
      { numRuns: 300 },
    );
  });

  it("a viewer at a site changes nothing there, even when a manager elsewhere", () => {
    const actor: Actor = {
      person_id: ME,
      role: "manager",
      site_ids: [S1, S2],
      site_roles: { [S1]: "viewer", [S2]: "manager" },
    };
    const rows: BulkWoRow[] = [
      { id: "A", fields: { site_id: S1, status: "open", title: "a" }, zone: "UTC" },
      { id: "B", fields: { site_id: S2, status: "open", title: "b" }, zone: "UTC" },
    ];
    const plan = planBulk(rows, { field: "priority", priority: "high" }, actor, {
      now: NOW,
      personId: ME,
    });
    expect(plan.changes.map((c) => c.id)).toEqual(["B"]);
    expect(plan.skips).toEqual([{ id: "A", reason: "not_allowed" }]);
  });

  it("a status change skips closed rows, rows already there and moves the machine refuses", () => {
    const actor: Actor = { person_id: ME, role: "manager", site_ids: [S1] };
    const row = (id: string, status: WoStatus): BulkWoRow => ({
      id,
      fields: { site_id: S1, status, title: id },
      zone: "UTC",
    });
    const plan = planBulk(
      [row("o", "open"), row("p", "in_progress"), row("d", "done"), row("c", "closed")],
      { field: "status", to: "in_progress", reason: null },
      actor,
      { now: NOW, personId: ME },
    );
    expect(plan.changes.map((c) => c.id)).toEqual(["o"]);
    expect(plan.changes[0]?.writes.map((w) => w.entity)).toEqual([
      "work_order",
      "wo_status_transition",
    ]);
    expect(plan.skips).toEqual([
      { id: "p", reason: "same" },
      { id: "d", reason: "transition" },
      { id: "c", reason: "closed" },
    ]);
  });

  it("a Start or Done past a label scan the work order asks for is applied all the same and marked «without scan» (contracts §89)", () => {
    const actor: Actor = { person_id: ME, role: "manager", site_ids: [S1] };
    const ASSET = "01J0000000000000000000ASS1";
    const row = (id: string, status: WoStatus, require_scan: string): BulkWoRow => ({
      id,
      fields: { site_id: S1, status, title: id, asset_id: ASSET, require_scan },
      zone: "UTC",
    });
    const scanned = (moment: "start" | "close") => [
      { work_order_id: "x", asset_id: ASSET, moment, manual: false, live: true },
    ];
    const facts: Record<string, ReturnType<typeof scanned>> = {
      s2: scanned("start"),
      d2: scanned("close"),
    };
    const ctx = { now: NOW, personId: ME, scanFacts: (id: string) => facts[id] ?? [] };
    const start = planBulk(
      [row("s1", "open", "start"), row("s2", "open", "both"), row("s3", "open", "close")],
      { field: "status", to: "in_progress", reason: null },
      actor,
      ctx,
    );
    expect(start.changes.map((c) => [c.id, c.withoutScan ?? false])).toEqual([
      ["s1", true],
      ["s2", false],
      ["s3", false],
    ]);
    const done = planBulk(
      [row("d1", "in_progress", "both"), row("d2", "in_progress", "close")],
      { field: "status", to: "done", reason: null },
      actor,
      ctx,
    );
    expect(done.changes.map((c) => [c.id, c.withoutScan ?? false])).toEqual([
      ["d1", true],
      ["d2", false],
    ]);
    // the writes are the single edit's, marked or not
    for (const c of [...start.changes, ...done.changes]) {
      const r = [...start.changes, ...done.changes].find((x) => x.id === c.id);
      expect(r?.writes.map((w) => w.entity)).toEqual(["work_order", "wo_status_transition"]);
    }
    // a work order without an asset asks for nothing
    const bare = planBulk(
      [
        {
          id: "n",
          fields: { site_id: S1, status: "open", title: "n", require_scan: "both" },
          zone: "UTC",
        },
      ],
      { field: "status", to: "in_progress", reason: null },
      actor,
      ctx,
    );
    expect(bare.changes[0]?.withoutScan).toBeUndefined();
  });

  it("a hold with a configurable reason holds the rows of its sites with `other` and skips the rest (contracts §96.3)", () => {
    const actor: Actor = { person_id: ME, role: "manager", site_ids: [S1, S2] };
    const rows: BulkWoRow[] = [
      { id: "a", fields: { site_id: S1, status: "in_progress", title: "a" }, zone: "UTC" },
      { id: "b", fields: { site_id: S2, status: "in_progress", title: "b" }, zone: "UTC" },
    ];
    const ctx = { now: NOW, personId: ME, ...checks };
    const site = planBulk(
      rows,
      { field: "status", to: "on_hold", reason: null, reasonDefId: DEF_S1 },
      actor,
      ctx,
    );
    expect(site.changes.map((c) => [c.id, c.writes[0]?.payload])).toEqual([
      ["a", { status: "on_hold", hold_reason: "other", hold_reason_def_id: DEF_S1 }],
    ]);
    // contracts §112.2: the history row names the reason too, the same one
    expect(site.changes[0]?.writes[1]?.payload).toMatchObject({
      reason: "other",
      reason_def_id: DEF_S1,
    });
    expect(site.skips).toEqual([{ id: "b", reason: "hold_reason_site" }]);
    const org = planBulk(
      rows,
      { field: "status", to: "on_hold", reason: null, reasonDefId: DEF_ORG },
      actor,
      ctx,
    );
    expect(org.changes.map((c) => c.writes[0]?.payload.hold_reason_def_id)).toEqual([
      DEF_ORG,
      DEF_ORG,
    ]);
    expect(org.changes.map((c) => c.writes[1]?.payload.reason_def_id)).toEqual([DEF_ORG, DEF_ORG]);
    // Resume of a row held with a def clears it, as the card does
    const resume = planBulk(
      [
        {
          id: "c",
          fields: {
            site_id: S1,
            status: "on_hold",
            hold_reason: "other",
            hold_reason_def_id: DEF_S1,
            title: "c",
          },
          zone: "UTC",
        },
      ],
      { field: "status", to: "in_progress", reason: null },
      actor,
      ctx,
    );
    expect(resume.changes[0]?.writes[0]?.payload).toEqual({
      status: "in_progress",
      hold_reason: null,
      hold_reason_def_id: null,
    });
    // … and the resume's own row names no reason (the hold's row keeps it)
    expect("reason_def_id" in (resume.changes[0]?.writes[1]?.payload ?? {})).toBe(false);
  });

  it("a hold carries the one reason on every row", () => {
    const actor: Actor = { person_id: ME, role: "technician", site_ids: [S1] };
    const plan = planBulk(
      [
        { id: "a", fields: { site_id: S1, status: "in_progress", title: "a" }, zone: "UTC" },
        { id: "b", fields: { site_id: S1, status: "in_progress", title: "b" }, zone: "UTC" },
      ],
      { field: "status", to: "on_hold", reason: "waiting_parts" },
      actor,
      { now: NOW, personId: ME },
    );
    expect(plan.changes.map((c) => c.writes[0]?.payload.hold_reason)).toEqual([
      "waiting_parts",
      "waiting_parts",
    ]);
  });

  it("a new assignee who helped leaves the helpers; a stranger to the site is skipped", () => {
    const actor: Actor = { person_id: ME, role: "manager", site_ids: [S1, S2] };
    const plan = planBulk(
      [
        {
          id: "a",
          fields: { site_id: S1, status: "open", title: "a", helper_ids: [ANN, ME] },
          zone: "UTC",
        },
        { id: "b", fields: { site_id: S2, status: "in_progress", title: "b" }, zone: "UTC" },
      ],
      { field: "assignee", person: ANN },
      actor,
      { now: NOW, personId: ME, ...checks },
    );
    expect(plan.changes[0]?.writes[0]?.payload).toEqual({ assignee_id: ANN, helper_ids: [ME] });
    expect(plan.skips).toEqual([{ id: "b", reason: "not_member" }]);
  });

  it("the Status pick offers the moves of the picked statuses", () => {
    expect(reachableStatuses(["open"])).toEqual(["in_progress"]);
    expect(reachableStatuses(["closed"])).toEqual([]);
    expect(reachableStatuses(["in_progress", "done"])).toEqual([
      "on_hold",
      "done",
      "closed",
      "open",
    ]);
  });

  it("chunks keep a row's update with its transition, 25 rows a chunk", () => {
    expect(BULK_CHUNK).toBe(IMPORT_CHUNK);
    const changes: PlannedChange[] = Array.from({ length: 60 }, (_, i) => ({
      id: String(i),
      writes: [
        { entity: "work_order", entity_id: String(i), kind: "update", payload: {} },
        { entity: "wo_status_transition", kind: "append", payload: { work_order_id: String(i) } },
      ],
    }));
    const chunks = chunkChanges(changes);
    expect(chunks.map((c) => c.length)).toEqual([50, 50, 20]);
    for (const chunk of chunks) {
      for (let i = 0; i < chunk.length; i += 2) {
        expect(chunk[i + 1]?.payload.work_order_id).toBe(chunk[i]?.entity_id);
      }
    }
  });
});

// ----- PM schedules -----

const pmRowArb: fc.Arbitrary<BulkPmRow> = fc
  .record({
    n: fc.integer({ min: 1, max: 99_999 }),
    site: fc.constantFrom(S1, S2),
    assignee: person,
    team: fc.constantFrom<string | null>(null, T_ORG, T_S1),
    active: fc.boolean(),
    meter: fc.boolean(),
    count: fc.integer({ min: 1, max: 12 }),
    unit: fc.constantFrom(...PM_INTERVAL_UNITS),
  })
  .map((r) => {
    const fields: Record<string, unknown> = {
      site_id: r.site,
      title: `PM ${r.n}`,
      priority: "medium",
      interval_count: r.count,
      interval_unit: r.unit,
      mode: r.meter ? "meter" : "fixed",
      start_at: NOW - 86_400_000,
      lead_days: 3,
      active: r.active,
      checklist: { version: 2, items: [{ id: "i1", label: "Oil", kind: "pass_fail" }] },
    };
    if (r.meter) Object.assign(fields, { meter_id: "M1", meter_interval: 250, meter_lead: 0 });
    if (r.assignee) fields.assignee_id = r.assignee;
    if (r.team) fields.team_id = r.team;
    return {
      id: `01J00000000000000000P${String(r.n).padStart(5, "0")}`,
      fields,
      zone: ZONES[r.site] ?? "UTC",
      lastDue: null,
    };
  });

const pmChangeArb: fc.Arbitrary<PmBulkChange> = fc.oneof(
  fc.record({ field: fc.constant("assignee" as const), person }),
  fc.record({
    field: fc.constant("team" as const),
    team: fc.constantFrom<string | null>(null, T_ORG, T_S1),
  }),
  fc.record({ field: fc.constant("active" as const), active: fc.boolean() }),
  fc.record({
    field: fc.constant("interval" as const),
    count: fc.integer({ min: 1, max: 12 }),
    unit: fc.constantFrom(...PM_INTERVAL_UNITS),
  }),
);

describe("planPmBulk (the PM list, contracts §79.3)", () => {
  it("a change is the schedule form's patch or Pause / Resume; managers at the row's site only", () => {
    fc.assert(
      fc.property(
        fc.uniqueArray(pmRowArb, { selector: (r) => r.id, maxLength: 30 }),
        pmChangeArb,
        actorArb,
        (rows, change, actor) => {
          const plan = planPmBulk(rows, change, actor, checks);
          expect(plan.changes.length + plan.skips.length).toBe(rows.length);
          const byId = new Map(rows.map((r) => [r.id, r]));
          for (const c of plan.changes) {
            const row = byId.get(c.id) as BulkPmRow;
            const before = formFromSchedule(row.fields, row.lastDue, row.zone);
            const version = checklistOf(row.fields.checklist)?.version ?? 0;
            const expected =
              change.field === "active"
                ? pmActivePatch(row.fields, change.active)
                : pmPatchFor(
                    before,
                    {
                      ...before,
                      ...(change.field === "assignee"
                        ? { assignee_id: change.person ?? "" }
                        : change.field === "team"
                          ? { team_id: change.team ?? "" }
                          : {
                              interval_count: String(change.count),
                              interval_unit: change.unit,
                            }),
                    },
                    row.zone,
                    version,
                  );
            expect(c.writes).toEqual([
              { entity: "pm_schedule", entity_id: row.id, kind: "update", payload: expected },
            ]);
            const allowed: Record<PmBulkChange["field"], string[]> = {
              assignee: ["assignee_id"],
              team: ["team_id"],
              active: ["active"],
              interval: ["interval_count", "interval_unit"],
            };
            for (const key of Object.keys(expected)) expect(allowed[change.field]).toContain(key);
            const role = roleAt(actor, row.fields.site_id);
            expect(role === "manager" || role === "admin").toBe(true);
            if (change.field === "interval") expect(row.fields.mode).not.toBe("meter");
          }
          for (const s of plan.skips) {
            const row = byId.get(s.id) as BulkPmRow;
            if (change.field === "interval" && row.fields.mode === "meter") {
              expect(s.reason).toBe("meter_schedule");
            }
          }
        },
      ),
      { numRuns: 200 },
    );
  });
});

// ----- PM for many assets -----

const AA = "01J000000000000000000000AA";
const AB = "01J000000000000000000000AB";
const AC = "01J000000000000000000000AC";
const AD = "01J000000000000000000000AD";
const MA = "01J000000000000000000000MA";
const MB = "01J000000000000000000000MB";
const MC = "01J000000000000000000000MC";
const PROC = "01J000000000000000000000PR";

const meters: MeterRow[] = [
  { id: MA, site_id: S1, asset_id: AA, name: "Run hours", unit: "h", kind: "counter", note: null },
  {
    id: MB,
    site_id: S1,
    asset_id: AB,
    name: " run  Hours",
    unit: "H",
    kind: "counter",
    note: null,
  },
  { id: MC, site_id: S1, asset_id: AC, name: "Strokes", unit: "pcs", kind: "counter", note: null },
];

describe("planPmCreate (bulk PM from the Assets list, contracts §79.3)", () => {
  const manager: Actor = {
    person_id: ME,
    role: "manager",
    site_ids: [S1, S2],
    site_roles: { [S1]: "manager", [S2]: "technician" },
  };
  const ctx = { zoneOf: (s: string) => ZONES[s] ?? "UTC", meters, ...checks };
  const assets = [
    { id: AA, siteId: S1 },
    { id: AB, siteId: S1 },
    { id: AC, siteId: S1 },
    { id: AD, siteId: S2 },
  ];

  it("one schedule per asset, each the create `/pm/new` makes for it; another site's technician is skipped", () => {
    const values = { ...emptyPmForm(), title: "Grease", start_date: "2026-10-05" };
    const plan = planPmCreate(assets, values, manager, ctx);
    expect(plan.changes.map((c) => c.id)).toEqual([AA, AB, AC]);
    expect(plan.skips).toEqual([{ id: AD, reason: "not_allowed" }]);
    for (const c of plan.changes) {
      const asset = assets.find((a) => a.id === c.id) as (typeof assets)[number];
      expect(c.writes).toEqual([
        {
          entity: "pm_schedule",
          kind: "create",
          payload: createPmPayload(pmValuesFor(values, asset, null), ZONES[S1] ?? "UTC"),
        },
      ]);
      expect(c.writes[0]?.payload.asset_id).toBe(c.id);
      expect(c.writes[0]?.payload.site_id).toBe(S1);
    }
  });

  it("a meter rule takes each asset's own counter like the chosen one, and names the assets without", () => {
    const values = {
      ...emptyPmForm(),
      title: "Oil",
      asset_id: AA,
      trigger: {
        trigger: "meter" as const,
        meter_id: MA,
        meter_interval: "250",
        meter_due: "",
        meter_lead: "0",
      },
    };
    const plan = planPmCreate(assets.slice(0, 3), values, manager, ctx);
    expect(plan.changes.map((c) => [c.id, c.writes[0]?.payload.meter_id])).toEqual([
      [AA, MA],
      [AB, MB],
    ]);
    expect(plan.skips).toEqual([{ id: AC, reason: "no_meter" }]);
    expect(matchingCounter(meters, AC, { name: "run hours", unit: "h" })).toBeUndefined();
  });

  it("an assignee or a team of another site, or a site's procedure, is skipped per asset", () => {
    const admin: Actor = { person_id: ME, role: "admin", site_ids: [S1, S2] };
    const base = { ...emptyPmForm(), title: "Check", start_date: "2026-10-05" };
    const two = [
      { id: AA, siteId: S1 },
      { id: AD, siteId: S2 },
    ];
    expect(planPmCreate(two, { ...base, assignee_id: ANN }, admin, ctx).skips).toEqual([
      { id: AD, reason: "not_member" },
    ]);
    expect(planPmCreate(two, { ...base, team_id: T_S1 }, admin, ctx).skips).toEqual([
      { id: AD, reason: "team_site" },
    ]);
    expect(
      planPmCreate(two, { ...base, procedure_id: PROC }, admin, {
        ...ctx,
        procedureSite: () => S1,
      }).skips,
    ).toEqual([{ id: AD, reason: "procedure_site" }]);
  });
});
