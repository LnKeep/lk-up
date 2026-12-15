// Contracts §99: the contractor's link. Property tests (CLAUDE.md: the matrix has fast-check tests)
// for the confined actor of §99.3 — it writes only its own work order and four kinds of rows on it,
// exactly what the same person may when they work on that work order, and reads only it and the
// rows read through it, `readFilter` ≡ `canRead` — and for the contractor people of §99.2: read by
// the person, admins and anyone with a role at the contractor's site (the oracle is `roleAt`),
// written by no node. Without `confined_to` the matrix is the one of before (every other test).

import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { createBetterSqlite3Driver } from "../src/drivers/better-sqlite3.ts";
import {
  type Actor,
  CONFINED_APPENDS,
  canRead,
  canWrite,
  type ReadContext,
  type Row,
  readFilter,
  roleAt,
  type WriteAction,
} from "../src/permissions.ts";
import { type EntityName, TABLES } from "../src/registry.ts";
import { ROLES } from "../src/tables/people.ts";
import type { Role } from "../src/zod/enums.ts";
import { CTX, IDS, ROWS, siteActor, T0 } from "./helpers.ts";

type RowKey = keyof typeof ROWS;

/** Every syncable fixture row with its entity (the list of `permissions-roles.test.ts`). */
const FIXTURES: Array<[EntityName, RowKey]> = (
  [
    ["org", ["org"]],
    ["site", ["siteA", "siteB"]],
    ["location", ["locationA"]],
    ["asset", ["assetA", "assetB", "positionA"]],
    ["work_order", ["woMine", "woTheirs", "woHelped", "woSiteB"]],
    ["pm_schedule", ["pmA", "pmSiteB"]],
    ["procedure", ["procOrg", "procA", "procSiteB"]],
    ["team", ["teamOrg", "teamA", "teamTechs", "teamSiteB"]],
    ["work_order_template", ["tplOrg", "tplA", "tplSiteB"]],
    ["hold_reason_def", ["hrOrg", "hrA", "hrSiteB"]],
    ["downtime_reason_def", ["drOrg", "drA", "drSiteB"]],
    ["approval", ["approvalRequestedMine", "approvalApprovedTheirs", "approvalRejectedSiteB"]],
    // Contracts §97.1: the links of one site (a cross-site link reads with both sites' roles —
    // the per-site equivalences hold for one site; `permissions-wo-links.test.ts` has the rest).
    ["wo_link", ["linkDupMine", "linkParentTheirs", "linkRelatedHelped"]],
    ["vendor", ["vendorOrg", "vendorA", "vendorSiteB"]],
    ["asset_template", ["atplOrg", "atplA", "atplSiteB"]],
    ["skill", ["skillOrg", "skillA", "skillSiteB"]],
    ["person_certification", ["certTech", "certOther"]],
    ["shift", ["shiftDay", "shiftNight", "shiftSiteB"]],
    ["shift_assignment", ["lineTechnician", "lineOperator", "lineSiteB"]],
    ["category", ["categoryAsset", "categoryWo", "categoryPart"]],
    ["downtime_event", ["downMine", "downTheirs", "downAnon", "downSiteB"]],
    ["checklist_result", ["resultOnMine", "resultOnTheirs", "resultOnSiteB"]],
    ["part", ["partA", "partSiteB"]],
    ["part_compatibility", ["compatA", "compatSiteB"]],
    ["part_site_limits", ["limitsA", "limitsSiteB"]],
    ["storeroom", ["storeroomA", "storeroomB"]],
    ["document", ["docA", "docSiteB", "docRestricted"]],
    ["component_instance", ["componentInstalled", "componentSpare", "componentSiteB"]],
    ["installation_record", ["recordOnInstalled", "recordSiteB"]],
    ["document_revision", ["revisionOnDocA", "revisionOnDocSiteB", "revisionOnRestricted"]],
    ["meter", ["meterA", "meterSiteB"]],
    ["meter_reading", ["readingOnMeterA", "readingOnMeterSiteB"]],
    [
      "work_order_asset",
      ["roundAssetOnMine", "roundAssetOnTheirs", "roundAssetOnHelped", "roundAssetOnSiteB"],
    ],
    ["scan_confirmation", ["scanOnMine", "scanOnTheirs", "scanOnHelped", "scanManual"]],
    ["labor_entry", ["laborOnMine", "laborOnTheirs", "laborOnHelped", "laborForOutsider"]],
    ["work_timer", ["timerMine", "timerTheirs", "timerStopped", "timerSiteB"]],
    ["additional_cost", ["costOnMine", "costOnTheirs", "costOnSiteB"]],
    ["custom_field_def", ["defVoltage", "defPermit", "defRetired"]],
    [
      "custom_field_value",
      ["valueOnAssetA", "valueOnAssetB", "valueOnWoMine", "valueOnWoTheirs", "valueOnWoSiteB"],
    ],
    ["document_link", ["linkOnDocA", "linkOnDocSiteB"]],
    ["request", ["reqMine", "reqTheirs", "reqAnon", "reqSiteB", "reqAccepted"]],
    [
      "comment",
      [
        "commentOnReqMine",
        "commentOnReqAnon",
        "commentOnMine",
        "commentOnTheirs",
        "commentOnAsset",
      ],
    ],
    [
      "attachment_link",
      ["attachmentOnReqMine", "attachmentOnReqAnon", "attachmentOnMine", "attachmentOnCert"],
    ],
    ["wo_status_transition", ["transitionMine", "transitionTheirs"]],
    ["inventory_movement", ["consumptionByTech", "adjustmentByManager", "receipt"]],
    ["person", ["personOperator", "personTechnician", "personOther"]],
    ["membership", ["membershipOperator", "membershipTechnician", "membershipSiteB"]],
    ["notification", ["notifOperator", "notifTechnician"]],
    ["saved_view", ["viewOperator", "viewManager"]],
    ["saved_report", ["reportMine", "reportShared", "reportOrgShared", "reportSiteB"]],
    ["dashboard", ["dashMine", "dashShared", "dashOrgShared"]],
  ] as Array<[EntityName, RowKey[]]>
).flatMap(([entity, keys]) => keys.map((key): [EntityName, RowKey] => [entity, key]));

