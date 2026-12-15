// Contracts §68: the `viewer` role and per-site roles. The matrix decides a site-scoped row by the
// role at its site (a dependent row by its parent's), org-wide rows by the highest role; a viewer
// reads like a technician and writes only what is theirs whatever the role. Property tests
// (CLAUDE.md: the matrix has fast-check tests) pin the three equivalences of §68.2: per-site ≡ the
// single-role actor of that site, `readFilter` ≡ `canRead`, and «every site at the same role» ≡
// the matrix before §68 (frozen in `fixtures/permissions-before-68.ts`).

import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { createBetterSqlite3Driver } from "../src/drivers/better-sqlite3.ts";
import {
  type Actor,
  canOpenRestricted,
  canRead,
  canWrite,
  type ReadContext,
  type Row,
  readFilter,
  readsLikeTechnician,
  roleAt,
  roleAtLeast,
  siteRoleGroups,
  type WriteAction,
} from "../src/permissions.ts";
import { ENTITY_NAMES, type EntityName, TABLES } from "../src/registry.ts";
import { ROLES } from "../src/tables/people.ts";
import type { Role } from "../src/zod/enums.ts";
import { MANAGER_PERSON_FIELDS } from "../src/zod/people.ts";
import * as before from "./fixtures/permissions-before-68.ts";
import {
  actor,
  arbAction,
  arbFixture,
  arbMixedActor,
  arbPatchOf,
  arbPerson,
  arbSiteRole,
  CTX,
  decidingSite,
  IDS,
  PEOPLE,
  ROWS,
  SITE_C,
  siteActor,
  T0,
} from "./helpers.ts";

const OLD_ROLES = ROLES.filter((r) => r !== "viewer");

/** Every site at the same pre-§68 role, with or without `site_roles` spelled out. */
const arbUniformActor: fc.Arbitrary<Actor> = fc
  .record({
    person: arbPerson,
    role: fc.constantFrom(...OLD_ROLES),
    sites: fc.subarray([IDS.siteA, IDS.siteB, SITE_C]),
    spelled: fc.boolean(),
  })
  .map(({ person, role, sites, spelled }) => {
    const base: Actor = { person_id: person, role, site_ids: sites };
    return spelled
      ? { ...base, site_roles: Object.fromEntries(sites.map((s) => [s, role])) }
      : base;
  });

/**
 * Entities born after §68 (contracts §69 `team`, §77 `work_order_template`, §78 `approval` and
 * `hold_reason_def`, §84 `vendor`, §85 `asset_template`, §87 `skill` and `person_certification`):
 * the frozen matrix of before never knew them, so the regression guard leaves them to their own
 * property tests (`permissions-teams.test.ts`, `permissions-templates.test.ts`,
 * `approvals.test.ts`, `permissions-vendors.test.ts`, `permissions-asset-templates.test.ts`,
 * `permissions-certifications.test.ts`); §89 `scan_confirmation` (`permissions-scan.test.ts`); §88 `shift` and `shift_assignment` (`permissions-shifts.test.ts`).
 */
const AFTER_68: ReadonlySet<EntityName> = new Set([
  // Contracts §118.1 (`permissions-custom-roles.test.ts`, `custom-roles.test.ts`).
  "custom_role",
  // Contracts §107.2 (`permissions-request-survey.test.ts`).
  "request_feedback",
  // Contracts §102.6 (`permissions-floor-plans.test.ts`).
  "floor_plan_pin",
  "team",
  "work_order_template",
  "approval",
  "hold_reason_def",
  "vendor",
  // Contracts §101.3 (`permissions-vendor-parts.test.ts`).
  "vendor_part",
  "vendor_document",
  // Contracts §122.7 (`permissions-budgets.test.ts`).
  "gl_code",
  "budget",
  // Contracts §103.5 (`permissions-purchasing.test.ts`).
  "purchase_order",
  "purchase_order_line",
  "po_approval",
  // Contracts §86.1 (`downtime-reasons.test.ts`).
  "downtime_reason_def",
  "asset_template",
  "skill",
  "person_certification",
  "scan_confirmation",
  "shift",
  "shift_assignment",
  // Contracts §94.1 (`parts-tidy.test.ts`).
  "part_site_limits",
  // Contracts §100.2 (`storerooms.test.ts`).
  "part_storeroom_limits",
  // Contracts §105.7 (`reservations.test.ts`).
  "part_reservation",
  // Contracts §91.2 (`reports.test.ts`).
  "saved_report",
  "dashboard",
  // Contracts §97.1 (`permissions-wo-links.test.ts`).
  "wo_link",
  // Contracts §106.3 (`permissions-tools.test.ts`).
  "tool",
  "tool_checkout",
  "tool_checkin",
  // Contracts §108.6 (`permissions-esign.test.ts`).
  "signature_proof",
  // Contracts §104.3 (`permissions-stock-count.test.ts`).
  "stock_count",
  "stock_count_line",
  // Contracts §170.3 (`permissions-inspections.test.ts`).
  "inspection",
]);
/**
 * Contracts §76: a part may be org-wide since (`site_id` null). The frozen matrix never knew such a
 * part: its `readFilter` gains `site_id IS NULL` and a move to null is allowed to a manager. The
 * guard keeps every site part and every move between sites; org-wide parts have their own
 * property tests (`permissions-org-parts.test.ts`).
 */
