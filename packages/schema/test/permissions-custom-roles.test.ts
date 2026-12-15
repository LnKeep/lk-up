// Contracts §118: custom roles — a base role minus switches. The matrix applies the switches in ONE
// place (`takeAway`, after the base rule said yes) and only to take away. The properties of §118.3:
//   P1 a switched actor allows ⇒ the same actor without switches allows (can only take away)
//   P2 no switch off ≡ the base role, exactly (reasons included)
//   P4 reads never change (`canRead`, `readFilter`, `canOpenRestricted`, `canReadBlob`)
//   P5 an admin ignores every switch
//   P6 more switches off never allow more
// and the oracle: for a fixture whose decision does not call `canWrite` again, the decision is the
// base decision, or the first catalog key off at the deciding sites whose «Takes away» (restated
// below from the table of §118.2, not imported) matches. P3 (server ≡ device) lives where the device's
// actor is derived (`apps/web`, `replica.test.tsx`). The unit table at the end: per key, one write it
// takes and one neighbour it leaves.

import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  DELETE_SWITCH_ENTITIES,
  ROLE_SWITCHES,
  type RoleSwitch,
  SWITCH_BASES,
  SWITCH_PHRASES,
} from "../src/custom-roles.ts";
import {
  type Actor,
  canOpenRestricted,
  canRead,
  canReadBlob,
  canWrite,
  type Decision,
  PO_APPROVAL_NOT_ALLOWED,
  type ReadContext,
  type Row,
  readFilter,
  roleAt,
  roleSwitchOffReason,
  seesCosts,
  switchedOff,
  switchesAt,
  type WriteAction,
} from "../src/permissions.ts";
import { ENTITY_NAMES, type EntityName, isEntityName, TABLES } from "../src/registry.ts";
import { CUSTOM_ROLE_BASES } from "../src/tables/people.ts";
import { MOVEMENT_REASONS, WO_STATUSES } from "../src/tables/work.ts";
import type { Role } from "../src/zod/enums.ts";
import {
  ACTIONS,
  arbAction,
  arbFixture,
  arbMixedActor,
  arbPatchOf,
  CTX,
  decidingSite,
  FIXTURES,
  IDS,
  ROWS,
  SITE_C,
  siteActor,
  T0,
} from "./helpers.ts";

const strip = (a: Actor): Actor => {
  const { site_switches: _unused, ...rest } = a;
  return rest;
};
const A = IDS.siteA;
const B = IDS.siteB;
const WORK_ORDER_IDS = new Set([IDS.woMine, IDS.woTheirs, IDS.woHelped, IDS.woSiteB]);

/** A read context in which every work order the matrix resolves has this status. */
function ctxWithWoStatus(status: string | undefined, extra: Record<string, Row> = {}): ReadContext {
  return {
    ...CTX,
    parent: (entity, id) => {
      const found = extra[id] ?? CTX.parent(entity, id);
      return found && WORK_ORDER_IDS.has(id) && status ? { ...found, status } : found;
    },
  };
}

// Generators --------------------------------------------------------------------------------------

const arbKeys = fc.oneof(
  { weight: 3, arbitrary: fc.subarray([...ROLE_SWITCHES]) },
  { weight: 1, arbitrary: fc.subarray([...ROLE_SWITCHES], { maxLength: 2 }) },
);

/**
 * `arbMixedActor` of `permissions-roles.test.ts` (a random role, or none, at A, B and a site no
 * fixture lives on) plus a list of keys turned off per site — keys that do not apply to the role
 * held there and sites the person does not belong to included.
 */
const arbRandomSwitchedActor: fc.Arbitrary<Actor> = arbMixedActor.chain((a) =>
  fc
    .record({
      a: fc.option(arbKeys, { nil: undefined }),
      b: fc.option(arbKeys, { nil: undefined }),
      c: fc.option(arbKeys, { nil: undefined }),
    })
    .map(({ a: ka, b: kb, c: kc }) => {
      const lists: Record<string, RoleSwitch[]> = {};
      if (ka) lists[A] = ka;
      if (kb) lists[B] = kb;
      if (kc) lists[SITE_C] = kc;
      return { ...a, site_switches: lists };
    }),
);

/** Someone who can do things: operator, technician or manager at A (and maybe at B), switches at both. */
const arbCapableActor: fc.Arbitrary<Actor> = fc
  .record({
    person: fc.constantFrom(IDS.operator, IDS.technician, IDS.manager, IDS.otherPerson),
    a: fc.constantFrom<Role>("operator", "technician", "manager"),
    b: fc.option(fc.constantFrom<Role>("viewer", "operator", "technician", "manager"), {
      nil: undefined,
    }),
    ka: arbKeys,
    kb: arbKeys,
  })
  .map(({ person, a, b, ka, kb }) => {
    const roles: Record<string, Role> = { [A]: a };
    if (b) roles[B] = b;
    return { ...siteActor(person, roles), site_switches: { [A]: ka, [B]: kb } } satisfies Actor;
  });

/**
 * A person whose last membership was removed: a role above viewer, no sites, and whatever lists the
 * previous actor carried (the registry keeps the role and drops the sites). The generators used to
 * produce none of these, so no property ever saw the actor of the pre-existing ex-member hole.
 */
const arbExMemberActor: fc.Arbitrary<Actor> = fc
  .record({
    person: fc.constantFrom(IDS.operator, IDS.technician, IDS.manager, IDS.admin),
    role: fc.constantFrom<Role>("operator", "technician", "manager", "admin"),
    ka: arbKeys,
    kb: arbKeys,
  })
  .map(({ person, role, ka, kb }) => ({
    person_id: person,
    role,
    site_ids: [],
    site_roles: {},
    site_switches: { [A]: ka, [B]: kb },
  }));

// The ex-member is refused everything (contracts §118.3), so it exercises no switch: a small share.
const arbSwitchedActor: fc.Arbitrary<Actor> = fc.oneof(
  { weight: 4, arbitrary: arbRandomSwitchedActor },
  { weight: 4, arbitrary: arbCapableActor },
  { weight: 1, arbitrary: arbExMemberActor },
);

const WO_STATUS = fc.constantFrom(...WO_STATUSES);
const MOVES = fc.constantFrom<string | null>(A, B, SITE_C, null);

/** Row variations that matter to a switch: the status, the reason, the decision, a triage field. */
function arbRowOverlay(entity: EntityName): fc.Arbitrary<Row> {
  switch (entity) {
    case "work_order":
      return fc.record({ status: WO_STATUS });
    case "wo_status_transition":
      return fc.record({ from_status: WO_STATUS, to_status: WO_STATUS });
    case "inventory_movement":
      return fc.record({
        reason: fc.constantFrom(...MOVEMENT_REASONS),
        // a return is free-form when it names no work order the person may use parts on
        work_order_id: fc.constantFrom<string | null>(
          null,
          IDS.woTheirs,
          IDS.woMine,
          IDS.woSiteB,
          "01UNKNOWNWORKORDER0000000",
        ),
      });
    case "approval":
    case "po_approval":
      return fc.record({ decision: fc.constantFrom("requested", "approved", "rejected") });
    case "request":
      return fc.constantFrom<Row>(
        {},
        { work_order_id: IDS.woMine },
        { status: "accepted" },
        { merged_into_id: IDS.reqTheirs },
        { reject_reason: "duplicate" },
        { triaged_by: IDS.manager },
        { source_work_order_id: IDS.woMine },
      );
    default:
      return fc.constant({});
  }
}

/** Patch variations that matter to a switch: status moves, other fields, triage fields, a site move. */
function arbPatchOverlay(entity: EntityName): fc.Arbitrary<Row> {
  const move = TABLES[entity].siteColumn === "site_id" ? [fc.record({ site_id: MOVES })] : [];
  switch (entity) {
    case "work_order":
      return fc.oneof(
        fc.record({ status: WO_STATUS }),
        fc.record({ status: WO_STATUS, title: fc.constant("x") }),
        fc.record({ status: WO_STATUS, closed_at: fc.constant(T0), updated_at: fc.constant(T0) }),
        fc.record({ title: fc.constant("x") }),
        fc.constant({ hold_reason: "waiting_parts", status: "on_hold" }),
        // The stamps without a status move (contracts §118.2): who closed it and when, the hold
        // fields, the status resent unchanged — edits of a finished work order, not moves.
        fc.constant({ closed_by: IDS.manager, closed_at: T0 - 86_400_000 }),
        fc.constant({ hold_reason: "waiting_parts" }),
        fc.constant({ hold_reason_def_id: IDS.hrA }),
        fc.record({
          status: fc.constantFrom("done", "closed"),
          closed_by: fc.constant(IDS.manager),
        }),
        fc.constant({ updated_at: T0 + 5 }),
        fc.constant({}),
        ...move,
      );
    case "request":
      return fc.oneof(
        fc.constantFrom<Row>(
          { status: "accepted" },
          { title: "x" },
          { work_order_id: IDS.woMine },
          { merged_into_id: IDS.reqTheirs },
          { status: "declined", reject_reason: "no" },
          { priority: "high" },
        ),
        ...move,
      );
    case "custom_field_value":
      return fc.constantFrom<Row>(
        { value: "x" },
        { entity: "work_order", entity_id: IDS.woMine },
        { entity_id: IDS.woTheirs },
        { entity: "asset", entity_id: IDS.assetA },
        // a value moved onto a work order of another site: that site's switches apply too
        { entity: "work_order", entity_id: IDS.woSiteB },
        { entity: "asset", entity_id: IDS.assetB },
      );
    default:
      return move.length ? fc.oneof(...move) : fc.constant({});
  }
}

interface WriteCase {
  entity: EntityName;
  action: WriteAction;
  row: Row;
  patch: Row | undefined;
  ctx: ReadContext;
}

/** A fixture row, varied; the context's work orders may have any status (their children's parent). */
const arbFixtureCase: fc.Arbitrary<WriteCase> = fc
  .tuple(arbFixture, arbAction, fc.option(WO_STATUS, { nil: undefined }))
  .chain(([[entity, key], action, woStatus]) =>
    fc.tuple(arbRowOverlay(entity), fc.boolean()).chain(([overlay, varyRow]) => {
      const row: Row = varyRow ? { ...(ROWS[key] as Row), ...overlay } : (ROWS[key] as Row);
      return fc.oneof(arbPatchOf(row), arbPatchOverlay(entity)).map(
        (patch): WriteCase => ({
          entity,
          action,
          row,
          patch: action === "update" ? patch : undefined,
          ctx: ctxWithWoStatus(woStatus),
        }),
      );
    }),
  );

/** Every write the per-key table below probes, so each key is exercised whatever the dice say. */
const arbProbeCase: fc.Arbitrary<WriteCase> = fc.constant(0).chain(() =>
  fc.constantFrom(...CASES.flatMap((c) => [...c.takes, ...c.leaves].map(([, p]) => p))).map(
    (p): WriteCase => ({
      entity: p.entity,
      action: p.action,
      row: p.row,
      patch: p.patch,
      ctx: p.ctx ?? CTX,
    }),
  ),
);

/**
 * The gaps the review found, hand-picked so that random actors meet them often (the random fixture
 * cases reach a cross-site move of a value or a stamp-only patch once in many thousand runs).
 */