const SITE_C = "01SITECNOTAFIXTURESITE0000";
const CONTRACTOR = "01CONTRACTORPERSON00000000";
const PEOPLE = [
  IDS.operator,
  IDS.technician,
  IDS.manager,
  IDS.admin,
  IDS.viewer,
  IDS.otherPerson,
  CONTRACTOR,
];
const WORK_ORDERS = [IDS.woMine, IDS.woTheirs, IDS.woHelped, IDS.woSiteB];
const ACTIONS: WriteAction[] = ["create", "update", "append", "delete", "retract"];
const arbSiteRole = fc.option(fc.constantFrom(...ROLES), { nil: undefined });

/** A person with a random role (or none) at A, B and a site no fixture lives on. */
const arbActor: fc.Arbitrary<Actor> = fc
  .record({
    person: fc.constantFrom(...PEOPLE),
    a: arbSiteRole,
    b: arbSiteRole,
    c: arbSiteRole,
  })
  .map(({ person, a, b, c }) => {
    const roles: Record<string, Role> = {};
    if (a) roles[IDS.siteA] = a;
    if (b) roles[IDS.siteB] = b;
    if (c) roles[SITE_C] = c;
    return siteActor(person, roles);
  });

/** The same actor confined to one of the fixture work orders. */
const arbConfined = fc
  .tuple(arbActor, fc.constantFrom(...WORK_ORDERS))
  .map(([a, wo]): Actor => ({ ...a, confined_to: wo }));