function bornAfter68(entity: EntityName, row: Row | null, move: unknown): boolean {
  if (AFTER_68.has(entity)) return true;
  // Contracts §87.1: a certificate's scan hangs on an entity the frozen matrix never knew.
  if (entity === "attachment_link" && row?.entity === "person_certification") return true;
  // Contracts §101.6: so does a vendor document's file.
  if (entity === "attachment_link" && row?.entity === "vendor_document") return true;
  // Contracts §103.5: and a purchase order's.
  if (entity === "attachment_link" && row?.entity === "purchase_order") return true;
  // Contracts §165: a remark is read by the operators of its site and not by managers when it is
  // floor-only; the frozen matrix knew only requests (`permissions-remarks.test.ts`).
  if (entity === "request" && row?.kind === "remark") return true;
  // Contracts §166.2: a comment with a `kind` («Seen») is the answer of whoever may change a
  // remark's status, never its writer; the frozen matrix knew plain comments only.
  if (entity === "comment" && row?.kind != null) return true;
  // Contracts §170.3: an operator reads a procedure the manager switched to Operator check; the
  // frozen matrix knew only unflagged ones (`permissions-inspections.test.ts`).
  if (entity === "procedure" && row?.operator_check === true) return true;
  // Contracts §166.4: a quick fix is created only as one's own assignment; the frozen matrix knew
  // plain work orders only (`permissions-remarks.test.ts`).
  if (entity === "work_order" && row?.quick_fix === true) return true;
  return entity === "part" && (row === null || row.site_id == null || move === null);
}
/**
 * A person update that may write only the hours per week (contracts §81.1): no patch (the «may
 * they update at all?» question) or one whose every key is in `MANAGER_PERSON_FIELDS` (the hours and
 * the `updated_at` stamp — a patch of the stamp alone turned up once, 2026-10-21).
 */
function capacityOnly(entity: EntityName, action: WriteAction, patch: unknown): boolean {
  if (entity !== "person" || action !== "update") return false;
  if (patch == null) return true;
  return Object.keys(patch as Record<string, unknown>).every((k) =>
    (MANAGER_PERSON_FIELDS as readonly string[]).includes(k),
  );
}
/**
 * The single-role actor of one site (§68.2): the same person and sites, that site's role — read
 * from `site_roles` here, not through `roleAt`, so the property checks the matrix against the
 * contract's own words (an admin anywhere is admin everywhere).
 */
function singleRoleAt(a: Actor, site: string): Actor {
  const own = a.site_roles?.[site];
  const role = a.role === "admin" || own === undefined ? a.role : own;
  return { person_id: a.person_id, role, site_ids: a.site_ids };
}

describe("roleAt and the site groups (contracts §68.2)", () => {
  it("is null outside the actor's sites, the site's own role inside, the highest role without site_roles", () => {
    const mixed = siteActor(IDS.manager, { [IDS.siteA]: "manager", [IDS.siteB]: "operator" });
    expect(mixed.role).toBe("manager");
    expect(roleAt(mixed, IDS.siteA)).toBe("manager");
    expect(roleAt(mixed, IDS.siteB)).toBe("operator");
    expect(roleAt(mixed, SITE_C)).toBeNull();
    expect(roleAt(mixed, null)).toBeNull();
    expect(roleAt(actor("technician", [IDS.siteA, IDS.siteB]), IDS.siteB)).toBe("technician");
    // a site_roles entry never lifts a site above the highest role, nor a prototype key a role
    const odd: Actor = {
      person_id: IDS.operator,
      role: "operator",
      site_ids: [IDS.siteA, "constructor"],
      site_roles: { [IDS.siteA]: "admin" },
    };
    expect(roleAt(odd, IDS.siteA)).toBe("operator");
    expect(roleAt(odd, "constructor")).toBe("operator");
  });

  it("an admin is admin at every site of theirs, a second lower membership does not lower them", () => {
    const admin = siteActor(IDS.admin, { [IDS.siteA]: "admin", [IDS.siteB]: "viewer" });
    expect(roleAt(admin, IDS.siteB)).toBe("admin");
    expect(siteRoleGroups(admin)).toEqual([{ role: "admin", site_ids: [IDS.siteA, IDS.siteB] }]);
  });

  it("groups keep site_ids order, and an actor without sites is one empty group of their role", () => {
    const a = siteActor(IDS.viewer, {
      [IDS.siteA]: "viewer",
      [IDS.siteB]: "technician",
      [SITE_C]: "viewer",
    });
    expect(siteRoleGroups(a)).toEqual([
      { role: "viewer", site_ids: [IDS.siteA, SITE_C] },
      { role: "technician", site_ids: [IDS.siteB] },
    ]);
    expect(siteRoleGroups(actor("manager", []))).toEqual([{ role: "manager", site_ids: [] }]);
  });

  it("ranks: viewer < operator < technician < manager < admin; viewers read like technicians", () => {
    expect(ROLES).toEqual(["viewer", "operator", "technician", "manager", "admin"]);
    expect(roleAtLeast("viewer", "operator")).toBe(false);
    expect(roleAtLeast("technician", "technician")).toBe(true);
    expect(roleAtLeast(null, "viewer")).toBe(false);
    expect(ROLES.filter(readsLikeTechnician)).toEqual(["viewer", "technician", "manager", "admin"]);
  });
});