const arbGapCase: fc.Arbitrary<WriteCase> = fc.constantFrom<WriteCase>(
  {
    // a value moved onto a finished work order of another site (M2 / matrix-gaps)
    entity: "custom_field_value",
    action: "update",
    row: ROWS.valueOnAssetA as Row,
    patch: { entity: "work_order", entity_id: IDS.woSiteB },
    ctx: ctxWithWoStatus("done"),
  },
  {
    // the closer and the close time with no status move (M2)
    entity: "work_order",
    action: "update",
    row: { ...ROWS.woMine, status: "closed", closed_at: T0, closed_by: IDS.technician },
    patch: { closed_by: IDS.manager, closed_at: 1, updated_at: T0 + 5 },
    ctx: CTX,
  },
  {
    // a return tied to no work order (L3)
    entity: "inventory_movement",
    action: "append",
    row: { ...ROWS.receipt, reason: "return", delta: 1, by: IDS.manager },
    patch: undefined,
    ctx: CTX,
  },
  {
    // a new checklist answer on a done work order (L3)
    entity: "checklist_result",
    action: "append",
    row: ROWS.resultOnTheirs as Row,
    patch: undefined,
    ctx: ctxWithWoStatus("done"),
  },
  {
    // a team deleted (L2)
    entity: "team",
    action: "delete",
    row: ROWS.teamA as Row,
    patch: undefined,
    ctx: CTX,
  },
  {
    // the plainest take-away, so the «not vacuous» check below never depends on the dice
    entity: "work_order",
    action: "create",
    row: ROWS.woTheirs as Row,
    patch: undefined,
    ctx: CTX,
  },
);

const arbWriteCase: fc.Arbitrary<WriteCase> = fc.oneof(arbFixtureCase, arbProbeCase, arbGapCase);

const decide = (a: Actor, c: WriteCase): Decision =>
  canWrite(a, c.entity, c.action, c.row, c.patch, c.ctx);

// P1, P2, P5, P6 ----------------------------------------------------------------------------------

describe("custom roles only take away (contracts §118.3)", () => {
  it("P1: a switched actor allows ⇒ the same actor without switches allows", () => {
    fc.assert(
      fc.property(arbSwitchedActor, arbWriteCase, (a, c) => {
        return !decide(a, c).ok || decide(strip(a), c).ok;
      }),
      { numRuns: 3000 },
    );
  });

  it("P2: no switch off ≡ the base role — decisions deep-equal, reasons included", () => {
    // every list empty, `site_switches: {}`, lists only for sites the person does not belong to
    const arbQuiet = arbMixedActor.chain((a) =>
      fc
        .oneof(
          fc.constant<Record<string, RoleSwitch[]>>({}),
          fc.constant({ [A]: [], [B]: [], [SITE_C]: [] }),
          fc.constant({ "01SITEDNOBODY0000000000000": [...ROLE_SWITCHES] }),
          fc.constant({ [IDS.siteA]: [] }),
        )
        .map((lists) => ({ ...a, site_switches: lists })),
    );
    fc.assert(
      fc.property(arbQuiet, arbWriteCase, (a, c) => {
        expect(decide(a, c)).toEqual(decide(strip(a), c));
      }),
      { numRuns: 3000 },
    );
  });

  it("P2: a switch that is on at a site does not change what the person does elsewhere", () => {
    // a list for a site the person has no role at never reaches a decision made at their own sites
    fc.assert(
      fc.property(arbMixedActor, arbWriteCase, (a, c) => {
        const away = { ...a, site_switches: { "01SITEDNOBODY0000000000000": [...ROLE_SWITCHES] } };
        expect(decide(away, c)).toEqual(decide(strip(a), c));
      }),
      { numRuns: 1000 },
    );
  });

  it("P5: an admin ignores every switch, whatever the lists say", () => {
    const arbAdmin = fc
      .record({
        person: fc.constantFrom(IDS.admin, IDS.manager, IDS.technician),
        b: fc.option(
          fc.constantFrom<Role>("viewer", "operator", "technician", "manager", "admin"),
          {
            nil: undefined,
          },
        ),
        a: arbKeys,
        bk: arbKeys,
        ck: arbKeys,
      })
      .map(({ person, b, a, bk, ck }) => {
        const roles: Record<string, Role> = { [A]: "admin" };
        if (b) roles[B] = b;
        return {
          ...siteActor(person, roles),
          site_switches: { [A]: a, [B]: bk, [SITE_C]: ck },
        } satisfies Actor;
      });
    fc.assert(
      fc.property(arbAdmin, arbWriteCase, (a, c) => {
        expect(a.role).toBe("admin");
        expect(decide(a, c)).toEqual(decide(strip(a), c));
      }),
      { numRuns: 2000 },
    );
  });

  it("P6: more switches off never allow more", () => {
    fc.assert(
      fc.property(
        arbSwitchedActor,
        fc.record({ a: arbKeys, b: arbKeys, c: arbKeys }),
        arbWriteCase,
        (a, extra, c) => {
          const merged: Record<string, RoleSwitch[]> = {};
          for (const [site, more] of [
            [A, extra.a],
            [B, extra.b],
            [SITE_C, extra.c],
          ] as const) {
            const had = a.site_switches?.[site] ?? [];
            merged[site] = ROLE_SWITCHES.filter((k) => had.includes(k) || more.includes(k));
          }
          const more: Actor = { ...a, site_switches: merged };
          return !decide(more, c).ok || decide(a, c).ok;
        },
      ),
      { numRuns: 3000 },
    );
  });

  it("see_costs alone changes no write: it is a display switch", () => {
    fc.assert(
      fc.property(arbMixedActor, arbWriteCase, (a, c) => {
        const costs: Actor = { ...a, site_switches: { [A]: ["see_costs"], [B]: ["see_costs"] } };
        expect(decide(costs, c)).toEqual(decide(strip(a), c));
      }),
      { numRuns: 1000 },
    );
  });
});

// P4 ----------------------------------------------------------------------------------------------

describe("reads are the base role's (contracts §118.4)", () => {
  it("P4: canRead, readFilter, canOpenRestricted and canReadBlob ignore the switches", () => {
    fc.assert(
      fc.property(
        arbSwitchedActor,
        arbFixture,
        fc.constantFrom("", "t"),
        fc.boolean(),
        (a, [entity, key], alias, granted) => {
          const row = ROWS[key] as Row;
          expect(canRead(a, entity, row, CTX)).toBe(canRead(strip(a), entity, row, CTX));
          expect(readFilter(a, entity, alias)).toEqual(readFilter(strip(a), entity, alias));
          const doc = { ...ROWS.docRestricted, site_id: row.site_id ?? A };
          const grants = granted
            ? [{ document_id: doc.id, person_id: a.person_id, revoked_at: null }]
            : [];
          expect(canOpenRestricted(a, doc, grants)).toBe(canOpenRestricted(strip(a), doc, grants));
          const links = [ROWS.attachmentOnMine, ROWS.attachmentOnCert];
          const revisions = [ROWS.revisionOnDocA, ROWS.revisionOnDocSiteB];
          expect(canReadBlob(a, links, revisions, CTX)).toBe(
            canReadBlob(strip(a), links, revisions, CTX),
          );
        },
      ),
      { numRuns: 2000 },
    );
  });

  it("every entity's readFilter is the very same SQL for a switched actor", () => {
    fc.assert(
      fc.property(arbSwitchedActor, fc.constantFrom(...ENTITY_NAMES), (a, entity) => {
        expect(readFilter(a, entity)).toEqual(readFilter(strip(a), entity));
      }),
      { numRuns: 1000 },
    );
  });
});

// The oracle --------------------------------------------------------------------------------------

/** Whether the decision of this fixture calls the public `canWrite` again (the parent must allow). */
function nestsCanWrite(entity: EntityName, row: Row): boolean {
  // A return tied to a work order asks whether the person may use parts on it (review L3).
  if (entity === "inventory_movement" && row.reason === "return" && row.work_order_id != null)
    return true;
  if (
    [
      "approval",
      "po_approval",
      "labor_entry",
      "additional_cost",
      "work_timer",
      "work_order_asset",
      "scan_confirmation",
    ].includes(entity)
  )
    return true;
  return (
    (entity === "wo_status_transition" || entity === "comment" || entity === "attachment_link") &&
    ["person_certification", "purchase_order", "vendor_document"].includes(String(row.entity))
  );
}

const ADMIN_ENTITIES: ReadonlySet<EntityName> = new Set(["org", "site", "person", "membership"]);

/** The keys off at these sites for the actor, read from `site_switches` itself (not `switchesAt`). */
function offAtSites(
  a: Actor,
  sites: readonly string[],
  into: Set<string> = new Set(),
): Set<string> {
  for (const s of sites) {
    if (!a.site_ids.includes(s)) continue;
    const role = roleAt(a, s);
    if (role === null || role === "admin") continue;
    const list = a.site_switches && Object.hasOwn(a.site_switches, s) ? a.site_switches[s] : [];
    for (const k of list ?? []) into.add(k);
  }
  return into;
}

/**
 * The keys off at the sites that decide the write, read from `site_switches` itself: the row's
 * deciding site (its parent's for a dependent row), the actor's highest-role sites for an org-wide
 * row, the admin tables and a site outside the actor's own, and a move's target.
 */
function oracleOff(a: Actor, c: WriteCase): Set<string> {
  const off = new Set<string>();
  const highest = () => a.site_ids.filter((s) => roleAt(a, s) === a.role);
  const take = (sites: readonly string[]) => offAtSites(a, sites, off);
  const site = ADMIN_ENTITIES.has(c.entity) ? null : decidingSite(c.entity, c.row, c.ctx);
  take(site !== null && a.site_ids.includes(site) ? [site] : highest());
  const to = c.patch?.site_id;
  if (c.patch && "site_id" in c.patch && to !== c.row.site_id && TABLES[c.entity].siteColumn) {
    take(typeof to === "string" && a.site_ids.includes(to) ? [to] : highest());
  }
  return off;
}

/** The record a custom value sits on, or — with `moved` — the one its patch moves it to. */
function valueParent(c: WriteCase, moved: boolean): { entity: EntityName; row: Row } | null {
  const named =
    moved &&
    c.patch &&
    (typeof c.patch.entity_id === "string" || typeof c.patch.entity === "string")
      ? {
          entity: typeof c.patch.entity === "string" ? c.patch.entity : c.row.entity,
          entity_id: typeof c.patch.entity_id === "string" ? c.patch.entity_id : c.row.entity_id,
        }
      : moved
        ? null
        : { entity: c.row.entity, entity_id: c.row.entity_id };
  if (!named || typeof named.entity_id !== "string" || !isEntityName(named.entity)) return null;
  const row = c.ctx.parent?.(named.entity, named.entity_id);
  return row ? { entity: named.entity, row } : null;
}

const isFinishedWorkOrder = (p: { entity: EntityName; row: Row } | null) =>
  p !== null && p.entity === "work_order" && ["done", "closed"].includes(String(p.row.status));