/** What the server's hook gives a contractor: an operator at the work order's site, confined. */
const arbLinkActor = fc.constantFrom(...WORK_ORDERS).map((wo): Actor => {
  const site = (ROWS as Record<string, Row>)[
    Object.keys(ROWS).find((k) => (ROWS as Record<string, Row>)[k]?.id === wo) ?? ""
  ]?.site_id as string;
  return { ...siteActor(CONTRACTOR, { [site]: "operator" }), confined_to: wo };
});

const WO_PATCH_KEYS = [
  "status",
  "cause",
  "action",
  "closed_at",
  "closed_by",
  "updated_at",
  "assignee_id",
  "priority",
  "title",
  "helper_ids",
  "require_scan",
  "external_ref",
];
const arbPatch: fc.Arbitrary<Row | undefined> = fc.option(
  fc
    .subarray(WO_PATCH_KEYS, { minLength: 1, maxLength: 3 })
    .map((keys) =>
      Object.fromEntries(
        keys.map((k) => [k, k === "status" ? "in_progress" : k === "updated_at" ? T0 + 1 : null]),
      ),
    ),
  { nil: undefined },
);

/** The fixture row behind an id, when it is one of the work orders. */
function workOrderRow(id: string): Row {
  const key = Object.keys(ROWS).find((k) => (ROWS as Record<string, Row>)[k]?.id === id);
  return (ROWS as Record<string, Row>)[key ?? ""] as Row;
}

/** The work order a row hangs on (itself, or its parent through `TABLES[entity].parent`). */
function workOrderOf(entity: EntityName, row: Row): string | null {
  if (entity === "work_order") return typeof row.id === "string" ? row.id : null;
  const ref = TABLES[entity].parent;
  if (!ref) return null;
  const parentEntity = "entity" in ref ? ref.entity : row[ref.entityColumn];
  const id = row[ref.idColumn];
  return parentEntity === "work_order" && typeof id === "string" ? id : null;
}

/**
 * The oracle's world (contracts §99.3): the person is a helper of work order `wo` — the row and the
 * parent the context resolves — and not confined.
 */
function helped(a: Actor, wo: string): { actor: Actor; ctx: ReadContext; row: (r: Row) => Row } {
  const { confined_to: _c, ...unconfined } = a;
  const help = (r: Row): Row =>
    r.id === wo
      ? {
          ...r,
          helper_ids: [...(Array.isArray(r.helper_ids) ? r.helper_ids : []), a.person_id],
        }
      : r;
  return {
    actor: unconfined,
    ctx: {
      ...CTX,
      parent: (entity, id) => {
        const p = CTX.parent(entity, id);
        return p ? help(p) : p;
      },
    },
    row: help,
  };
}