describe("the world of §68.2: manager on A and operator on B; viewer on A and technician on B", () => {
  const mo = siteActor(IDS.operator, { [IDS.siteA]: "manager", [IDS.siteB]: "operator" });
  const vt = siteActor(IDS.viewer, { [IDS.siteA]: "viewer", [IDS.siteB]: "technician" });
  const onB = <T extends Row>(row: T, extra: Row = {}): T => ({
    ...row,
    site_id: IDS.siteB,
    ...extra,
  });

  it("manager on A: sees every work order, edits PM, triages; operator on B: only their own, no parts", () => {
    expect(canRead(mo, "work_order", ROWS.woTheirs)).toBe(true);
    expect(canWrite(mo, "pm_schedule", "update", ROWS.pmA, { title: "x" }, CTX).ok).toBe(true);
    expect(canWrite(mo, "request", "update", ROWS.reqTheirs, { status: "accepted" }, CTX).ok).toBe(
      true,
    );
    expect(canWrite(mo, "work_order", "create", ROWS.woTheirs, undefined, CTX).ok).toBe(true);
    expect(canRead(mo, "work_order", onB(ROWS.woTheirs))).toBe(false);
    expect(canRead(mo, "work_order", onB(ROWS.woMine))).toBe(true);
    expect(canRead(mo, "part", ROWS.partSiteB)).toBe(false);
    expect(canRead(mo, "part", ROWS.partA)).toBe(true);
    expect(canRead(mo, "pm_schedule", ROWS.pmSiteB)).toBe(false);
    const create = canWrite(mo, "work_order", "create", onB(ROWS.woTheirs), undefined, CTX);
    expect(create).toEqual({
      ok: false,
      reason: "operator may not create work orders (use a request)",
    });
    expect(canWrite(mo, "pm_schedule", "update", ROWS.pmSiteB, { title: "x" }, CTX).ok).toBe(false);
    // an operator's own request on B is still theirs to report
    expect(canWrite(mo, "request", "create", onB(ROWS.reqMine), undefined, CTX).ok).toBe(true);
    // the operator's own work order on B moves within the operator's fields only
    const mine = onB(ROWS.woMine);
    expect(canWrite(mo, "work_order", "update", mine, { status: "in_progress" }, CTX).ok).toBe(
      true,
    );
    expect(canWrite(mo, "work_order", "update", mine, { priority: "critical" }, CTX).ok).toBe(
      false,
    );
    // org-wide reference data: the highest role (a manager somewhere)
    expect(canWrite(mo, "category", "create", ROWS.categoryWo, undefined, CTX).ok).toBe(true);
    expect(canWrite(mo, "procedure", "update", ROWS.procOrg, { title: "x" }, CTX).ok).toBe(true);
    expect(canWrite(mo, "procedure", "update", ROWS.procSiteB, { title: "x" }, CTX).ok).toBe(false);
  });

  it("a move to another site needs the right role at both sites", () => {
    const toB = canWrite(mo, "asset", "update", ROWS.assetA, { site_id: IDS.siteB }, CTX);
    expect(toB).toEqual({ ok: false, reason: "operator may not update asset" });
    const two = siteActor(IDS.manager, { [IDS.siteA]: "manager", [IDS.siteB]: "manager" });
    expect(canWrite(two, "asset", "update", ROWS.assetA, { site_id: IDS.siteB }, CTX).ok).toBe(
      true,
    );
    // a site procedure made org-wide needs a manager somewhere (the highest role) and at its site
    expect(canWrite(mo, "procedure", "update", ROWS.procA, { site_id: null }, CTX).ok).toBe(true);
    expect(canWrite(mo, "procedure", "update", ROWS.procOrg, { site_id: IDS.siteB }, CTX).ok).toBe(
      false,
    );
  });

  it("viewer on A writes nothing on A and writes as a technician on B", () => {
    expect(canRead(vt, "work_order", ROWS.woTheirs)).toBe(true);
    expect(canRead(vt, "part", ROWS.partA)).toBe(true);
    expect(canRead(vt, "pm_schedule", ROWS.pmA)).toBe(true);
    expect(canRead(vt, "request", ROWS.reqAnon)).toBe(true);
    expect(canRead(vt, "procedure", ROWS.procOrg)).toBe(true);
    expect(canWrite(vt, "work_order", "update", ROWS.woTheirs, { status: "done" }, CTX).ok).toBe(
      false,
    );
    expect(canWrite(vt, "comment", "append", ROWS.commentOnTheirs, undefined, CTX).ok).toBe(false);
    expect(canWrite(vt, "checklist_result", "append", ROWS.resultOnTheirs, undefined, CTX).ok).toBe(
      false,
    );
    expect(canWrite(vt, "request", "create", { ...ROWS.reqMine, reporter_id: IDS.viewer }).ok).toBe(
      false,
    );
    const woB = onB(ROWS.woTheirs, { id: IDS.woSiteB });
    expect(canWrite(vt, "work_order", "update", woB, { status: "in_progress" }, CTX).ok).toBe(true);
    expect(
      canWrite(
        vt,
        "comment",
        "append",
        { ...ROWS.commentOnTheirs, entity_id: IDS.woSiteB },
        undefined,
        CTX,
      ).ok,
    ).toBe(true);
    expect(
      canWrite(vt, "request", "create", onB(ROWS.reqMine, { reporter_id: IDS.viewer })).ok,
    ).toBe(true);
  });

  it("restricted documents: by the role at the document's site; never a viewer or an operator", () => {
    const doc = { ...ROWS.docRestricted, site_id: IDS.siteA };
    const grants = [
      { document_id: doc.id, person_id: IDS.viewer, revoked_at: null },
      { document_id: doc.id, person_id: IDS.operator, revoked_at: null },
    ];
    expect(canOpenRestricted(vt, doc, grants)).toBe(false);
    expect(canOpenRestricted(vt, { ...doc, site_id: IDS.siteB }, grants)).toBe(true);
    expect(canOpenRestricted(mo, doc, grants)).toBe(true);
    expect(canOpenRestricted(mo, { ...doc, site_id: IDS.siteB }, grants)).toBe(false);
    expect(canOpenRestricted(actor("viewer"), doc, grants)).toBe(false);
  });

  it("colleagues: shown through a site where the actor reads like a technician, not an operator site", () => {
    const ctx = { ...CTX, personSites: () => [IDS.siteB] };
    expect(canRead(mo, "person", ROWS.personOther, ctx)).toBe(false);
    expect(canRead(vt, "person", ROWS.personOther, ctx)).toBe(true);
    expect(canRead(mo, "membership", ROWS.membershipSiteB)).toBe(false);
    expect(canRead(vt, "membership", ROWS.membershipSiteB)).toBe(true);
  });
});