const FINISHED = ["done", "closed"];
const DECIDED = ["approved", "rejected"];
const TRIAGE = [
  "status",
  "work_order_id",
  "merged_into_id",
  "reject_reason",
  "triaged_by",
  "triaged_at",
  "source_work_order_id",
];
const DELETE_ENTITIES = [
  "work_order",
  "request",
  "asset",
  "location",
  "pm_schedule",
  "procedure",
  "meter",
  "document",
  "component_instance",
  "downtime_event",
  "part",
  "vendor",
  "purchase_order",
  "team",
  "work_order_template",
  "asset_template",
  "hold_reason_def",
  "downtime_reason_def",
  "failure_code",
  "category",
  "skill",
  "shift",
  "shift_assignment",
  "tool",
  "person_certification",
  "storeroom",
  "purchase_order_line",
  "vendor_part",
  "vendor_document",
  // Contracts §122.7: a site's budget (a GL code is never deleted).
  "budget",
  "part_compatibility",
  "part_site_limits",
  "part_storeroom_limits",
  "part_reservation",
  "floor_plan_pin",
  "work_order_asset",
  "custom_field_value",
  "document_link",
  "saved_report",
  "dashboard",
];
const FINISHED_MOVE = [
  "status",
  "hold_reason",
  "hold_reason_def_id",
  "closed_at",
  "closed_by",
  "updated_at",
];

/** «Takes away» of the table in §118.2, restated; `custom_field_value` is left to P1/P2/P6 and units. */
function oracleMatches(key: RoleSwitch, c: WriteCase): boolean {
  const { entity: e, action: act, row, patch } = c;
  const keys = patch ? Object.keys(patch) : [];
  const editable = ["create", "update", "delete"].includes(act);
  const retractedOrAppended = act === "append" || act === "retract";
  switch (key) {
    case "create_work_orders":
      return e === "work_order" && act === "create";
    case "close_work_orders":
      return (
        (e === "work_order" &&
          act === "update" &&
          patch?.status === "closed" &&
          row.status !== "closed") ||
        (e === "wo_status_transition" &&
          act === "append" &&
          row.to_status === "closed" &&
          row.from_status !== "closed")
      );
    case "reopen_work_orders":
      return (
        (e === "work_order" &&
          act === "update" &&
          FINISHED.includes(String(row.status)) &&
          patch?.status === "open") ||
        (e === "wo_status_transition" &&
          act === "append" &&
          FINISHED.includes(String(row.from_status)) &&
          row.to_status === "open")
      );
    case "edit_finished_work_orders": {
      // A custom value is an edit of the record it sits on — or moves onto — when that is a finished
      // work order.
      if (e === "custom_field_value")
        return (
          editable &&
          (isFinishedWorkOrder(valueParent(c, false)) || isFinishedWorkOrder(valueParent(c, true)))
        );
      // The stamps are exempt only with a status move; without one only updated_at is.
      const moves = patch?.status !== undefined && patch.status !== row.status;
      return (
        (e === "work_order" &&
          act === "update" &&
          FINISHED.includes(String(row.status)) &&
          keys.some((k) => !(moves ? FINISHED_MOVE : ["updated_at"]).includes(k))) ||
        // a new answer on the checklist of a finished work order (review L3): its parent through
        // the context is the one nested lookup, done here by the oracle itself
        (e === "checklist_result" &&
          (act === "append" || act === "retract") &&
          FINISHED.includes(
            String(c.ctx.parent?.("work_order", String(row.work_order_id))?.status),
          ))
      );
    }
    case "approve_work_orders":
      return e === "approval" && retractedOrAppended && DECIDED.includes(String(row.decision));
    case "delete_records":
      return act === "delete" && DELETE_ENTITIES.includes(e);
    case "triage_requests":
      return (
        e === "request" &&
        ((act === "update" && keys.some((k) => TRIAGE.includes(k))) ||
          (act === "create" && TRIAGE.some((k) => k !== "status" && row[k] != null)))
      );
    case "use_parts":
      return (
        (e === "inventory_movement" &&
          retractedOrAppended &&
          ["consumption", "return"].includes(String(row.reason))) ||
        (e === "part_reservation" && editable)
      );
    case "adjust_stock":
      return (
        (e === "inventory_movement" &&
          retractedOrAppended &&
          (["receipt", "adjustment", "transfer", "count"].includes(String(row.reason)) ||
            // a free-form return: tied to no work order (one tied to a work order nests canWrite)
            (row.reason === "return" && row.work_order_id == null))) ||
        (e === "stock_count" && editable)
      );
    case "edit_parts":
      return [
        "part",
        "part_compatibility",
        "part_site_limits",
        "part_storeroom_limits",
        "storeroom",
      ].includes(e);
    case "write_purchase_orders":
      return (e === "purchase_order" || e === "purchase_order_line") && editable;
    case "approve_purchase_orders":
      return e === "po_approval" && retractedOrAppended && DECIDED.includes(String(row.decision));
    case "edit_pm":
      return ["pm_schedule", "procedure", "work_order_template"].includes(e);
    case "edit_assets":
      return ["asset", "location", "floor_plan_pin", "meter", "asset_template"].includes(e);
    case "edit_vendors":
      return ["vendor", "vendor_part", "vendor_document"].includes(e);
    case "see_costs":
      return false;
  }
}

/**
 * The oracle for a custom value (review: it nests `canWrite` for the record it sits on, so the
 * property used to leave it out). It walks the rule in its own order, asking the stripped actor for
 * every base decision: the record must resolve and its own update must pass (a base refusal is
 * the stripped actor's; a switch that takes «every action» on that record away is the nested
 * refusal, worded as such), the same for the record it moves to, then the first catalog key off at
 * the deciding sites — the record's and the target's — whose condition matches the value. Returns
 * the key that refused it, if one did.
 */
function oracleValue(a: Actor, c: WriteCase, got: Decision): string | null {
  const plain = decide(strip(a), c);
  const nestedKey = (p: { entity: EntityName; row: Row }, off: Set<string>) =>
    ROLE_SWITCHES.find(
      (k) =>
        off.has(k) &&
        oracleMatches(k, { entity: p.entity, action: "update", row: p.row, patch: {}, ctx: c.ctx }),
    );
  const baseOf = (p: { entity: EntityName; row: Row }) =>
    canWrite(strip(a), p.entity, "update", p.row, {}, c.ctx);

  const parent = valueParent(c, false);
  // an action a value cannot have, a record that does not resolve or that the base role may not write
  if (!["create", "update", "delete"].includes(c.action) || !parent || !baseOf(parent).ok) {
    expect(got).toEqual(plain);
    return null;
  }
  const off = oracleOff(a, c);
  const inner = nestedKey(parent, off);
  if (inner) {
    expect(got.ok, `nested ${inner}`).toBe(false);
    expect((got as { reason: string }).reason.endsWith(roleSwitchOffReason(inner))).toBe(true);
    return inner;
  }
  const moves =
    c.patch !== undefined &&
    (typeof c.patch.entity_id === "string" || typeof c.patch.entity === "string");
  const target = moves ? valueParent(c, true) : null;
  if (moves && (!target || !baseOf(target).ok)) {
    expect(got).toEqual(plain);
    return null;
  }
  const targetSite = target ? decidingSite(target.entity, target.row, c.ctx) : null;
  const offTarget = targetSite !== null ? offAtSites(a, [targetSite]) : new Set<string>();
  const innerTarget = target ? nestedKey(target, offTarget) : undefined;
  if (innerTarget) {
    expect(got.ok, `nested target ${innerTarget}`).toBe(false);
    expect((got as { reason: string }).reason).toMatch(/may not move a custom value to this /);
    return innerTarget;
  }
  expect(plain.ok, "the base rule allows it from here").toBe(true);
  const all = new Set([...off, ...offTarget]);
  const first = ROLE_SWITCHES.find((k) => all.has(k) && oracleMatches(k, c));
  expect(got).toEqual(first ? { ok: false, reason: roleSwitchOffReason(first) } : { ok: true });
  return first ?? null;
}

describe("the oracle: the base decision, or the first catalog key off whose condition matches", () => {
  const seen = new Map<string, number>();

  it("holds for every fixture whose decision does not call canWrite again", () => {
    fc.assert(
      fc.property(arbSwitchedActor, arbWriteCase, (a, c) => {
        if (nestsCanWrite(c.entity, c.row)) return;
        const plain = decide(strip(a), c);
        const got = decide(a, c);
        if (c.entity === "custom_field_value") {
          const key = oracleValue(a, c, got);
          if (key) seen.set(key, (seen.get(key) ?? 0) + 1);
          return;
        }
        if (!plain.ok) {
          expect(got).toEqual(plain);
          return;
        }
        const off = oracleOff(a, c);
        const first = ROLE_SWITCHES.find((k) => off.has(k) && oracleMatches(k, c));
        if (first === undefined) {
          expect(got).toEqual({ ok: true });
          return;
        }
        seen.set(first, (seen.get(first) ?? 0) + 1);
        expect(got).toEqual({ ok: false, reason: roleSwitchOffReason(first) });
        expect((got as { reason: string }).reason).toMatch(
          new RegExp(`^role_switch_off: ${first}: this role may not `),
        );
      }),
      // 30 000, not 6 000: the rarest key (triage_requests) refused 3.5 cases in 6 000 on average,
      // so about one run in thirty saw none and the last test below failed (a gate of 04.10).
      { numRuns: 30_000 },
    );
  });

  it("exercised the custom values and the checklist answers too (not vacuous)", () => {
    // the property above ran: a value refused by edit_finished_work_orders or by a nested «every
    // action» switch of its record, and a checklist answer refused by edit_finished_work_orders
    const ran = (key: string) => seen.get(key) ?? 0;
    expect(ran("edit_finished_work_orders")).toBeGreaterThan(0);
    expect(ran("edit_assets")).toBeGreaterThan(0);
    expect(ran("delete_records")).toBeGreaterThan(0);
  });

  it("exercised the switches (not vacuous): every key the oracle covers refused something in the run above", () => {
    // the per-key unit table below is what pins every key; this guards the generator
    for (const key of ROLE_SWITCHES) {
      // approvals and PO approvals nest `canWrite` (left to P1, P2, P6 and the table); a display switch refuses nothing
      if (["approve_work_orders", "approve_purchase_orders", "see_costs"].includes(key)) continue;
      expect(seen.get(key) ?? 0, key).toBeGreaterThan(0);
    }
  });
});

// seesCosts, switchesAt, switchedOff --------------------------------------------------------------