describe("the confined actor (contracts §99.3)", () => {
  it("writes only its own work order: its update and the four appends on it", () => {
    fc.assert(
      fc.property(
        arbConfined,
        fc.constantFrom(...FIXTURES),
        fc.constantFrom(...ACTIONS),
        arbPatch,
        (a, [entity, key], action, patch) => {
          const row = ROWS[key] as Row;
          const p = action === "update" ? patch : undefined;
          const decision = canWrite(a, entity, action, row, p, CTX);
          if (!decision.ok) return true;
          const wo = workOrderOf(entity, row);
          const shape =
            (entity === "work_order" && action === "update") ||
            (CONFINED_APPENDS.has(entity) && action === "append");
          return shape && wo === a.confined_to;
        },
      ),
      { numRuns: 1000 },
    );
  });

  it("within its reach, decides exactly as the same person working on that work order", () => {
    fc.assert(
      fc.property(
        arbConfined,
        fc.constantFrom(...FIXTURES),
        fc.constantFrom(...ACTIONS),
        arbPatch,
        (a, [entity, key], action, patch) => {
          const row = ROWS[key] as Row;
          const wo = a.confined_to as string;
          if (workOrderOf(entity, row) !== wo) return true;
          const shape =
            (entity === "work_order" && action === "update") ||
            (CONFINED_APPENDS.has(entity) && action === "append");
          if (!shape) return !canWrite(a, entity, action, row, undefined, CTX).ok;
          const p = action === "update" ? patch : undefined;
          const h = helped(a, wo);
          return (
            canWrite(a, entity, action, row, p, CTX).ok ===
            canWrite(h.actor, entity, action, h.row(row), p, h.ctx).ok
          );
        },
      ),
      { numRuns: 1000 },
    );
  });

  it("the link's actor (an operator at the site) moves the status and answers: roleAt is the oracle", () => {
    fc.assert(
      fc.property(arbLinkActor, fc.constantFrom(...WORK_ORDERS), (a, other) => {
        const row = workOrderRow(other);
        const status = canWrite(a, "work_order", "update", row, { status: "in_progress" }, CTX);
        const assign = canWrite(a, "work_order", "update", row, { assignee_id: null }, CTX);
        const comment = canWrite(
          a,
          "comment",
          "append",
          { id: "c", entity: "work_order", entity_id: other, body: "x", by: a.person_id, at: T0 },
          undefined,
          CTX,
        );
        const mine = other === a.confined_to;
        const role = roleAt(a, row.site_id);
        expect(status.ok).toBe(mine && role === "operator");
        expect(comment.ok).toBe(mine && role === "operator");
        // Never past the operator's fields, even on its own work order.
        expect(assign.ok).toBe(false);
        // Never a create or a delete of a work order.
        expect(canWrite(a, "work_order", "create", { ...row, id: "n" }, undefined, CTX).ok).toBe(
          false,
        );
        expect(canWrite(a, "work_order", "delete", row, undefined, CTX).ok).toBe(false);
      }),
    );
  });

  it("reads only its work order and the rows read through it", () => {
    fc.assert(
      fc.property(arbConfined, fc.constantFrom(...FIXTURES), (a, [entity, key]) => {
        const row = ROWS[key] as Row;
        const wo = a.confined_to as string;
        const mayRead = canRead(a, entity, row, CTX);
        if (entity === "work_order") {
          return mayRead === (row.id === wo && roleAt(a, row.site_id) !== null);
        }
        if (!mayRead) return true;
        // Something else is read only through a parent chain that ends at its work order.
        const h = helped(a, wo);
        return workOrderOf(entity, row) === wo && canRead(h.actor, entity, row, h.ctx);
      }),
      { numRuns: 1000 },
    );
  });

  it("readFilter ≡ canRead in SQLite: work orders, and nothing at all of the rest", () => {
    const db = createBetterSqlite3Driver(":memory:");
    db.exec(
      "CREATE TABLE t (id TEXT PRIMARY KEY, site_id TEXT, assignee_id TEXT, helper_ids TEXT)",
    );
    const SITES = [IDS.siteA, IDS.siteB, SITE_C];
    const IDS_POOL = [...WORK_ORDERS, "01WORKORDEREXTRA0000000000"];
    try {
      fc.assert(
        fc.property(
          arbConfined,
          fc.array(
            fc.record({
              id: fc.constantFrom(...IDS_POOL),
              site_id: fc.constantFrom(...SITES),
              assignee_id: fc.option(fc.constantFrom(...PEOPLE), { nil: null }),
              helpers: fc.subarray(PEOPLE, { maxLength: 2 }),
            }),
            { maxLength: 8 },
          ),
          (a, rows) => {
            db.exec("DELETE FROM t");
            const unique = new Map<string, Row>();
            for (const r of rows) unique.set(r.id, r);
            for (const r of unique.values()) {
              db.run("INSERT INTO t VALUES (?, ?, ?, ?)", [
                r.id as string,
                r.site_id as string,
                (r.assignee_id as string | null) ?? null,
                JSON.stringify(r.helpers),
              ]);
            }
            const expected = [...unique.values()]
              .filter((r) => canRead(a, "work_order", { ...r, helper_ids: r.helpers }))
              .map((r) => r.id as string)
              .sort();
            const f = readFilter(a, "work_order", "t");
            if (f.kind !== "where") return false;
            const got = db
              .all<{ id: string }>(`SELECT t.id FROM t WHERE ${f.sql} ORDER BY t.id`, f.params)
              .map((r) => r.id);
            return JSON.stringify(got) === JSON.stringify(expected);
          },
        ),
        { numRuns: 300 },
      );
    } finally {
      db.close();
    }
    // Every other entity: what is read through a parent stays via-parent, the rest is none.
    fc.assert(
      fc.property(arbConfined, fc.constantFrom(...FIXTURES), (a, [entity]) => {
        if (entity === "work_order") return true;
        const f = readFilter(a, entity);
        return f.kind === "none" || f.kind === "via-parent";
      }),
    );
  });

  it("without confined_to nothing changes: the fields of the actor are all the matrix reads", () => {
    fc.assert(
      fc.property(
        arbActor,
        fc.constantFrom(...FIXTURES),
        fc.constantFrom(...ACTIONS),
        (a, [entity, key], action) => {
          const row = ROWS[key] as Row;
          const spelled: Actor = { ...a, confined_to: undefined };
          return (
            canRead(a, entity, row, CTX) === canRead(spelled, entity, row, CTX) &&
            canWrite(a, entity, action, row, undefined, CTX).ok ===
              canWrite(spelled, entity, action, row, undefined, CTX).ok
          );
        },
      ),
    );
  });
});