describe("a viewer writes nothing but their own (contracts §68.1)", () => {
  /** Rows a viewer may write whatever the role: own read mark, own view, own personal fields. */
  function ownRowCase(a: Actor, entity: EntityName, action: WriteAction, row: Row): boolean {
    if (entity === "notification") return action === "update" && row.person_id === a.person_id;
    if (entity === "saved_view") return row.person_id === a.person_id;
    if (entity === "person") return action === "update" && row.id === a.person_id;
    return false;
  }

  it("canWrite is false on every row decided at a site where the actor is a viewer", () => {
    const arbViewerActor = fc
      .record({ person: arbPerson, b: arbSiteRole, c: arbSiteRole })
      .map(({ person, b, c }) => {
        const roles: Record<string, Role> = { [IDS.siteA]: "viewer" };
        if (b) roles[IDS.siteB] = b;
        if (c) roles[SITE_C] = c;
        return siteActor(person, roles);
      });
    fc.assert(
      fc.property(
        arbViewerActor,
        arbFixture.chain(([entity, key]) =>
          fc.tuple(fc.constant(entity), fc.constant(ROWS[key] as Row), arbPatchOf(ROWS[key])),
        ),
        arbAction,
        (a, [entity, row, patch], action) => {
          const site = decidingSite(entity, row, CTX);
          if (site === null || roleAt(a, site) !== "viewer") return true;
          const d = canWrite(a, entity, action, row, action === "update" ? patch : undefined, CTX);
          return !d.ok && d.reason.length > 0;
        },
      ),
    );
  });

  it("a viewer everywhere: every write refused but the own-row cases, which follow their own rules", () => {
    fc.assert(
      fc.property(
        arbPerson,
        fc.subarray([IDS.siteA, IDS.siteB], { minLength: 1 }),
        arbFixture.chain(([entity, key]) =>
          fc.tuple(fc.constant(entity), fc.constant(ROWS[key] as Row), arbPatchOf(ROWS[key])),
        ),
        arbAction,
        fc.boolean(),
        (person, sites, [entity, fixture, patch], action, own) => {
          const a = siteActor(person, Object.fromEntries(sites.map((s) => [s, "viewer"])));
          const row: Row =
            own && entity === "person"
              ? { ...fixture, id: a.person_id }
              : own && "person_id" in fixture
                ? { ...fixture, person_id: a.person_id }
                : fixture;
          const d = canWrite(a, entity, action, row, action === "update" ? patch : undefined, CTX);
          if (!d.ok) return d.reason.length > 0;
          return ownRowCase(a, entity, action, row);
        },
      ),
    );
    const v = actor("viewer");
    // the three own-row cases, spelled out
    const notif = { ...ROWS.notifOperator, person_id: IDS.viewer };
    expect(canWrite(v, "notification", "update", notif, { read_at: T0 }).ok).toBe(true);
    const view = { ...ROWS.viewOperator, person_id: IDS.viewer };
    expect(canWrite(v, "saved_view", "create", view).ok).toBe(true);
    const me = { ...ROWS.personOperator, id: IDS.viewer };
    expect(canWrite(v, "person", "update", me, { name: "Vera V." }).ok).toBe(true);
    expect(canWrite(v, "person", "update", me, { hourly_rate: 99 }).ok).toBe(false);
  });
});