describe("switchesAt, switchedOff and seesCosts (contracts §118.3, §118.5)", () => {
  const tech: Actor = {
    ...siteActor(IDS.technician, { [A]: "technician", [B]: "technician" }),
    site_switches: { [A]: ["use_parts", "see_costs"], [B]: ["edit_pm"] },
  };

  it("a site's switches, none for a site outside, none without a list, unknown keys dropped", () => {
    expect([...switchesAt(tech, A)]).toEqual(["use_parts", "see_costs"]);
    expect([...switchesAt(tech, B)]).toEqual(["edit_pm"]);
    expect(switchesAt(tech, SITE_C).size).toBe(0);
    expect(switchesAt(tech, null).size).toBe(0);
    expect(switchesAt(strip(tech), A).size).toBe(0);
    const odd = { ...tech, site_switches: { [A]: ["use_parts", "fly", "constructor"] } } as unknown;
    expect([...switchesAt(odd as Actor, A)]).toEqual(["use_parts"]);
    // a list under a prototype key is not read
    const proto = { ...strip(tech), site_ids: ["toString"], site_switches: {} } satisfies Actor;
    expect(switchesAt(proto, "toString").size).toBe(0);
    expect(switchedOff(proto, "use_parts", "toString")).toBe(false);
  });

  it("a switch never applies to an admin, whatever the lists say", () => {
    const admin: Actor = {
      ...siteActor(IDS.admin, { [A]: "admin" }),
      site_switches: { [A]: ["edit_pm"] },
    };
    expect(switchesAt(admin, A).size).toBe(0);
    expect(switchedOff(admin, "edit_pm", A)).toBe(false);
    expect(switchedOff(admin, "edit_pm", null)).toBe(false);
    expect(seesCosts({ ...admin, site_switches: { [A]: ["see_costs"] } }, A)).toBe(true);
    // an admin anywhere is admin everywhere, even on a site where a second membership is lower
    const mixed: Actor = {
      ...siteActor(IDS.admin, { [A]: "admin", [B]: "technician" }),
      site_switches: { [B]: ["edit_pm"] },
    };
    expect(switchesAt(mixed, B).size).toBe(0);
  });

  it("a key that does not apply to the role held there still takes away, and never adds", () => {
    // `edit_pm` applies to managers only; a technician with it off is refused nothing the base allowed
    expect(switchedOff(tech, "edit_pm", B)).toBe(true);
    const doc = canWrite(tech, "document", "create", ROWS.docA, undefined, CTX);
    expect(doc).toEqual(canWrite(strip(tech), "document", "create", ROWS.docA, undefined, CTX));
  });

  it("org-wide: the switches of the sites where the person holds their highest role", () => {
    const mt = (switches: Record<string, RoleSwitch[]>) => ({
      ...siteActor(IDS.manager, { [A]: "manager", [B]: "technician" }),
      site_switches: switches,
    });
    // manager without vendors at A, technician at B: an org-wide vendor is refused
    const noVendorsAtA = mt({ [A]: ["edit_vendors"] });
    expect(switchedOff(noVendorsAtA, "edit_vendors", null)).toBe(true);
    expect(canWrite(noVendorsAtA, "vendor", "update", ROWS.vendorOrg, { name: "x" }, CTX)).toEqual({
      ok: false,
      reason: roleSwitchOffReason("edit_vendors"),
    });
    // …and so is an org-wide part with `edit_parts` off at A, a manager's vendor at A itself
    expect(canWrite(noVendorsAtA, "vendor", "update", ROWS.vendorA, { name: "x" }, CTX).ok).toBe(
      false,
    );
    // manager at A, technician without parts at B: the org-wide part is allowed (B is not the highest)
    const noPartsAtB = mt({ [B]: ["edit_parts"] });
    expect(switchedOff(noPartsAtB, "edit_parts", null)).toBe(false);
    expect(switchedOff(noPartsAtB, "edit_parts", B)).toBe(true);
    const orgPart = { ...ROWS.partA, site_id: null };
    expect(canWrite(noPartsAtB, "part", "update", orgPart, { name: "x" }, CTX).ok).toBe(true);
    expect(canWrite(noPartsAtB, "part", "update", ROWS.partA, { name: "x" }, CTX).ok).toBe(true);
    // two sites at the highest role: the union
    const mm = {
      ...siteActor(IDS.manager, { [A]: "manager", [B]: "manager" }),
      site_switches: { [B]: ["edit_parts"] } as Record<string, RoleSwitch[]>,
    };
    expect(switchedOff(mm, "edit_parts", null)).toBe(true);
    expect(canWrite(mm, "part", "update", orgPart, { name: "x" }, CTX).ok).toBe(false);
    expect(canWrite(mm, "part", "update", ROWS.partA, { name: "x" }, CTX).ok).toBe(true);
  });

  it("a move is decided at both sites: the target's switches apply too", () => {
    const mm = siteActor(IDS.manager, { [A]: "manager", [B]: "manager" });
    const move = (switches: Record<string, RoleSwitch[]>) =>
      canWrite(
        { ...mm, site_switches: switches },
        "asset",
        "update",
        ROWS.assetA,
        { site_id: B },
        CTX,
      );
    expect(move({}).ok).toBe(true);
    expect(move({ [A]: ["edit_assets"] })).toEqual({
      ok: false,
      reason: roleSwitchOffReason("edit_assets"),
    });
    expect(move({ [B]: ["edit_assets"] })).toEqual({
      ok: false,
      reason: roleSwitchOffReason("edit_assets"),
    });
    // an org-wide target: the highest-role sites decide
    const toOrg = (switches: Record<string, RoleSwitch[]>) =>
      canWrite(
        { ...mm, site_switches: switches },
        "part",
        "update",
        ROWS.partA,
        { site_id: null },
        CTX,
      );
    expect(toOrg({ [B]: ["edit_parts"] }).ok).toBe(false);
  });

  it("seesCosts: operators never; viewers, technicians and up unless see_costs is off there", () => {
    const op = siteActor(IDS.operator, { [A]: "operator" });
    const viewer = siteActor(IDS.viewer, { [A]: "viewer" });
    expect(seesCosts(op, A)).toBe(false);
    expect(seesCosts(op, null)).toBe(false);
    expect(seesCosts(viewer, A)).toBe(true);
    expect(seesCosts(strip(tech), A)).toBe(true);
    expect(seesCosts(tech, A)).toBe(false);
    expect(seesCosts(tech, B)).toBe(true);
    expect(seesCosts(tech, SITE_C)).toBe(false); // not a site of theirs
    // all-sites: the highest-role sites carry the switch (A and B are both technician sites here)
    expect(seesCosts(tech, null)).toBe(false);
    // an operator at one site and a viewer at another: someone sees costs somewhere
    const ov = siteActor(IDS.viewer, { [A]: "operator", [B]: "viewer" });
    expect(seesCosts(ov, null)).toBe(true);
    expect(seesCosts(ov, A)).toBe(false);
  });

  it("seesCosts(null): at least one site where the role reads like a technician, and see_costs on at EVERY such site (review L1)", () => {
    // manager at A (costs on), technician at B (costs off): an all-sites output would show B's money
    const mt = {
      ...siteActor(IDS.manager, { [A]: "manager", [B]: "technician" }),
      site_switches: { [B]: ["see_costs"] } as Record<string, RoleSwitch[]>,
    };
    expect(seesCosts(mt, A)).toBe(true);
    expect(seesCosts(mt, B)).toBe(false);
    expect(seesCosts(mt, null)).toBe(false);
    // viewer at A (costs off), operator at B (never): the only site that shows money hides it
    const vo = {
      ...siteActor(IDS.viewer, { [A]: "viewer", [B]: "operator" }),
      site_switches: { [A]: ["see_costs"] } as Record<string, RoleSwitch[]>,
    };
    expect(seesCosts(vo, A)).toBe(false);
    expect(seesCosts(vo, null)).toBe(false);
    // the same two sites with the switch off at the operator's site only: it changes nothing there
    const ovOff = {
      ...siteActor(IDS.viewer, { [A]: "viewer", [B]: "operator" }),
      site_switches: { [B]: ["see_costs"] } as Record<string, RoleSwitch[]>,
    };
    expect(seesCosts(ovOff, null)).toBe(true);
    expect(seesCosts(ovOff, A)).toBe(true);
    // on at every site where money shows: true; no site where it shows: false (an operator, no sites)
    const mm = siteActor(IDS.manager, { [A]: "manager", [B]: "technician" });
    expect(seesCosts(mm, null)).toBe(true);
    expect(seesCosts(siteActor(IDS.operator, { [A]: "operator", [B]: "operator" }), null)).toBe(
      false,
    );
    expect(seesCosts({ person_id: IDS.manager, role: "manager", site_ids: [] }, null)).toBe(false);
    // an admin is never limited
    expect(
      seesCosts(
        {
          ...siteActor(IDS.admin, { [A]: "admin", [B]: "admin" }),
          site_switches: { [A]: ["see_costs"], [B]: ["see_costs"] },
        },
        null,
      ),
    ).toBe(true);
  });

  it("a stored see_costs takes nothing away: switchedOff is false for it, everywhere; the approvals stand alone (review M3)", () => {
    const stored = (keys: RoleSwitch[]) =>
      ({
        ...siteActor(IDS.manager, { [A]: "manager", [B]: "technician" }),
        site_switches: { [A]: keys, [B]: keys },
      }) satisfies Actor;
    const a = stored(["see_costs"]);
    for (const site of [A, B, SITE_C, null])
      expect(switchedOff(a, "see_costs", site), String(site)).toBe(false);
    // the neighbours of the key it used to imply are not off
    expect(switchedOff(a, "approve_work_orders", A)).toBe(false);
    expect(switchedOff(a, "approve_purchase_orders", null)).toBe(false);
    // a manager with only see_costs stored approves a work order and a purchase order, as the base allows
    for (const [entity, key] of [
      ["approval", "approvalRequestedMine"],
      ["po_approval", "poApprovalA"],
    ] as const) {
      const row = { ...(ROWS[key] as Row), decision: "approved" };
      expect(canWrite(a, entity, "append", row, undefined, CTX)).toEqual(
        canWrite(strip(a), entity, "append", row, undefined, CTX),
      );
    }
    // and the list that still carries the approvals refuses them, by their own keys
    const keys: RoleSwitch[] = ["approve_work_orders", "approve_purchase_orders", "see_costs"];
    const closedApproval = { ...(ROWS.approvalRequestedMine as Row), decision: "approved" };
    expect(canWrite(stored(keys), "approval", "append", closedApproval, undefined, CTX)).toEqual({
      ok: false,
      reason: roleSwitchOffReason("approve_work_orders"),
    });
  });
});

// The per-key unit table -------------------------------------------------------------------------

/** The rows the table needs beyond the shared fixtures. */
const EXTRA: Record<string, Row> = { [IDS.vdocA]: ROWS.vdocA };

interface Probe {
  entity: EntityName;
  action: WriteAction;
  row: Row;
  patch?: Row;
  ctx?: ReadContext;
}

const probe = (
  entity: EntityName,
  action: WriteAction,
  row: Row,
  patch?: Row,
  ctx?: ReadContext,
): Probe => ({ entity, action, row, ...(patch ? { patch } : {}), ...(ctx ? { ctx } : {}) });

const wo = (status: string, extra: Row = {}): Row => ({ ...ROWS.woTheirs, status, ...extra });
const movement = (reason: string, extra: Row = {}): Row => ({
  ...ROWS.receipt,
  reason,
  delta: reason === "consumption" ? -1 : 1,
  ...extra,
});
const doneCtx = ctxWithWoStatus("done");
const openCtx = ctxWithWoStatus("open");
const asPo = (extra: Row): Row => ({ ...ROWS.attachmentOnMine, ...extra });

/**
 * How a nested rule words its refusal: `exact` — the key's own reason; `wrapped` — «<role> may not …:
 * <the parent's reason>» (a file on a PO or a vendor document); `bare` — the rule's own code, the
 * parent's reason dropped (a PO's `requested` approval).
 */
type Wording = "exact" | "wrapped" | "bare";

interface KeyCase {
  key: RoleSwitch;
  /** The base role the case is run as (a manager unless the key applies lower). */
  roles: Role[];
  takes: Array<[string, Probe, Wording?]>;
  leaves: Array<[string, Probe]>;
}