describe("contractor people (contracts §99.2)", () => {
  const SITES = [IDS.siteA, IDS.siteB, SITE_C, "01SITEDNOBODY0000000000000"];

  it("are read by the person, admins and anyone with a role at the contractor's site", () => {
    fc.assert(
      fc.property(arbActor, fc.constantFrom(...SITES), (a, site) => {
        const row: Row = {
          id: CONTRACTOR,
          name: "Acme",
          kind: "contractor",
          contractor_site_id: site,
        };
        const expected =
          a.person_id === CONTRACTOR || a.role === "admin" || roleAt(a, site) !== null;
        // No membership names a contractor (`contractor_no_membership`): CTX knows none.
        return canRead(a, "person", row, CTX) === expected;
      }),
      { numRuns: 500 },
    );
  });

  it("are written by no node, whatever the role; nobody names the contractor fields", () => {
    fc.assert(
      fc.property(
        arbActor,
        fc.constantFrom(...SITES),
        fc.constantFrom<WriteAction>("create", "update", "delete"),
        fc.constantFrom("kind", "contractor_site_id", "name", "email"),
        (a, site, action, field) => {
          const contractor: Row = {
            id: CONTRACTOR,
            name: "Acme",
            kind: "contractor",
            contractor_site_id: site,
          };
          const onContractor = canWrite(
            a,
            "person",
            action,
            contractor,
            action === "update" ? { [field]: "x" } : undefined,
            CTX,
          );
          // A staff person: a create naming kind, an update naming either field.
          const staff = ROWS.personOther as Row;
          const createNaming = canWrite(
            a,
            "person",
            "create",
            {
              id: "01NEWPERSON000000000000000",
              name: "N",
              kind: "contractor",
              contractor_site_id: site,
            },
            undefined,
            CTX,
          );
          const patchNaming =
            field === "kind" || field === "contractor_site_id"
              ? canWrite(a, "person", "update", staff, { [field]: null }, CTX).ok
              : false;
          return !onContractor.ok && !createNaming.ok && !patchNaming;
        },
      ),
      { numRuns: 500 },
    );
  });

  it("a staff person's rules are untouched: an admin still creates and edits one", () => {
    const admin = siteActor(IDS.admin, { [IDS.siteA]: "admin" });
    expect(
      canWrite(admin, "person", "create", { id: "01NEWSTAFF0000000000000000", name: "N" }).ok,
    ).toBe(true);
    expect(
      canWrite(admin, "person", "update", ROWS.personOther as Row, { name: "M" }, CTX).ok,
    ).toBe(true);
  });
});