describe("per-site roles ≡ the single-role actor of the row's site (contracts §68.2)", () => {
  it("canRead of a site-scoped or dependent row equals the single-role actor's at its site", () => {
    fc.assert(
      fc.property(arbMixedActor, arbFixture, (a, [entity, key]) => {
        const row = ROWS[key] as Row;
        if (entity === "person") return true; // not site-scoped: its own property below
        const site = decidingSite(entity, row, CTX);
        if (site === null)
          return canRead(a, entity, row, CTX) === canRead({ ...a }, entity, row, CTX);
        return canRead(a, entity, row, CTX) === canRead(singleRoleAt(a, site), entity, row, CTX);
      }),
    );
  });

  it("canWrite of a site-scoped or dependent row (no site move) equals the single-role actor's at its site", () => {
    fc.assert(
      fc.property(
        arbMixedActor,
        arbFixture.chain(([entity, key]) =>
          fc.tuple(fc.constant(entity), fc.constant(ROWS[key] as Row), arbPatchOf(ROWS[key])),
        ),
        arbAction,
        (a, [entity, row, patch], action) => {
          if (["org", "site", "person", "membership"].includes(entity)) return true;
          const site = decidingSite(entity, row, CTX);
          if (site === null) return true; // org-wide: the highest role, as before
          const p = action === "update" ? patch : undefined;
          const mixed = canWrite(a, entity, action, row, p, CTX);
          const single = canWrite(singleRoleAt(a, site), entity, action, row, p, CTX);
          return mixed.ok === single.ok;
        },
      ),
    );
  });

  it("org-wide rows and the admin tables follow the highest role, as before", () => {
    fc.assert(
      fc.property(
        arbMixedActor,
        arbFixture.chain(([entity, key]) =>
          fc.tuple(fc.constant(entity), fc.constant(ROWS[key] as Row), arbPatchOf(ROWS[key])),
        ),
        arbAction,
        (a, [entity, row, patch], action) => {
          if (!["org", "category", "custom_field_def", "person", "membership"].includes(entity))
            return true;
          const p = action === "update" ? patch : undefined;
          // Contracts §81.1 is by site on purpose (a manager sets the hours of a person of a site
          // where they are a manager): an update that names nothing outside those fields, an
          // empty one too, is judged at the person's sites, not by the highest role. About one
          // draw in 15 000 is such an update; the example below pins what the matrix answers.
          if (
            entity === "person" &&
            action === "update" &&
            Object.keys(p ?? {}).every((k) =>
              (MANAGER_PERSON_FIELDS as readonly string[]).includes(k),
            )
          )
            return true;
          const uniform: Actor = { person_id: a.person_id, role: a.role, site_ids: a.site_ids };
          return (
            canWrite(a, entity, action, row, p, CTX).ok ===
            canWrite(uniform, entity, action, row, p, CTX).ok
          );
        },
      ),
    );
  });

  it("the hours of a person are the manager's of that person's site, not of the highest role (contracts §81.1)", () => {
    // The counterexample the property above met once (seed 1449316129): a manager elsewhere who
    // is a viewer at the person's site, an update with no fields.
    const elsewhere = siteActor(IDS.manager, { [IDS.siteA]: "viewer", [SITE_C]: "manager" });
    const here = siteActor(IDS.manager, { [IDS.siteA]: "manager", [SITE_C]: "viewer" });
    const patches: (Row | undefined)[] = [
      undefined,
      {},
      { updated_at: T0 + 1 },
      { weekly_capacity_min: 600 },
    ];
    for (const patch of patches) {
      expect(canWrite(elsewhere, "person", "update", ROWS.personTechnician, patch, CTX).ok).toBe(
        false,
      );
      expect(canWrite(here, "person", "update", ROWS.personTechnician, patch, CTX).ok).toBe(true);
    }
    // anything else on the row is the administrators', whatever the site
    expect(canWrite(here, "person", "update", ROWS.personTechnician, { name: "Tim" }, CTX).ok).toBe(
      false,
    );
  });
});