const CASES: KeyCase[] = [
  {
    key: "create_work_orders",
    roles: ["technician", "manager"],
    takes: [["create a work order", probe("work_order", "create", ROWS.woTheirs)]],
    leaves: [
      ["update its title", probe("work_order", "update", ROWS.woTheirs, { title: "x" })],
      [
        "report a request",
        probe("request", "create", { ...ROWS.reqMine, reporter_id: IDS.technician }),
      ],
    ],
  },
  {
    key: "close_work_orders",
    roles: ["operator", "technician", "manager"],
    takes: [
      [
        "close an in-progress work order",
        probe("work_order", "update", ROWS.woMine, { status: "closed" }),
      ],
      [
        "close a done work order",
        probe("work_order", "update", wo("done", { assignee_id: IDS.operator }), {
          status: "closed",
          closed_at: T0,
        }),
      ],
      [
        "append the done → closed transition",
        probe("wo_status_transition", "append", {
          ...ROWS.transitionMine,
          from_status: "done",
          to_status: "closed",
        }),
      ],
    ],
    leaves: [
      ["mark it done", probe("work_order", "update", ROWS.woMine, { status: "done" })],
      [
        "resend closed on a closed one",
        probe("work_order", "update", wo("closed", { assignee_id: IDS.operator }), {
          status: "closed",
        }),
      ],
      [
        "append the closed → closed transition",
        probe("wo_status_transition", "append", {
          ...ROWS.transitionMine,
          from_status: "closed",
          to_status: "closed",
        }),
      ],
      [
        "append the in-progress → done transition",
        probe("wo_status_transition", "append", {
          ...ROWS.transitionMine,
          from_status: "in_progress",
          to_status: "done",
        }),
      ],
    ],
  },
  {
    key: "reopen_work_orders",
    roles: ["operator", "technician", "manager"],
    takes: [
      [
        "reopen a done work order",
        probe("work_order", "update", wo("done", { assignee_id: IDS.operator }), {
          status: "open",
        }),
      ],
      [
        "reopen a closed one",
        probe("work_order", "update", wo("closed", { assignee_id: IDS.operator }), {
          status: "open",
          closed_at: null,
        }),
      ],
      [
        "append the done → open transition",
        probe("wo_status_transition", "append", {
          ...ROWS.transitionMine,
          from_status: "done",
          to_status: "open",
        }),
      ],
    ],
    leaves: [
      [
        "open an on-hold one",
        probe("work_order", "update", wo("on_hold", { assignee_id: IDS.operator }), {
          status: "open",
        }),
      ],
      [
        "move a done one to in progress",
        probe("work_order", "update", wo("done", { assignee_id: IDS.operator }), {
          status: "in_progress",
        }),
      ],
      [
        "append the on-hold → open transition",
        probe("wo_status_transition", "append", {
          ...ROWS.transitionMine,
          from_status: "on_hold",
          to_status: "open",
        }),
      ],
    ],
  },
  {
    key: "edit_finished_work_orders",
    roles: ["operator", "technician", "manager"],
    takes: [
      [
        "write the cause on a done work order",
        probe("work_order", "update", wo("done", { assignee_id: IDS.operator }), {
          cause: "worn belt",
        }),
      ],
      [
        "rename a closed work order",
        probe("work_order", "update", wo("closed", { assignee_id: IDS.operator }), {
          status: "closed",
          cause: "x",
        }),
      ],
      [
        "write a custom value on a done work order",
        probe("custom_field_value", "update", ROWS.valueOnWoTheirs, { value: "y" }, doneCtx),
      ],
      [
        "answer its checklist while done",
        probe("checklist_result", "append", ROWS.resultOnTheirs, undefined, doneCtx),
      ],
      [
        "answer its checklist while closed",
        probe(
          "checklist_result",
          "append",
          ROWS.resultOnTheirs,
          undefined,
          ctxWithWoStatus("closed"),
        ),
      ],
      [
        "correct a checklist answer while done",
        probe("checklist_result", "retract", ROWS.resultOnTheirs, ROWS.resultOnTheirs, doneCtx),
      ],
      [
        "create a custom value on a closed work order",
        probe(
          "custom_field_value",
          "create",
          ROWS.valueOnWoTheirs,
          undefined,
          ctxWithWoStatus("closed"),
        ),
      ],
      [
        "move a custom value onto a done work order",
        probe(
          "custom_field_value",
          "update",
          ROWS.valueOnAssetA,
          { entity: "work_order", entity_id: IDS.woTheirs },
          doneCtx,
        ),
      ],
    ],
    leaves: [
      [
        "move it to closed with its stamps",
        probe("work_order", "update", wo("done", { assignee_id: IDS.operator }), {
          status: "closed",
          closed_at: T0,
          closed_by: IDS.manager,
          updated_at: T0,
        }),
      ],
      [
        "reopen it with its stamps",
        probe("work_order", "update", wo("closed", { assignee_id: IDS.operator }), {
          status: "open",
          hold_reason: null,
          updated_at: T0,
        }),
      ],
      [
        "write the cause on an open one",
        probe("work_order", "update", ROWS.woMine, { cause: "x" }),
      ],
      [
        "write a custom value on an open work order",
        probe("custom_field_value", "update", ROWS.valueOnWoTheirs, { value: "y" }, openCtx),
      ],
      [
        "comment on a done work order",
        probe("comment", "append", ROWS.commentOnTheirs, undefined, doneCtx),
      ],
      [
        "answer its checklist while open",
        probe("checklist_result", "append", ROWS.resultOnTheirs, undefined, openCtx),
      ],
    ],
  },
  {
    key: "approve_work_orders",
    roles: ["manager"],
    takes: [
      [
        "approve",
        probe("approval", "append", { ...ROWS.approvalApprovedTheirs, decision: "approved" }),
      ],
      [
        "reject",
        probe("approval", "append", { ...ROWS.approvalApprovedTheirs, decision: "rejected" }),
      ],
      [
        "retract a decision",
        probe("approval", "retract", { ...ROWS.approvalApprovedTheirs, decision: "approved" }),
      ],
    ],
    leaves: [
      [
        "ask for approval",
        probe("approval", "append", {
          ...ROWS.approvalApprovedTheirs,
          decision: "requested",
          by: IDS.manager,
        }),
      ],
      [
        "retract a request",
        probe("approval", "retract", {
          ...ROWS.approvalRequestedMine,
          decision: "requested",
          by: IDS.manager,
        }),
      ],
    ],
  },
  {
    key: "delete_records",
    roles: ["manager"],
    takes: [
      ["delete a work order", probe("work_order", "delete", ROWS.woTheirs)],
      ["delete an asset", probe("asset", "delete", ROWS.assetA)],
      ["delete a part", probe("part", "delete", ROWS.partA)],
      ["delete a purchase order", probe("purchase_order", "delete", ROWS.poA)],
      ["delete a meter", probe("meter", "delete", ROWS.meterA)],
      ["delete a downtime event", probe("downtime_event", "delete", ROWS.downTheirs)],
      // reference data and planning rows a manager deletes (review L2: these were left open)
      ["delete a category", probe("category", "delete", ROWS.categoryWo)],
      ["delete a team", probe("team", "delete", ROWS.teamA)],
      ["delete a tool", probe("tool", "delete", ROWS.toolA)],
      ["delete a shift", probe("shift", "delete", ROWS.shiftDay)],
      ["delete a skill", probe("skill", "delete", ROWS.skillA)],
      ["delete a hold reason", probe("hold_reason_def", "delete", ROWS.hrA)],
      ["delete a downtime reason", probe("downtime_reason_def", "delete", ROWS.drA)],
      ["delete a shift assignment", probe("shift_assignment", "delete", ROWS.lineTechnician)],
      ["delete a certification", probe("person_certification", "delete", ROWS.certTech)],
    ],
    leaves: [
      ["update the asset", probe("asset", "update", ROWS.assetA, { name: "x" })],
      ["update a team", probe("team", "update", ROWS.teamA, { name: "x" })],
      ["update a category", probe("category", "update", ROWS.categoryWo, { name: "x" })],
      ["create a tool", probe("tool", "create", ROWS.toolA)],
    ],
  },
  {
    key: "triage_requests",
    roles: ["manager"],
    takes: [
      [
        "accept a request",
        probe("request", "update", ROWS.reqTheirs, { status: "accepted", triaged_by: IDS.manager }),
      ],
      [
        "merge a request",
        probe("request", "update", ROWS.reqTheirs, { merged_into_id: IDS.reqMine }),
      ],
      [
        "create a request naming its work order",
        probe("request", "create", { ...ROWS.reqAccepted, status: "new" }),
      ],
    ],
    leaves: [
      ["change its priority", probe("request", "update", ROWS.reqTheirs, { priority: "high" })],
      [
        "create a new request",
        probe("request", "create", { ...ROWS.reqMine, reporter_id: IDS.manager }),
      ],
      ["comment on it", probe("comment", "append", ROWS.commentOnReqAnon)],
    ],
  },
  {
    key: "use_parts",
    roles: ["technician", "manager"],
    takes: [
      [
        "consume a part",
        probe("inventory_movement", "append", movement("consumption", { by: IDS.technician })),
      ],
      [
        "return a part",
        probe("inventory_movement", "append", movement("return", { by: IDS.technician })),
      ],
      [
        "retract a consumption",
        probe("inventory_movement", "retract", movement("consumption", { by: IDS.technician })),
      ],
      ["reserve a part", probe("part_reservation", "create", ROWS.reservationA)],
      ["release a reservation", probe("part_reservation", "update", ROWS.reservationA, { qty: 1 })],
    ],
    leaves: [
      ["count the part", probe("stock_count_line", "append", ROWS.countLineTech)],
      ["comment on a work order", probe("comment", "append", ROWS.commentOnTheirs)],
    ],
  },
  {
    key: "adjust_stock",
    roles: ["manager"],
    takes: [
      ["receive", probe("inventory_movement", "append", movement("receipt", { by: IDS.manager }))],
      [
        "adjust",
        probe("inventory_movement", "append", movement("adjustment", { by: IDS.manager })),
      ],
      [
        "transfer",
        probe("inventory_movement", "append", movement("transfer", { by: IDS.manager })),
      ],
      ["count", probe("inventory_movement", "append", movement("count", { by: IDS.manager }))],
      [
        "retract a receipt",
        probe("inventory_movement", "retract", movement("receipt", { by: IDS.manager })),
      ],
      // a return tied to no work order is free-form stock movement (review L3)
      [
        "return a part to no work order",
        probe("inventory_movement", "append", movement("return", { by: IDS.manager })),
      ],
      ["start a count session", probe("stock_count", "create", ROWS.countA)],
      ["close a count session", probe("stock_count", "update", ROWS.countA, { status: "closed" })],
    ],
    leaves: [
      [
        "consume a part",
        probe("inventory_movement", "append", movement("consumption", { by: IDS.manager })),
      ],
      [
        "return a part to a work order",
        probe(
          "inventory_movement",
          "append",
          movement("return", { by: IDS.manager, work_order_id: IDS.woTheirs }),
        ),
      ],
      ["append a count line", probe("stock_count_line", "append", ROWS.countLineTech)],
      ["reserve a part", probe("part_reservation", "create", ROWS.reservationA)],
    ],
  },
  {
    key: "edit_parts",
    roles: ["manager"],
    takes: [
      ["add a part", probe("part", "create", ROWS.partA)],
      ["edit a part", probe("part", "update", ROWS.partA, { name: "x" })],
      ["delete a part", probe("part", "delete", ROWS.partA)],
      ["edit what it fits", probe("part_compatibility", "create", ROWS.compatA)],
      ["set a site's limits", probe("part_site_limits", "update", ROWS.limitsA, { min_qty: 1 })],
      [
        "set a storeroom's limits",
        probe("part_storeroom_limits", "update", ROWS.roomLimitsA, { min_qty: 1 }),
      ],
      ["rename a storeroom", probe("storeroom", "update", ROWS.storeroomA, { name: "x" })],
    ],
    leaves: [
      [
        "receive stock",
        probe("inventory_movement", "append", movement("receipt", { by: IDS.manager })),
      ],
      ["reserve a part", probe("part_reservation", "create", ROWS.reservationA)],
      ["edit a vendor's offer", probe("vendor_part", "update", ROWS.vpA, { unit_price: 1 })],
    ],
  },
  {
    key: "write_purchase_orders",
    roles: ["technician", "manager"],
    takes: [
      ["draft a purchase order", probe("purchase_order", "create", ROWS.poA)],
      ["edit it", probe("purchase_order", "update", ROWS.poA, { note: "x" })],
      ["delete it", probe("purchase_order", "delete", ROWS.poA)],
      ["add a line", probe("purchase_order_line", "create", ROWS.poLineA)],
      [
        "ask for its approval (the PO's submit is the parent)",
        probe("po_approval", "append", { ...ROWS.poApprovalA, decision: "requested" }),
        "bare",
      ],
      [
        "attach a file to it (the PO's update is the parent)",
        probe("attachment_link", "append", asPo({ entity: "purchase_order", entity_id: IDS.poA })),
        "wrapped",
      ],
    ],
    leaves: [
      ["edit a vendor", probe("vendor", "update", ROWS.vendorA, { name: "x" })],
      [
        "consume a part",
        probe("inventory_movement", "append", movement("consumption", { by: IDS.technician })),
      ],
    ],
  },
  {
    key: "approve_purchase_orders",
    roles: ["manager"],
    takes: [
      ["approve", probe("po_approval", "append", { ...ROWS.poApprovalA, decision: "approved" })],
      ["reject", probe("po_approval", "append", { ...ROWS.poApprovalA, decision: "rejected" })],
      [
        "retract a decision",
        probe("po_approval", "retract", { ...ROWS.poApprovalA, decision: "approved" }),
      ],
    ],
    leaves: [
      [
        "ask for approval",
        probe("po_approval", "append", { ...ROWS.poApprovalA, decision: "requested" }),
      ],
      ["submit the PO", probe("purchase_order", "update", ROWS.poA, { status: "submitted" })],
      [
        "move the PO to approved",
        probe(
          "purchase_order",
          "update",
          { ...ROWS.poA, status: "submitted" },
          { status: "approved" },
        ),
      ],
    ],
  },
  {
    key: "edit_pm",
    roles: ["manager"],
    takes: [
      ["plan a schedule", probe("pm_schedule", "create", ROWS.pmA)],
      ["pause one", probe("pm_schedule", "update", ROWS.pmA, { active: false })],
      ["delete one", probe("pm_schedule", "delete", ROWS.pmA)],
      ["write a procedure", probe("procedure", "update", ROWS.procA, { title: "x" })],
      ["write an org-wide procedure", probe("procedure", "update", ROWS.procOrg, { title: "x" })],
      ["write a template", probe("work_order_template", "update", ROWS.tplA, { name: "x" })],
    ],
    leaves: [
      ["edit a team", probe("team", "update", ROWS.teamA, { name: "x" })],
      ["edit a meter", probe("meter", "update", ROWS.meterA, { name: "x" })],
      ["write a shift", probe("shift", "update", ROWS.shiftDay, { name: "x" })],
    ],
  },
  {
    key: "edit_assets",
    roles: ["manager"],
    takes: [
      ["add an asset", probe("asset", "create", ROWS.assetA)],
      ["edit a location", probe("location", "update", ROWS.locationA, { name: "x" })],
      ["move a pin on a plan", probe("floor_plan_pin", "update", ROWS.pinA, { x: 0.5 })],
      ["edit a meter", probe("meter", "update", ROWS.meterA, { name: "x" })],
      ["edit an asset template", probe("asset_template", "update", ROWS.atplA, { name: "x" })],
    ],
    leaves: [
      ["record a stop", probe("downtime_event", "update", ROWS.downMine, { note: "x" })],
      [
        "install a component",
        probe("component_instance", "update", ROWS.componentSpare, { status: "installed" }),
      ],
      ["take a meter reading", probe("meter_reading", "append", ROWS.readingOnMeterA)],
    ],
  },
  {
    key: "edit_vendors",
    roles: ["manager"],
    takes: [
      ["add a vendor", probe("vendor", "create", ROWS.vendorA)],
      ["edit its offer", probe("vendor_part", "update", ROWS.vpA, { unit_price: 1 })],
      ["edit its document", probe("vendor_document", "update", ROWS.vdocA, { name: "x" })],
      [
        "attach a file to its document (the document's update is the parent)",
        probe(
          "attachment_link",
          "append",
          asPo({ entity: "vendor_document", entity_id: IDS.vdocA }),
          undefined,
          ctxWithWoStatus(undefined, EXTRA),
        ),
        "wrapped",
      ],
    ],
    leaves: [
      ["edit a purchase order", probe("purchase_order", "update", ROWS.poA, { note: "x" })],
      ["edit a part", probe("part", "update", ROWS.partA, { name: "x" })],
    ],
  },
];

const ROLE_ACTOR: Record<Role, string> = {
  viewer: IDS.viewer,
  operator: IDS.operator,
  technician: IDS.technician,
  manager: IDS.manager,
  admin: IDS.admin,
};

const run = (a: Actor, p: Probe): Decision =>
  canWrite(a, p.entity, p.action, p.row, p.patch, p.ctx ?? CTX);

describe("per-key table: what each switch takes away, and a neighbour it leaves (contracts §118.2)", () => {
  it("covers every key but the display one, each key once", () => {
    expect(CASES.map((c) => c.key)).toEqual(ROLE_SWITCHES.filter((k) => k !== "see_costs"));
  });

  for (const c of CASES) {
    for (const role of c.roles) {
      describe(`${c.key} as ${role}`, () => {
        const holder = (off: RoleSwitch[]): Actor => ({
          ...siteActor(ROLE_ACTOR[role], { [A]: role }),
          site_switches: { [A]: off },
        });
        const bare = strip(holder([]));

        for (const [label, p, wording = "exact"] of c.takes) {
          it(`takes away: ${label}`, () => {
            // the base role allows it (the row is the operator's own where the role is an operator)
            const base = run(bare, p);
            if (!base.ok) return; // a base role that never could has nothing to take away
            const got = run(holder([c.key]), p);
            if (wording === "exact") {
              expect(got).toEqual({ ok: false, reason: roleSwitchOffReason(c.key) });
            } else if (wording === "bare") {
              expect(got).toEqual({ ok: false, reason: PO_APPROVAL_NOT_ALLOWED });
            } else {
              expect(got.ok).toBe(false);
              const reason = (got as { reason: string }).reason;
              expect(reason).toMatch(new RegExp(`^${role} may not .*: `));
              expect(reason.endsWith(roleSwitchOffReason(c.key))).toBe(true);
            }
            // every other switch off, this one on: the write stays allowed unless another key names it
            const others = ROLE_SWITCHES.filter((k) => k !== c.key);
            const refused = run(holder(others), p);
            if (!refused.ok) expect(refused.reason).not.toContain(`: ${c.key}:`);
          });
        }

        for (const [label, p] of c.leaves) {
          it(`leaves: ${label}`, () => {
            const base = run(bare, p);
            expect(run(holder([c.key]), p)).toEqual(base);
          });
        }
      });
    }

    it(`${c.key}: for each base role something it takes away and something it leaves is allowed`, () => {
      // the highest base role does every probe of the table (none is vacuous there)
      const top = c.roles[c.roles.length - 1] as Role;
      const topBare: Actor = siteActor(ROLE_ACTOR[top], { [A]: top });
      for (const [label, p] of [...c.takes, ...c.leaves]) {
        expect(run(topBare, p).ok, `${top}: ${label}`).toBe(true);
      }
      for (const role of c.roles) {
        const bare: Actor = siteActor(ROLE_ACTOR[role], { [A]: role });
        expect(c.takes.filter(([, p]) => run(bare, p).ok).length, `${role} takes`).toBeGreaterThan(
          0,
        );
        expect(
          c.leaves.filter(([, p]) => run(bare, p).ok).length,
          `${role} leaves`,
        ).toBeGreaterThan(0);
      }
    });
  }
});

describe("edit_finished_work_orders: the stamps of a finished work order (review M2, contracts §118.2)", () => {
  const OFF: RoleSwitch[] = ["edit_finished_work_orders"];
  const tech = (off: RoleSwitch[] = OFF): Actor => ({
    ...siteActor(IDS.technician, { [A]: "technician" }),
    site_switches: { [A]: off },
  });
  const reason = roleSwitchOffReason("edit_finished_work_orders");
  const closed = { ...ROWS.woMine, status: "closed", closed_at: T0, closed_by: IDS.technician };
  const done = { ...ROWS.woMine, status: "done" };
  const upd = (a: Actor, row: Row, patch: Row, ctx: ReadContext = CTX) =>
    canWrite(a, "work_order", "update", row, patch, ctx);

  it("rewriting who closed a closed work order and when, with no status move, is an edit", () => {
    // a real edit is refused …
    expect(upd(tech(), closed, { title: "x" })).toEqual({ ok: false, reason });
    // … and so are the stamps alone (the reviewed gap: they passed)
    const tamper = { closed_by: IDS.manager, closed_at: T0 - 86_400_000, updated_at: T0 + 5 };
    expect(upd(tech(), closed, tamper)).toEqual({ ok: false, reason });
    expect(upd(tech(), closed, { closed_by: IDS.manager })).toEqual({ ok: false, reason });
    expect(upd(tech(), closed, { closed_at: 1 })).toEqual({ ok: false, reason });
    // the base role allows all of it
    expect(upd(strip(tech()), closed, tamper)).toEqual({ ok: true });
  });

  it("the hold fields on a done work order and a status resent unchanged are edits", () => {
    expect(upd(tech(), done, { hold_reason: "waiting_parts" })).toEqual({ ok: false, reason });
    expect(upd(tech(), done, { hold_reason_def_id: IDS.hrA })).toEqual({ ok: false, reason });
    expect(upd(tech(), done, { status: "done" })).toEqual({ ok: false, reason });
    expect(upd(tech(), closed, { status: "closed", closed_by: IDS.technician })).toEqual({
      ok: false,
      reason,
    });
  });

  it("only updated_at is free without a move; a status move carries all six stamp fields", () => {
    expect(upd(tech(), closed, { updated_at: T0 + 5 })).toEqual({ ok: true });
    expect(upd(tech(), closed, {})).toEqual({ ok: true });
    const stamps = {
      closed_at: T0,
      closed_by: IDS.manager,
      hold_reason: null,
      hold_reason_def_id: null,
      updated_at: T0 + 9,
    };
    expect(upd(tech(), done, { status: "closed", ...stamps })).toEqual({ ok: true });
    expect(upd(tech(), closed, { status: "open", ...stamps })).toEqual({ ok: true });
    expect(upd(tech(), done, { status: "in_progress", ...stamps })).toEqual({ ok: true });
  });

  it("a status move with an edit beside it is refused; on an unfinished work order nothing changes", () => {
    expect(upd(tech(), done, { status: "closed", title: "x" })).toEqual({ ok: false, reason });
    expect(upd(tech(), closed, { status: "open", cause: "x" })).toEqual({ ok: false, reason });
    const open = ROWS.woMine;
    expect(upd(tech(), open, { closed_by: IDS.manager, closed_at: 1 })).toEqual(
      upd(strip(tech()), open, { closed_by: IDS.manager, closed_at: 1 }),
    );
    // another switch alone does not touch the stamps
    expect(upd(tech(["close_work_orders"]), closed, { closed_by: IDS.manager })).toEqual({
      ok: true,
    });
  });

  it("a custom value moved onto a finished work order of another site is judged by that site's switch", () => {
    // technician at A (nothing off) and at B (edit_finished_work_orders off)
    const both: Actor = {
      ...siteActor(IDS.technician, { [A]: "technician", [B]: "technician" }),
      site_switches: { [B]: OFF },
    };
    const doneB = { ...ROWS.woSiteB, status: "done" };
    const ctx: ReadContext = {
      ...CTX,
      parent: (entity, id) => (id === ROWS.woSiteB.id ? doneB : CTX.parent(entity, id)),
    };
    const value = ROWS.valueOnWoTheirs as Row; // a value on a work order at A
    const direct = {
      ...value,
      id: "01VALUEDIRECT0000000000000",
      entity: "work_order",
      entity_id: doneB.id,
      site_id: B,
    };
    // writing a value directly on the done work order at B is refused …
    expect(canWrite(both, "custom_field_value", "create", direct, undefined, ctx)).toEqual({
      ok: false,
      reason,
    });
    // … and so is moving one onto it from A (the gap: it passed, the target's switch was not read)
    const move = { entity: "work_order", entity_id: doneB.id };
    expect(canWrite(both, "custom_field_value", "update", value, move, ctx)).toEqual({
      ok: false,
      reason,
    });
    expect(canWrite(strip(both), "custom_field_value", "update", value, move, ctx).ok).toBe(true);
    // onto an open work order at B, or to another record at A, it still passes
    const openB = { entity: "work_order", entity_id: ROWS.woSiteB.id };
    expect(
      canWrite(both, "custom_field_value", "update", value, openB, {
        ...CTX,
        parent: (e, id) =>
          id === ROWS.woSiteB.id ? { ...ROWS.woSiteB, status: "open" } : CTX.parent(e, id),
      }).ok,
    ).toBe(true);
    expect(
      canWrite(both, "custom_field_value", "update", value, { entity_id: IDS.woMine }, ctx).ok,
    ).toBe(true);
  });
});