describe("every site at the same role ≡ the matrix before §68 (regression guard)", () => {
  it("canRead and canWrite answer exactly as before, reasons included", () => {
    fc.assert(
      fc.property(
        arbUniformActor,
        arbFixture.chain(([entity, key]) =>
          fc.tuple(fc.constant(entity), fc.constant(ROWS[key] as Row), arbPatchOf(ROWS[key])),
        ),
        arbAction,
        fc.option(fc.constantFrom(IDS.siteA, IDS.siteB, SITE_C, null), { nil: undefined }),
        (a, [entity, row, patch], action, move) => {
          if (bornAfter68(entity, row, move)) return;
          const p =
            action === "update" && move !== undefined && TABLES[entity].siteColumn === "site_id"
              ? { ...(patch ?? {}), site_id: move }
              : action === "update"
                ? patch
                : undefined;
          // Contracts §127.1 changed every read of an actor with no sites on purpose: a role without
          // any site reads their own person row and nothing else (its own property tests, in
          // `permissions-no-sites.test.ts`). With a site, reads are compared exactly as before.
          if (a.site_ids.length === 0) {
            expect(canRead(a, entity, row, CTX)).toBe(
              entity === "person" && row.id === a.person_id,
            );
          } else {
            expect(canRead(a, entity, row, CTX)).toBe(before.canRead(a, entity, row, CTX));
          }
          // Contracts §118.3 changed every write of an actor with no sites on purpose: a role without
          // any site is no role, so the answer is a refusal (its own property test, in
          // `permissions-no-sites.test.ts`).
          if (a.site_ids.length === 0) {
            expect(canWrite(a, entity, action, row, p, CTX).ok).toBe(false);
            return;
          }
          // Contracts §100.2 changed two answers on purpose: a manager at the site adds and
          // removes storerooms (its own property test in `storerooms.test.ts`, against roleAt).
          if (entity === "storeroom" && (action === "create" || action === "delete")) return;
          // Contracts §81.1 changed one answer on purpose: a manager may set a person's
          // `weekly_capacity_min` and nothing else (its own property test, against roleAt).
          if (capacityOnly(entity, action, p)) return;
          // Contracts §173 changed one answer on purpose: an operator updates a stop that somebody
          // else recorded, where the frozen matrix refused by `reported_by`. What they may change in
          // it is still held to the frozen answer, the one for a stop of their own; the section's own
          // examples are in `permissions.test.ts`. This guard met the case on 2026-11-05 (seed
          // -1174925673, path 372:0:2:1:2:2): an operator, a stop with `reported_by` null, no patch.
          if (
            entity === "downtime_event" &&
            action === "update" &&
            a.role === "operator" &&
            row.reported_by !== a.person_id
          ) {
            expect(canWrite(a, entity, action, row, p, CTX)).toEqual(
              before.canWrite(a, entity, action, { ...row, reported_by: a.person_id }, p, CTX),
            );
            return;
          }
          expect(canWrite(a, entity, action, row, p, CTX)).toEqual(
            before.canWrite(a, entity, action, row, p, CTX),
          );
        },
      ),
      { numRuns: 500 },
    );
  });

  it("readFilter is the very same SQL as before for every entity", () => {
    fc.assert(
      fc.property(
        arbUniformActor,
        fc.constantFrom(...ENTITY_NAMES),
        fc.constantFrom("", "t"),
        (a, entity, alias) => {
          // Contracts §127.1 changed the filter of an actor with no sites on purpose: nothing but
          // their own person row (its own property tests, in `permissions-no-sites.test.ts`).
          if (a.site_ids.length === 0) {
            expect(readFilter(a, entity, alias)).toEqual(
              entity === "person"
                ? { kind: "where", sql: `${alias ? `${alias}.` : ""}id = ?`, params: [a.person_id] }
                : { kind: "none" },
            );
            return;
          }
          if (bornAfter68(entity, null, undefined)) return;
          // Contracts §165: an operator's filter also takes every remark of the site, a manager's
          // and a viewer's leaves the floor-only ones out (`permissions-remarks.test.ts`).
          if (entity === "request") return;
          // Contracts §99.2: the person SQL gained the contractors of the group's sites (a kind the
          // frozen matrix never knew). Staff rows answer as before (canRead above); the SQL ≡
          // canRead property below covers contractors.
          if (entity === "person") return;
          // Contracts §170.3: an operator's group reads only the procedures switched to Operator
          // check, where the frozen matrix gave them none (`permissions-inspections.test.ts`);
          // every other role's filter is the very same SQL.
          if (entity === "procedure" && a.role === "operator") return;
          expect(readFilter(a, entity, alias)).toEqual(before.readFilter(a, entity, alias));
        },
      ),
    );
  });

  it("canOpenRestricted answers as before", () => {
    fc.assert(
      fc.property(
        arbUniformActor,
        fc.constantFrom(IDS.siteA, IDS.siteB, SITE_C),
        fc.boolean(),
        (a, site, granted) => {
          const doc = { ...ROWS.docRestricted, site_id: site };
          const grants = granted
            ? [{ document_id: doc.id, person_id: a.person_id, revoked_at: null }]
            : [];
          // Contracts §127.1 changed this answer on purpose: a person without a site (an ex-admin
          // included) opens nothing. With a site, as before.
          if (a.site_ids.length === 0) return canOpenRestricted(a, doc, grants) === false;
          return canOpenRestricted(a, doc, grants) === before.canOpenRestricted(a, doc, grants);
        },
      ),
    );
  });
});