describe("delete_records covers every entity a manager may delete (review L2, contracts §118.2)", () => {
  /** The editable entity no shared fixture covers (`failure_code`): its matrix rule is the manager's. */
  const EXTRA_PROBES: Array<[EntityName, Row]> = [
    [
      "failure_code",
      {
        id: "01FAILURECODE000000000000A",
        kind: "problem",
        code: "ELF",
        name: "Electrical fault",
        active: true,
        created_at: T0,
        updated_at: T0,
        deleted_at: null,
        deleted_by: null,
        _clocks: {},
        _extra: null,
      },
    ],
  ];
  const probes: Array<[EntityName, string, Row]> = [
    ...FIXTURES.map(([entity, key]): [EntityName, string, Row] => [entity, key, ROWS[key] as Row]),
    ...EXTRA_PROBES.map(([entity, row]): [EntityName, string, Row] => [entity, "extra", row]),
  ];
  // A manager of both sites who owns nothing in the fixtures: what they delete is the manager's right
  // (a row of their own, or the shared rows of the plant, is not what the switch is about).
  const manager = (off: RoleSwitch[] = []): Actor => ({
    ...siteActor(IDS.otherPerson, { [A]: "manager", [B]: "manager" }),
    ...(off.length > 0 ? { site_switches: { [A]: off, [B]: off } } : {}),
  });
  const del = (a: Actor, entity: EntityName, row: Row) =>
    canWrite(a, entity, "delete", row, undefined, CTX);

  it("every editable synced entity of the registry has a probe here (a new one fails this until it is probed)", () => {
    const probed = new Set(probes.map(([entity]) => entity));
    const unprobed = ENTITY_NAMES.filter(
      (e) => TABLES[e].syncable && TABLES[e].kind === "editable" && !probed.has(e),
    );
    expect(unprobed).toEqual([]);
  });

  it("DELETE_SWITCH_ENTITIES is exactly the entities the matrix lets a manager delete — derived, not by hand", () => {
    const derived = new Set<EntityName>();
    for (const [entity, , row] of probes) if (del(manager(), entity, row).ok) derived.add(entity);
    const missing = [...derived].filter((e) => !DELETE_SWITCH_ENTITIES.has(e)).sort();
    const stale = [...DELETE_SWITCH_ENTITIES].filter((e) => !derived.has(e)).sort();
    expect({ missing, stale }).toEqual({ missing: [], stale: [] });
  });

  it("with delete_records off the manager is refused each of those deletes, by the key; the rest of their rights stay", () => {
    const off = manager(["delete_records"]);
    let refused = 0;
    for (const [entity, key, row] of probes) {
      if (!del(manager(), entity, row).ok) continue;
      expect(del(off, entity, row), `${entity} ${key}`).toEqual({
        ok: false,
        reason: roleSwitchOffReason("delete_records"),
      });
      refused++;
    }
    expect(refused).toBeGreaterThan(40);
    // updates and creates of the same entities are not deletes
    expect(canWrite(off, "tool", "update", ROWS.toolA as Row, { name: "x" }, CTX).ok).toBe(true);
    expect(canWrite(off, "team", "update", ROWS.teamA as Row, { name: "x" }, CTX).ok).toBe(true);
  });

  it("the entities the review found open are covered (tools, teams, shifts, skills, categories, reasons, failure codes, shift assignments, certifications)", () => {
    for (const entity of [
      "tool",
      "team",
      "shift",
      "skill",
      "category",
      "hold_reason_def",
      "downtime_reason_def",
      "failure_code",
      "shift_assignment",
      "person_certification",
    ] as const)
      expect(DELETE_SWITCH_ENTITIES.has(entity), entity).toBe(true);
  });
});

describe("adjust_stock takes the free-form return and every adjustment; edit_finished takes new checklist answers (review L3)", () => {
  const mgr = (off: RoleSwitch[]): Actor => ({
    ...siteActor(IDS.manager, { [A]: "manager" }),
    site_switches: { [A]: off },
  });
  const reason = (key: RoleSwitch) => ({ ok: false, reason: roleSwitchOffReason(key) });
  const moved = (reasonName: string, extra: Row = {}): Row => ({
    ...ROWS.receipt,
    reason: reasonName,
    delta: reasonName === "consumption" ? -1 : 1,
    by: IDS.manager,
    ...extra,
  });
  const append = (a: Actor, row: Row, ctx: ReadContext = CTX) =>
    canWrite(a, "inventory_movement", "append", row, undefined, ctx);

  it("a return that names no work order, or one the person may not use parts on, is stock movement", () => {
    const off = mgr(["adjust_stock"]);
    // tied to a work order of the site: left, whatever adjust_stock says
    expect(append(off, moved("return", { work_order_id: IDS.woTheirs }))).toEqual({ ok: true });
    expect(append(off, moved("return", { work_order_id: IDS.woMine }))).toEqual({ ok: true });
    // tied to nothing: refused, with either sign (no sign rule on a return)
    expect(append(off, moved("return"))).toEqual(reason("adjust_stock"));
    expect(append(off, moved("return", { delta: -5 }))).toEqual(reason("adjust_stock"));
    // a work order of a site the person does not hold, or one that does not resolve
    expect(append(off, moved("return", { work_order_id: IDS.woSiteB }))).toEqual(
      reason("adjust_stock"),
    );
    expect(append(off, moved("return", { work_order_id: "01UNKNOWNWORKORDER0000000" }))).toEqual(
      reason("adjust_stock"),
    );
    // the base role allows all of them
    for (const extra of [{}, { delta: -5 }, { work_order_id: IDS.woSiteB }]) {
      expect(append(strip(off), moved("return", extra)).ok, JSON.stringify(extra)).toBe(true);
    }
    // a retract of a free-form return is the same correction of stock
    const free = moved("return");
    expect(canWrite(off, "inventory_movement", "retract", free, free, CTX)).toEqual(
      reason("adjust_stock"),
    );
  });

  it("every adjustment is refused, up or down; use_parts on or off", () => {
    for (const off of [["adjust_stock"], ["adjust_stock", "use_parts"]] as RoleSwitch[][]) {
      for (const delta of [3, -3, 1, -1]) {
        expect(append(mgr(off), moved("adjustment", { delta }))).toEqual(reason("adjust_stock"));
      }
    }
    // consumption is use_parts' and not adjust_stock's: it stays with the latter off
    expect(append(mgr(["adjust_stock"]), moved("consumption"))).toEqual({ ok: true });
  });

  it("with use_parts off a return tied to a work order is use_parts' to take, as before", () => {
    const off = mgr(["use_parts"]);
    expect(append(off, moved("return", { work_order_id: IDS.woTheirs }))).toEqual(
      reason("use_parts"),
    );
    // a free-form return with use_parts off: the first key in catalog order (use_parts) names it
    expect(append(mgr(["use_parts", "adjust_stock"]), moved("return"))).toEqual(
      reason("use_parts"),
    );
    expect(append(off, moved("return"))).toEqual(reason("use_parts"));
  });

  describe("edit_finished_work_orders and the checklist of a done or closed work order", () => {
    const tech = (off: RoleSwitch[]): Actor => ({
      ...siteActor(IDS.technician, { [A]: "technician" }),
      site_switches: { [A]: off },
    });
    const answer = (a: Actor, status: string, row: Row = ROWS.resultOnTheirs) =>
      canWrite(a, "checklist_result", "append", row, undefined, ctxWithWoStatus(status));
    const OFF: RoleSwitch[] = ["edit_finished_work_orders"];

    it("a new answer on a done or closed work order is refused; on an open or held one it is not", () => {
      for (const status of ["done", "closed"]) {
        expect(answer(tech(OFF), status), status).toEqual(reason("edit_finished_work_orders"));
        expect(answer(strip(tech(OFF)), status).ok, status).toBe(true);
      }
      for (const status of ["open", "in_progress", "on_hold"]) {
        expect(answer(tech(OFF), status).ok, status).toBe(true);
      }
    });

    it("a correction of an answer is a new answer; a comment, a file, time and cost stay allowed", () => {
      const ctx = ctxWithWoStatus("done");
      expect(
        canWrite(
          tech(OFF),
          "checklist_result",
          "retract",
          ROWS.resultOnTheirs,
          ROWS.resultOnTheirs,
          ctx,
        ),
      ).toEqual(reason("edit_finished_work_orders"));
      for (const [entity, key] of [
        ["comment", "commentOnTheirs"],
        ["labor_entry", "laborOnTheirs"],
        ["additional_cost", "costOnTheirs"],
      ] as const) {
        const row = ROWS[key] as Row;
        expect(canWrite(tech(OFF), entity, "append", row, undefined, ctx), entity).toEqual(
          canWrite(strip(tech(OFF)), entity, "append", row, undefined, ctx),
        );
      }
    });

    it("another switch alone leaves the answer; an admin is never limited", () => {
      expect(answer(tech(["use_parts"]), "done").ok).toBe(true);
      const admin: Actor = {
        ...siteActor(IDS.admin, { [A]: "admin" }),
        site_switches: { [A]: OFF },
      };
      expect(answer(admin, "done").ok).toBe(true);
    });
  });
});

describe("what the switches do not stop is written down, and tested so (review L3, contracts §118.2)", () => {
  const mgr = (off: RoleSwitch[]): Actor => ({
    ...siteActor(IDS.manager, { [A]: "manager" }),
    site_switches: { [A]: off },
  });

  it("write_purchase_orders off: a receipt naming a purchase order line is still stock — it is adjust_stock's", () => {
    const receipt: Row = {
      ...ROWS.receipt,
      by: IDS.manager,
      po_line_id: ROWS.poLineA.id,
    };
    expect(
      canWrite(
        mgr(["write_purchase_orders"]),
        "inventory_movement",
        "append",
        receipt,
        undefined,
        CTX,
      ),
    ).toEqual({ ok: true });
    expect(
      canWrite(mgr(["adjust_stock"]), "inventory_movement", "append", receipt, undefined, CTX),
    ).toEqual({ ok: false, reason: roleSwitchOffReason("adjust_stock") });
  });

  it("edit_finished_work_orders off: reopen → edit → done is open to whoever may reopen", () => {
    const tech = (off: RoleSwitch[]): Actor => ({
      ...siteActor(IDS.technician, { [A]: "technician" }),
      site_switches: { [A]: off },
    });
    const off = tech(["edit_finished_work_orders"]);
    const done = { ...ROWS.woTheirs, status: "done" };
    const open = { ...ROWS.woTheirs, status: "open" };
    const step = (row: Row, patch: Row) => canWrite(off, "work_order", "update", row, patch, CTX);
    // the edit on the finished one is refused …
    expect(step(done, { cause: "x" })).toEqual({
      ok: false,
      reason: roleSwitchOffReason("edit_finished_work_orders"),
    });
    // … and the way round it is three allowed writes
    expect(step(done, { status: "open", closed_at: null, closed_by: null })).toEqual({ ok: true });
    expect(step(open, { cause: "x" })).toEqual({ ok: true });
    expect(step(open, { status: "done", closed_at: T0, closed_by: IDS.technician })).toEqual({
      ok: true,
    });
    // with Reopen taken away too the first step is the one that stops it
    expect(
      canWrite(
        tech(["edit_finished_work_orders", "reopen_work_orders"]),
        "work_order",
        "update",
        done,
        { status: "open" },
        CTX,
      ),
    ).toEqual({ ok: false, reason: roleSwitchOffReason("reopen_work_orders") });
  });

  it("create_work_orders off: work orders the server opens are the system actor's, whose writes skip the matrix", () => {
    // the matrix refuses the technician's own create …
    const tech: Actor = {
      ...siteActor(IDS.technician, { [A]: "technician" }),
      site_switches: { [A]: ["create_work_orders"] },
    };
    expect(canWrite(tech, "work_order", "create", ROWS.woTheirs, undefined, CTX)).toEqual({
      ok: false,
      reason: roleSwitchOffReason("create_work_orders"),
    });
    // … and the corrective work order of a failed checklist item is made with `source_*` fields by
    // the server's instance signature; the sync suite (custom-roles.test.ts) pushes one as the system
    expect(ROLE_SWITCHES).toContain("create_work_orders");
  });
});

describe("the exact words of a refusal, the nested parents and the catalog's edges", () => {
  const mgr = (off: RoleSwitch[]): Actor => ({
    ...siteActor(IDS.manager, { [A]: "manager" }),
    site_switches: { [A]: off },
  });

  it("the reason is `role_switch_off: <key>: this role may not <phrase>`, never «may not change»", () => {
    expect(roleSwitchOffReason("use_parts")).toBe(
      "role_switch_off: use_parts: this role may not use, return or reserve parts",
    );
    expect(roleSwitchOffReason("close_work_orders")).toBe(
      "role_switch_off: close_work_orders: this role may not close work orders",
    );
    for (const key of ROLE_SWITCHES) {
      expect(roleSwitchOffReason(key)).toMatch(/^role_switch_off: \w+: this role may not \w/);
      expect(SWITCH_PHRASES[key]).not.toMatch(/^change/);
    }
    const d = run(
      mgr(["use_parts"]),
      probe("inventory_movement", "append", movement("consumption")),
    );
    expect(d).toEqual({
      ok: false,
      reason: "role_switch_off: use_parts: this role may not use, return or reserve parts",
    });
  });

  it("the first key in catalog order names the refusal", () => {
    // deleting a part: `delete_records` (6) comes before `edit_parts` (10)
    const d = run(mgr(["edit_parts", "delete_records"]), probe("part", "delete", ROWS.partA));
    expect(d).toEqual({ ok: false, reason: roleSwitchOffReason("delete_records") });
    const only = run(mgr(["edit_parts"]), probe("part", "delete", ROWS.partA));
    expect(only).toEqual({ ok: false, reason: roleSwitchOffReason("edit_parts") });
  });

  it("«the parent must allow it» includes the parent's switches (a PO's file, a PO's request)", () => {
    const file = run(
      mgr(["write_purchase_orders"]),
      probe("attachment_link", "append", asPo({ entity: "purchase_order", entity_id: IDS.poA })),
    );
    expect(file.ok).toBe(false);
    expect((file as { reason: string }).reason).toContain(
      roleSwitchOffReason("write_purchase_orders"),
    );
    const ask = run(
      mgr(["write_purchase_orders"]),
      probe("po_approval", "append", { ...ROWS.poApprovalA, decision: "requested" }),
    );
    expect(ask.ok).toBe(false);
  });

  it("the matrix applies the keys it is given: implications are the invariants' business", () => {
    // `write_purchase_orders` off alone leaves the approval itself to `approve_purchase_orders`
    const d = run(
      mgr(["write_purchase_orders"]),
      probe("po_approval", "append", { ...ROWS.poApprovalA, decision: "approved" }),
    );
    expect(d.ok).toBe(true);
  });

  it("labour, costs, comments, files and scans on a finished work order stay allowed (decision 10)", () => {
    const tech: Actor = {
      ...siteActor(IDS.technician, { [A]: "technician" }),
      site_switches: {
        [A]: ["edit_finished_work_orders", "close_work_orders", "reopen_work_orders"],
      },
    };
    const ctx = ctxWithWoStatus("done");
    const mine = { ...ROWS.laborOnTheirs, person_id: IDS.technician };
    expect(canWrite(tech, "labor_entry", "append", mine, undefined, ctx).ok).toBe(true);
    expect(canWrite(tech, "additional_cost", "append", ROWS.costOnTheirs, undefined, ctx).ok).toBe(
      true,
    );
    expect(canWrite(tech, "comment", "append", ROWS.commentOnTheirs, undefined, ctx).ok).toBe(true);
    expect(
      canWrite(tech, "attachment_link", "append", ROWS.attachmentOnMine, undefined, ctx).ok,
    ).toBe(true);
  });

  it("an operator's switches apply on their own work orders", () => {
    const op: Actor = {
      ...siteActor(IDS.operator, { [A]: "operator" }),
      site_switches: { [A]: ["close_work_orders"] },
    };
    expect(canWrite(op, "work_order", "update", ROWS.woMine, { status: "done" }, CTX).ok).toBe(
      true,
    );
    expect(canWrite(op, "work_order", "update", ROWS.woMine, { status: "closed" }, CTX)).toEqual({
      ok: false,
      reason: roleSwitchOffReason("close_work_orders"),
    });
  });

  it("the catalog: every key has a base list, phrases, a group; the bases are the four built-in ones", () => {
    expect(CUSTOM_ROLE_BASES).toEqual(["viewer", "operator", "technician", "manager"]);
    expect(ROLE_SWITCHES).toHaveLength(16);
    for (const key of ROLE_SWITCHES) {
      expect(SWITCH_BASES[key].length).toBeGreaterThan(0);
      for (const base of SWITCH_BASES[key]) expect(CUSTOM_ROLE_BASES).toContain(base);
    }
  });

  it("FIXTURES hold every entity the table above names a probe for", () => {
    const covered = new Set(FIXTURES.map(([e]) => e));
    for (const c of CASES)
      for (const [, p] of [...c.takes, ...c.leaves]) expect(ACTIONS).toContain(p.action);
    for (const e of ["work_order", "inventory_movement", "purchase_order", "po_approval", "vendor"])
      expect(covered.has(e as EntityName)).toBe(true);
  });
});

describe("the custom_role rows of the matrix (contracts §118.1)", () => {
  const role = ROWS.customRoleNoParts;
  const person = (r: Role): Actor => siteActor(ROLE_ACTOR[r], { [A]: r });

  it("everyone reads every custom role (each device needs its own switches), at any site", () => {
    for (const r of ["viewer", "operator", "technician", "manager", "admin"] as const) {
      expect(canRead(person(r), "custom_role", role, CTX), r).toBe(true);
      expect(readFilter(person(r), "custom_role")).toEqual({ kind: "all" });
    }
    // a person with no site reads none (contracts §127.1: their own person row and nothing else)
    const noSite: Actor = { person_id: IDS.operator, role: "operator", site_ids: [] };
    expect(canRead(noSite, "custom_role", role)).toBe(false);
    expect(readFilter(noSite, "custom_role")).toEqual({ kind: "none" });
  });

  it("a contractor link and a survey link read none", () => {
    const confined: Actor = { ...person("operator"), confined_to: IDS.woMine };
    const survey: Actor = { ...person("operator"), survey_of: IDS.reqMine };
    expect(canRead(confined, "custom_role", role, CTX)).toBe(false);
    expect(readFilter(confined, "custom_role")).toEqual({ kind: "none" });
    expect(canRead(survey, "custom_role", role, CTX)).toBe(false);
    expect(readFilter(survey, "custom_role")).toEqual({ kind: "none" });
  });

  it("only an admin writes them: create, update and delete; the rest refused with a reason", () => {
    for (const action of ["create", "update", "delete"] as const) {
      const patch = action === "update" ? { name: "x" } : undefined;
      expect(canWrite(person("admin"), "custom_role", action, role, patch, CTX)).toEqual({
        ok: true,
      });
      for (const r of ["viewer", "operator", "technician", "manager"] as const) {
        const d = canWrite(person(r), "custom_role", action, role, patch, CTX);
        expect(d.ok, `${r} ${action}`).toBe(false);
        expect((d as { reason: string }).reason.length).toBeGreaterThan(0);
      }
    }
    expect(canWrite(person("manager"), "custom_role", "update", role, { name: "x" }, CTX)).toEqual({
      ok: false,
      reason: "only admin may update custom roles",
    });
    // append-only verbs are not for an editable entity
    expect(canWrite(person("admin"), "custom_role", "append", role, undefined, CTX).ok).toBe(false);
  });

  it("an admin writes them whatever switches the lists hold; a membership's custom_role_id stays the admin's", () => {
    const admin: Actor = { ...person("admin"), site_switches: { [A]: [...ROLE_SWITCHES] } };
    expect(canWrite(admin, "custom_role", "update", role, { switches: [] }, CTX).ok).toBe(true);
    const membership = ROWS.membershipTechnician;
    expect(
      canWrite(admin, "membership", "update", membership, { custom_role_id: role.id }, CTX).ok,
    ).toBe(true);
    for (const r of ["viewer", "operator", "technician", "manager"] as const) {
      expect(
        canWrite(person(r), "membership", "update", membership, { custom_role_id: role.id }, CTX)
          .ok,
      ).toBe(false);
    }
  });
});