describe("readFilter ≡ canRead with mixed per-site roles and viewers (contracts §68.2)", () => {
  const SITES = [IDS.siteA, IDS.siteB, SITE_C, "01SITEDNOBODY0000000000000"];
  const arbSite = fc.constantFrom(...SITES);
  const arbWho = fc.constantFrom(...PEOPLE);

  /** Entity → its test table's columns and a random row of it. */
  const SPECS: Array<{
    entity: EntityName;
    columns: string[];
    row: fc.Arbitrary<Record<string, string | null>>;
  }> = [
    { entity: "site", columns: ["id"], row: arbSite.map((id) => ({ id })) },
    { entity: "asset", columns: ["site_id"], row: fc.record({ site_id: arbSite }) },
    { entity: "downtime_event", columns: ["site_id"], row: fc.record({ site_id: arbSite }) },
    {
      entity: "work_order",
      columns: ["site_id", "assignee_id", "helper_ids"],
      row: fc.record({
        site_id: arbSite,
        assignee_id: fc.option(arbWho, { nil: null }),
        helper_ids: fc
          .option(fc.uniqueArray(arbWho, { maxLength: 2 }), { nil: null })
          .map((h) => (h === null ? null : JSON.stringify(h))),
      }),
    },
    {
      entity: "request",
      columns: ["site_id", "reporter_id", "kind", "floor_only"],
      row: fc.record({
        site_id: arbSite,
        reporter_id: fc.option(arbWho, { nil: null }),
        // Contracts §165: a request or a remark, floor-only or not (a request never is, but the
        // SQL and the row predicate must agree on whatever the column holds).
        kind: fc.constantFrom("request", "remark"),
        floor_only: fc.constantFrom("0", "1"),
      }),
    },
    { entity: "part", columns: ["site_id"], row: fc.record({ site_id: arbSite }) },
    { entity: "part_site_limits", columns: ["site_id"], row: fc.record({ site_id: arbSite }) },
    {
      entity: "part_storeroom_limits",
      columns: ["site_id"],
      row: fc.record({ site_id: arbSite }),
    },
    { entity: "storeroom", columns: ["site_id"], row: fc.record({ site_id: arbSite }) },
    { entity: "part_reservation", columns: ["site_id"], row: fc.record({ site_id: arbSite }) },
    { entity: "pm_schedule", columns: ["site_id"], row: fc.record({ site_id: arbSite }) },
    { entity: "meter", columns: ["site_id"], row: fc.record({ site_id: arbSite }) },
    {
      entity: "procedure",
      columns: ["site_id", "operator_check"],
      row: fc.record({
        site_id: fc.option(arbSite, { nil: null }),
        // Contracts §170.2: the manager's switch (`operator_check` is a boolean column).
        operator_check: fc.constantFrom("0", "1"),
      }),
    },
    // Contracts §170.3: every role of the site reads every check of it.
    { entity: "inspection", columns: ["site_id"], row: fc.record({ site_id: arbSite }) },
    {
      entity: "document",
      columns: ["site_id", "access_class"],
      row: fc.record({ site_id: arbSite, access_class: fc.constantFrom("general", "restricted") }),
    },
    {
      entity: "membership",
      columns: ["person_id", "site_id"],
      row: fc.record({ person_id: arbWho, site_id: arbSite }),
    },
    { entity: "notification", columns: ["person_id"], row: fc.record({ person_id: arbWho }) },
    { entity: "saved_view", columns: ["person_id"], row: fc.record({ person_id: arbWho }) },
    {
      entity: "work_order_template",
      columns: ["site_id"],
      row: fc.record({ site_id: fc.option(arbSite, { nil: null }) }),
    },
    { entity: "shift", columns: ["site_id"], row: fc.record({ site_id: arbSite }) },
    { entity: "floor_plan_pin", columns: ["site_id"], row: fc.record({ site_id: arbSite }) },
    {
      entity: "shift_assignment",
      columns: ["site_id", "person_id"],
      row: fc.record({ site_id: arbSite, person_id: arbWho }),
    },
    {
      entity: "hold_reason_def",
      columns: ["site_id"],
      row: fc.record({ site_id: fc.option(arbSite, { nil: null }) }),
    },
    {
      entity: "vendor",
      columns: ["site_id"],
      row: fc.record({ site_id: fc.option(arbSite, { nil: null }) }),
    },
    {
      entity: "vendor_part",
      columns: ["site_id"],
      row: fc.record({ site_id: fc.option(arbSite, { nil: null }) }),
    },
    {
      entity: "vendor_document",
      columns: ["site_id"],
      row: fc.record({ site_id: fc.option(arbSite, { nil: null }) }),
    },
    { entity: "purchase_order", columns: ["site_id"], row: fc.record({ site_id: arbSite }) },
    { entity: "purchase_order_line", columns: ["site_id"], row: fc.record({ site_id: arbSite }) },
    {
      entity: "downtime_reason_def",
      columns: ["site_id"],
      row: fc.record({ site_id: fc.option(arbSite, { nil: null }) }),
    },
    {
      entity: "asset_template",
      columns: ["site_id"],
      row: fc.record({ site_id: fc.option(arbSite, { nil: null }) }),
    },
    {
      entity: "skill",
      columns: ["site_id"],
      row: fc.record({ site_id: fc.option(arbSite, { nil: null }) }),
    },
    {
      entity: "saved_report",
      columns: ["person_id", "site_id", "shared"],
      row: fc.record({
        person_id: arbWho,
        site_id: fc.option(arbSite, { nil: null }),
        shared: fc.constantFrom("0", "1"),
      }),
    },
    {
      entity: "dashboard",
      columns: ["person_id", "site_id", "shared"],
      row: fc.record({
        person_id: arbWho,
        site_id: fc.option(arbSite, { nil: null }),
        shared: fc.constantFrom("0", "1"),
      }),
    },
    {
      entity: "team",
      columns: ["site_id", "member_ids"],
      row: fc.record({
        site_id: fc.option(arbSite, { nil: null }),
        member_ids: fc.uniqueArray(arbWho, { maxLength: 3 }).map((m) => JSON.stringify(m)),
      }),
    },
  ];

  for (const spec of SPECS) {
    it(`${spec.entity}: the SQL selects exactly what canRead allows`, () => {
      const db = createBetterSqlite3Driver(":memory:");
      const own = spec.columns.filter((c) => c !== "id");
      db.exec(`CREATE TABLE t (id TEXT PRIMARY KEY${own.map((c) => `, ${c} TEXT`).join("")})`);
      try {
        fc.assert(
          fc.property(arbMixedActor, fc.array(spec.row, { maxLength: 8 }), (a, generated) => {
            db.exec("DELETE FROM t");
            const rows = generated.map((r, i) => ({ id: `r${i}`, ...r }));
            const unique = spec.entity === "site" ? dedupe(rows) : rows;
            for (const r of unique) {
              const cols = ["id", ...own];
              db.run(
                `INSERT INTO t (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`,
                cols.map((c) => (r as Record<string, string | null>)[c] ?? null),
              );
            }
            const asRow = (r: Record<string, string | null>): Row =>
              spec.entity === "work_order" && typeof r.helper_ids === "string"
                ? { ...r, helper_ids: JSON.parse(r.helper_ids) }
                : spec.entity === "team" && typeof r.member_ids === "string"
                  ? { ...r, member_ids: JSON.parse(r.member_ids) }
                  : // Contracts §91.2: `shared` is a boolean column (1 in SQL, true in a row).
                    spec.entity === "saved_report" || spec.entity === "dashboard"
                    ? { ...r, shared: r.shared === "1" }
                    : // Contracts §165: `floor_only` is a boolean column too.
                      spec.entity === "request"
                      ? { ...r, floor_only: r.floor_only === "1" }
                      : // Contracts §170.2: and so is a procedure's `operator_check`.
                        spec.entity === "procedure"
                        ? { ...r, operator_check: r.operator_check === "1" }
                        : r;
            const expected = unique
              .filter((r) => canRead(a, spec.entity, asRow(r)))
              .map((r) => r.id)
              .sort();
            const f = readFilter(a, spec.entity, "t");
            if (f.kind === "none") return expected.length === 0;
            if (f.kind === "all") return expected.length === unique.length;
            if (f.kind !== "where") return false;
            const got = db
              .all<{ id: string }>(`SELECT t.id FROM t WHERE ${f.sql} ORDER BY t.id`, f.params)
              .map((r) => r.id);
            return JSON.stringify(got) === JSON.stringify(expected);
          }),
          { numRuns: 200 },
        );
      } finally {
        db.close();
      }
    });
  }

  it("person: the SQL (through live memberships) selects exactly what canRead allows", () => {
    const db = createBetterSqlite3Driver(":memory:");
    db.exec("CREATE TABLE person (id TEXT PRIMARY KEY, kind TEXT, contractor_site_id TEXT)");
    db.exec(
      "CREATE TABLE membership (id TEXT PRIMARY KEY, person_id TEXT, site_id TEXT, deleted_at INTEGER)",
    );
    // Contracts §99.2: contractor people, each of one site (or of a site nobody has).
    const CONTRACTORS = ["01CONTRACTORA0000000000000", "01CONTRACTORB0000000000000"];
    try {
      fc.assert(
        fc.property(
          arbMixedActor,
          fc.array(fc.record({ who: arbWho, site: arbSite, deleted: fc.boolean() }), {
            maxLength: 10,
          }),
          fc.tuple(arbSite, arbSite),
          (a, memberships, contractorSites) => {
            db.exec("DELETE FROM person");
            db.exec("DELETE FROM membership");
            for (const p of PEOPLE) db.run("INSERT INTO person VALUES (?, NULL, NULL)", [p]);
            CONTRACTORS.forEach((c, i) => {
              db.run("INSERT INTO person VALUES (?, 'contractor', ?)", [
                c,
                contractorSites[i] ?? null,
              ]);
            });
            const rowOf = (id: string): Row => {
              const i = CONTRACTORS.indexOf(id);
              return i < 0
                ? { id }
                : { id, kind: "contractor", contractor_site_id: contractorSites[i] };
            };
            memberships.forEach((m, i) => {
              db.run("INSERT INTO membership VALUES (?, ?, ?, ?)", [
                `m${i}`,
                m.who,
                m.site,
                m.deleted ? T0 : null,
              ]);
            });
            const ctx: ReadContext = {
              personSites: (id) =>
                memberships.filter((m) => m.who === id && !m.deleted).map((m) => m.site),
            };
            const everyone = [...PEOPLE, ...CONTRACTORS];
            const expected = everyone.filter((id) => canRead(a, "person", rowOf(id), ctx)).sort();
            const f = readFilter(a, "person", "p");
            if (f.kind === "all") return expected.length === everyone.length;
            if (f.kind !== "where") return false;
            const got = db
              .all<{ id: string }>(
                `SELECT p.id FROM person p WHERE ${f.sql} ORDER BY p.id`,
                f.params,
              )
              .map((r) => r.id);
            return JSON.stringify(got) === JSON.stringify(expected);
          },
        ),
        { numRuns: 200 },
      );
    } finally {
      db.close();
    }
  });
});

function dedupe<T extends { id: string }>(rows: T[]): T[] {
  const seen = new Set<string>();
  return rows.filter((r) => {
    if (seen.has(r.id)) return false;
    seen.add(r.id);
    return true;
  });
}
